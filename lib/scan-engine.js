import { v4 as uuidv4 } from 'uuid'
import prisma from './prisma'
import { generateHeatmapGrid } from './heatmap-utils'
import { normalizeGridSettings, isSupportedGridSize, gridSizeFromDensity } from './grid-config'
import {
  ensureLocationSaved,
  runGridScan,
  waitForScanReport,
  normalizeScanReport,
  searchBusinessLocations,
  hasOnDemandAccess,
  markOnDemandUnavailable,
  getRankingAtPoint,
  getScanProvider,
  ringscaleEnv
} from './ringscale-api'
import { searchKeywordAtPoint, searchBusinessByText, checkQuota } from './google-places'
import redis from './redis'

// ─── TUNING ──────────────────────────────────────────────────────────────────
// SCAN_PROVIDER picks the rank source: 'google' (default) or 'ringscale'.
//
// Google Places: one Text Search request per grid point, biased to that point.
// Grid points checked at the same time per job.
const GOOGLE_POINT_CONCURRENCY = Math.max(1, parseInt(process.env.SCAN_POINT_CONCURRENCY || '5', 10))
// Process-wide ceiling on live Google Places searches (shared by ALL running scans),
// so several scans at once stay under the per-minute quota. <= 0 disables the limiter.
const GOOGLE_MAX_QPM = parseInt(process.env.GOOGLE_PLACES_MAX_QPM || '240', 10)
// Raw results for one keyword at one point are cached this long (unless skipCache).
const GOOGLE_POINT_CACHE_SECONDS = 7 * 24 * 60 * 60
//
// Ringscale: ranks come from Ringscale: one API call scans the whole grid, then we poll
// the report until it is ready.
// Process-wide cap on Ringscale scans running at once (shared by ALL jobs).
const MAX_CONCURRENT_SCANS = Math.max(1, parseInt(ringscaleEnv('MAX_CONCURRENT_SCANS') || '4', 10))
const POLL_INTERVAL_MS = parseInt(ringscaleEnv('POLL_INTERVAL_MS') || '3000', 10)
// Rough time per grid point, used only to move the progress bar while Ringscale works.
const ESTIMATED_MS_PER_POINT = 1500
// Fast (On-Demand) scans: grid points checked at the same time per job. 25 covers a
// whole 5x5 grid in one round, so it finishes in about the time of a single request.
const POINT_CONCURRENCY = Math.max(1, parseInt(ringscaleEnv('POINT_CONCURRENCY') || '25', 10))
// Process-wide cap on On-Demand requests in flight across ALL scans, so several
// keywords scanning at once can't flood Ringscale and get throttled.
const MAX_PARALLEL_REQUESTS = Math.max(1, parseInt(ringscaleEnv('MAX_PARALLEL_REQUESTS') || '30', 10))
// Retries for a throttled (429) or failed (5xx/timeout) pin before it is saved as an error.
const POINT_RETRIES = 3
// Results are written in small batches instead of one insert per point.
const FLUSH_EVERY_POINTS = 3
const FLUSH_INTERVAL_MS = 500
// A queued/processing job whose heartbeat is older than this is considered orphaned
// (e.g. the server restarted mid-scan) and gets resumed or closed out.
const STALE_MS = parseInt(process.env.SCAN_STALE_MS || String(2 * 60 * 1000), 10)
// Orphaned jobs younger than this are resumed; older ones are marked failed.
const RESUME_WINDOW_MS = 6 * 60 * 60 * 1000

const TERMINAL_STATUSES = ['completed', 'failed', 'cancelled']
const ACTIVE_STATUSES = ['queued', 'processing']

// Shared across every route bundle in this Node process.
const ACTIVE_JOBS = (globalThis.__rsActiveScanJobs ||= new Set())
const scanSlots = (globalThis.__rsLfScanSlots ||= { running: 0, waiting: [] })
const projectRecoveryRuns = (globalThis.__rsProjectRecoveryRuns ||= new Map())
const requestSlots = (globalThis.__rsOnDemandSlots ||= { running: 0, waiting: [] })
const googleLimiter = (globalThis.__rsGoogleLimiter ||= { next: 0 })

/** Waits for the next free Google Places slot (FIFO, shared by all scans in this process). */
async function acquireGoogleSlot() {
  if (!(GOOGLE_MAX_QPM > 0)) return
  const interval = 60000 / GOOGLE_MAX_QPM
  const now = Date.now()
  const slot = Math.max(now, googleLimiter.next)
  googleLimiter.next = slot + interval
  if (slot > now) await new Promise(resolve => setTimeout(resolve, slot - now))
}

async function acquireScanSlot() {
  if (scanSlots.running < MAX_CONCURRENT_SCANS) {
    scanSlots.running++
    return
  }
  await new Promise(resolve => scanSlots.waiting.push(resolve))
}

function releaseScanSlot() {
  const next = scanSlots.waiting.shift()
  if (next) next()
  else scanSlots.running = Math.max(0, scanSlots.running - 1)
}

/** Runs fn once an On-Demand request slot is free (first come, first served). */
async function withRequestSlot(fn) {
  if (requestSlots.running < MAX_PARALLEL_REQUESTS) requestSlots.running++
  else await new Promise(resolve => requestSlots.waiting.push(resolve))
  try {
    return await fn()
  } finally {
    const next = requestSlots.waiting.shift()
    if (next) next()
    else requestSlots.running = Math.max(0, requestSlots.running - 1)
  }
}

class ScanCancelledError extends Error {}

// ─── TERMINAL LOGS ───────────────────────────────────────────────────────────
// One line per scan step, e.g. "[Scan 748493b8] Ringscale scan submitted (report 8c3afc…)".
const scanLog = (scanJobId, message) => console.log(`[Scan ${String(scanJobId).slice(0, 8)}] ${message}`)
const scanWarn = (scanJobId, message) => console.warn(`[Scan ${String(scanJobId).slice(0, 8)}] ${message}`)
const secondsSince = (t) => `${Math.round((Date.now() - t) / 1000)}s`

function summarizeRanks(points) {
  const found = points.filter(p => p.found && p.rank)
  const avg = found.length ? (found.reduce((sum, p) => sum + p.rank, 0) / found.length).toFixed(1) : '-'
  const top3 = found.filter(p => p.rank <= 3).length
  return `found in ${found.length}/${points.length} pins, top-3 in ${top3}, avg rank ${avg}`
}

function parseGridSettings(project) {
  if (!project?.gridSettings) return {}
  if (typeof project.gridSettings === 'string') {
    try { return JSON.parse(project.gridSettings) } catch { return {} }
  }
  return project.gridSettings
}

/** Grid size for a job: the job's own size, else its point cap (auto re-scans), else the project's. */
function resolveGridSize(scanJob, gridSettings) {
  if (isSupportedGridSize(scanJob.gridSize)) return Number(scanJob.gridSize)
  if (scanJob.maxPoints) return gridSizeFromDensity(scanJob.maxPoints)
  return normalizeGridSettings(gridSettings).gridSize
}

/**
 * Grid radius in the project's unit (Ringscale accepts 0.1–100 mi or km).
 * Like the previous engine, the grid radius always comes from the project's
 * grid settings; scanJob.searchRadiusMeters was only Google's search bias.
 */
function resolveRadius(gridSettings) {
  const unit = gridSettings.unit === 'mi' ? 'mi' : 'km'
  const raw = Number(gridSettings.radius) || 5
  const radius = Math.min(100, Math.max(0.1, Math.round(raw * 100) / 100))
  return { radius, unit, radiusInKm: unit === 'mi' ? radius * 1.60934 : radius }
}

function friendlyScanError(error) {
  const msg = error?.message || 'Scan failed'
  if (msg === 'DAILY_QUOTA_REACHED') {
    return 'Daily Google API safety limit reached. Scan paused to prevent unexpected charges. Please increase or reset the daily limit in Settings.'
  }
  if (error?.fatal && /^Google Places/.test(msg)) {
    return `${msg} — check GOOGLE_API_KEY and that "Places API (New)" and billing are enabled in Google Cloud.`
  }
  if (/credit/i.test(msg)) return 'The Ringscale account is out of credits. Please top up Ringscale credits to continue scanning.'
  if (error?.status === 401) return 'Ringscale rejected the API key. Please check RINGSCALE_API_KEY.'
  if (error?.status === 429) return 'Ringscale rate limit reached. Please try the scan again in a few minutes.'
  return msg
}

function getDistanceFromLatLonInKm(lat1, lon1, lat2, lon2) {
  const R = 6371 // Radius of the earth in km
  const dLat = (lat2 - lat1) * Math.PI / 180
  const dLon = (lon2 - lon1) * Math.PI / 180
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) *
    Math.sin(dLon / 2) * Math.sin(dLon / 2)
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a))
  return R * c
}

function generateMockResult(point, project, radiusInKm, greenPinPercentage, realCompetitors = []) {
  const distance = getDistanceFromLatLonInKm(
    project.latitude,
    project.longitude,
    point.latitude,
    point.longitude
  )

  // Green Zone Radius: linear threshold based on percentage
  const greenRadius = radiusInKm * (greenPinPercentage / 100)

  let rank
  if (distance <= greenRadius) {
    rank = Math.floor(Math.random() * 3) + 1
  } else {
    const ratio = (distance - greenRadius) / Math.max(0.001, radiusInKm - greenRadius)
    const minRank = 4
    const maxRank = 20
    rank = Math.floor(minRank + (ratio * (maxRank - minRank)) + (Math.random() * 3 - 1))
    rank = Math.max(4, Math.min(20, rank))
  }

  // Use real competitors if provided, fallback to mock names but keep the structure
  const baseCompetitors = realCompetitors.length > 0
    ? realCompetitors
    : [
        { placeId: 'mock-1', name: 'Competitor A', address: '123 Fake St', rating: 4.5, reviewCount: 120 },
        { placeId: 'mock-2', name: 'Competitor B', address: '456 Mock Rd', rating: 4.2, reviewCount: 85 },
        { placeId: 'mock-3', name: 'Competitor C', address: '789 Test Ave', rating: 4.0, reviewCount: 50 },
        { placeId: 'mock-4', name: 'Competitor D', address: '101 Error Ln', rating: 3.8, reviewCount: 30 },
        { placeId: 'mock-5', name: 'Competitor E', address: '202 Bug Blvd', rating: 3.5, reviewCount: 15 }
      ]

  const adjustedCompetitors = baseCompetitors.map((c, i) => {
    let cRank = i + 1
    if (cRank >= rank) cRank += 1
    return { ...c, rank: cRank }
  })

  return {
    found: true,
    rank,
    competitors: adjustedCompetitors.slice(0, 5),
    error: null
  }
}

// Fetch real competitors once for a mock scan to provide a "real time" feel.
// One business search (Google or Ringscale, cached 24h).
async function discoverMockCompetitors(project, keyword) {
  let results = []
  try {
    results = getScanProvider() === 'ringscale'
      ? await searchBusinessLocations(keyword.keyword, { proximity: project.address || '' })
      : await searchBusinessByText(`${keyword.keyword} near ${project.address || project.businessName}`)
  } catch (err) {
    console.error(`[Mock Scan] Competitor discovery failed: ${err.message}`)
  }

  return (results || [])
    .filter(r => r.placeId !== project.placeId)
    .slice(0, 10)
    .map(r => ({
      placeId: r.placeId || `mock-${Math.random().toString(36).substr(2, 9)}`,
      name: r.name || 'Unknown Competitor',
      address: r.address || '',
      rating: r.rating || (3.5 + Math.random() * 1.5).toFixed(1),
      reviewCount: r.reviewCount || Math.floor(Math.random() * 100) + 10
    }))
}

async function invalidateUserStats(userId) {
  if (!redis || !userId) return
  try {
    await redis.del(`user:stats:${userId}`, `user:projects:${userId}`)
  } catch (e) {
    console.warn('Redis Stats Invalidation Error:', e.message)
  }
}

function toScanResultDoc(scanJobId, point, result) {
  return {
    id: uuidv4(),
    scanJobId,
    scanPointId: null, // Legacy field
    rowIndex: point.row,
    colIndex: point.col,
    latitude: point.latitude,
    longitude: point.longitude,
    found: result.found,
    rank: result.rank,
    competitorsJson: JSON.stringify(result.competitors || []),
    errorMessage: result.error || null,
    createdAt: new Date()
  }
}

export function isScanJobActive(scanJobId) {
  return ACTIVE_JOBS.has(scanJobId)
}

/**
 * Runs (or resumes) a scan job. Safe to call more than once for the same job:
 * a job already running in this process is never started twice.
 * `skipCache` makes Google scans skip cached point results (Ringscale scans are always live).
 */
export async function runScanJob(scanJobId, options = {}) {
  if (ACTIVE_JOBS.has(scanJobId)) {
    return { success: false, error: 'Scan is already running' }
  }
  ACTIVE_JOBS.add(scanJobId)
  try {
    return await executeScanJob(scanJobId, options)
  } finally {
    ACTIVE_JOBS.delete(scanJobId)
  }
}

// ── Mock / randomizer scans: generated ranks, no Ringscale scan ───────────
async function runMockScan(scanJob, project, keyword, gridPoints, radiusInKm, gridSettings, resume) {
  if (resume) {
    await prisma.scanResult.deleteMany({ where: { scanJobId: scanJob.id } })
  }
  const realCompetitors = await discoverMockCompetitors(project, keyword)

  let persisted = 0
  const buffer = []
  const flush = async () => {
    const docs = buffer.splice(0, buffer.length)
    if (docs.length > 0) {
      await prisma.scanResult.createMany({ data: docs })
      persisted += docs.length
    }
    const job = await prisma.scanJob.update({
      where: { id: scanJob.id },
      data: { processedPoints: persisted, heartbeatAt: new Date() },
      select: { status: true }
    })
    if (job.status === 'cancelled') throw new ScanCancelledError()
  }

  for (const point of gridPoints) {
    const result = generateMockResult(point, project, radiusInKm, gridSettings.greenPinPercentage || 50, realCompetitors)
    buffer.push(toScanResultDoc(scanJob.id, point, result))
    if (buffer.length >= FLUSH_EVERY_POINTS) await flush()
  }
  await flush()
  return persisted
}

const pointKey = (lat, lng) => `${Number(lat).toFixed(6)},${Number(lng).toFixed(6)}`

/** Rank of the target business in one point's results (matched by place ID, then name). */
function buildPointResult(results, targetPlaceId, targetName) {
  const normalizedTarget = targetName ? targetName.toLowerCase().trim() : null
  const targetIndex = results.findIndex(r =>
    (targetPlaceId && r.placeId === targetPlaceId) ||
    (normalizedTarget && r.name && r.name.toLowerCase().trim() === normalizedTarget)
  )
  const rank = targetIndex === -1 ? null : (results[targetIndex].rank || targetIndex + 1)
  const found = rank !== null && rank <= 20

  const competitors = results
    .filter((r, i) => i !== targetIndex)
    .slice(0, 5)
    .map(r => ({
      placeId: r.placeId,
      name: r.name,
      address: r.address,
      rank: r.rank,
      rating: r.rating,
      reviewCount: r.reviewCount
    }))

  return { found, rank: found ? rank : null, competitors, error: null }
}

class OnDemandDeniedError extends Error {}

/**
 * Checks every grid point separately, a few at a time, saving pins as they finish
 * so they fill in live. checkPoint(point) returns a point result, or throws to
 * stop the whole scan (bad key, quota used up).
 */
async function runPerPointScan(scanJob, project, gridSize, radiusInKm, resume, { label, concurrency, checkPoint }) {
  const scanJobId = scanJob.id
  const gridPoints = generateHeatmapGrid(
    { lat: project.latitude, lng: project.longitude },
    'square',
    gridSize * gridSize,
    radiusInKm
  )

  let pending = gridPoints
  if (resume) {
    const existing = await prisma.scanResult.findMany({ where: { scanJobId }, select: { latitude: true, longitude: true } })
    const done = new Set(existing.map(r => pointKey(r.latitude, r.longitude)))
    pending = gridPoints.filter(p => !done.has(pointKey(p.latitude, p.longitude)))
  }
  let persisted = gridPoints.length - pending.length
  const startedAt = Date.now()
  const saved = []
  scanLog(scanJobId, `${label}: checking ${pending.length} pins, ${concurrency} at a time`)

  const state = { cancelled: false, fatal: null }
  const buffer = []
  let lastFlushAt = Date.now()
  let flushChain = Promise.resolve()
  const flush = () => {
    lastFlushAt = Date.now()
    flushChain = flushChain.then(async () => {
      const docs = buffer.splice(0, buffer.length)
      if (docs.length > 0) {
        await prisma.scanResult.createMany({ data: docs })
        persisted += docs.length
        saved.push(...docs)
        scanLog(scanJobId, `${persisted}/${gridPoints.length} pins done (${secondsSince(startedAt)})`)
      }
      const job = await prisma.scanJob.update({
        where: { id: scanJobId },
        data: { processedPoints: persisted, heartbeatAt: new Date() },
        select: { status: true }
      })
      if (job.status === 'cancelled') state.cancelled = true
    }).catch(err => {
      if (!state.fatal) state.fatal = err
    })
    return flushChain
  }

  let cursor = 0
  const worker = async () => {
    while (!state.cancelled && !state.fatal) {
      const index = cursor++
      if (index >= pending.length) return
      const point = pending[index]
      try {
        const result = await checkPoint(point)
        buffer.push(toScanResultDoc(scanJobId, point, result))
      } catch (err) {
        if (!state.fatal) state.fatal = err
        return
      }
      if (buffer.length >= FLUSH_EVERY_POINTS || Date.now() - lastFlushAt >= FLUSH_INTERVAL_MS) flush()
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, pending.length || 1) }, worker))
  await flush()

  if (state.fatal) throw state.fatal
  if (state.cancelled) throw new ScanCancelledError()
  scanLog(scanJobId, `${label} finished in ${secondsSince(startedAt)}: ${summarizeRanks(saved)}`)
  return persisted
}

/** Ringscale fast path: every grid point through the On-Demand API, a 5×5 grid in seconds. */
function runOnDemandScan(scanJob, project, keyword, gridSize, radiusInKm, resume) {
  const checkPoint = async (point) => {
    for (let attempt = 0; ; attempt++) {
      try {
        // The slot is held only for the request itself, not during retry back-off
        const results = await withRequestSlot(() =>
          getRankingAtPoint({ keyword: keyword.keyword, lat: point.latitude, lng: point.longitude })
        )
        return buildPointResult(results, project.placeId, project.businessName)
      } catch (err) {
        if (err.status === 401 || err.status === 403) throw new OnDemandDeniedError(err.message)
        if (attempt < POINT_RETRIES && (err.status === 429 || err.status >= 500)) {
          await new Promise(r => setTimeout(r, 1500 * (attempt + 1)))
          continue
        }
        if (/credit/i.test(err.message)) throw err
        scanWarn(scanJob.id, `Pin ${point.row},${point.col} failed: ${err.message}`)
        return { found: false, rank: null, competitors: [], error: err.message }
      }
    }
  }
  return runPerPointScan(scanJob, project, gridSize, radiusInKm, resume, {
    label: 'Fast mode (Ringscale On-Demand)',
    concurrency: POINT_CONCURRENCY,
    checkPoint
  })
}

// ── Google Places scans: one Text Search per grid point ───────────────────
async function runGooglePlacesScan(scanJob, project, keyword, gridSize, radiusInKm, resume, { skipCache = false } = {}) {
  const searchRadiusMeters = scanJob.searchRadiusMeters || Math.round(radiusInKm * 1000) || 5000

  // Fail fast if today's Google budget is already used up (does not consume quota)
  await checkQuota({ consume: false })

  const checkPoint = async (point) => {
    // Rounded to 4 decimals (~11 m) so nearby re-scans share the cache
    const lat = Number(point.latitude.toFixed(4))
    const lng = Number(point.longitude.toFixed(4))
    const cacheKey = `scan:point:${keyword.keyword.toLowerCase().trim()}:${lat}:${lng}`

    if (redis && !skipCache) {
      try {
        const cached = await redis.get(cacheKey)
        if (cached) return buildPointResult(JSON.parse(cached), project.placeId, project.businessName)
      } catch {}
    }

    try {
      await acquireGoogleSlot()
      const results = (await searchKeywordAtPoint(keyword.keyword, point.latitude, point.longitude, searchRadiusMeters)) || []
      if (redis && results.length > 0) {
        try { await redis.set(cacheKey, JSON.stringify(results), 'EX', GOOGLE_POINT_CACHE_SECONDS) } catch {}
      }
      return buildPointResult(results, project.placeId, project.businessName)
    } catch (err) {
      if (err.message === 'DAILY_QUOTA_REACHED' || err.fatal) throw err
      scanWarn(scanJob.id, `Pin ${point.row},${point.col} failed: ${err.message}`)
      return { found: false, rank: null, competitors: [], error: err.message }
    }
  }

  return runPerPointScan(scanJob, project, gridSize, radiusInKm, resume, {
    label: 'Google Places scan',
    concurrency: GOOGLE_POINT_CONCURRENCY,
    checkPoint
  })
}

// ── Real scans: Ringscale runs the grid ───────────────────────────────────
async function runRingscaleScan(scanJob, project, keyword, gridSize, radius, unit, radiusInKm, resume) {
  const scanJobId = scanJob.id

  // Fast mode when the account has On-Demand access (and no standard scan is already in flight)
  if (!scanJob.externalReportKey && await hasOnDemandAccess()) {
    try {
      await prisma.scanJob.update({ where: { id: scanJobId }, data: { provider: 'ringscale-ondemand' } })
      return await runOnDemandScan(scanJob, project, keyword, gridSize, radiusInKm, resume)
    } catch (err) {
      if (!(err instanceof OnDemandDeniedError)) throw err
      scanWarn(scanJobId, `On-Demand access refused (${err.message}). Falling back to a standard Ringscale scan`)
      markOnDemandUnavailable()
      await prisma.scanResult.deleteMany({ where: { scanJobId } })
      await prisma.scanJob.update({ where: { id: scanJobId }, data: { provider: 'ringscale', processedPoints: 0 } })
    }
  }

  const totalPoints = gridSize * gridSize
  const startedAt = Date.now()
  let polls = 0

  // Moves the progress bar (capped at 90%) and checks for cancellation while we wait.
  const onTick = async () => {
    polls++
    scanLog(scanJobId, `Still processing at Ringscale (${secondsSince(startedAt)} elapsed, check #${polls})`)
    const estimated = Math.min(
      Math.floor(totalPoints * 0.9),
      Math.floor((Date.now() - startedAt) / ESTIMATED_MS_PER_POINT)
    )
    const job = await prisma.scanJob.update({
      where: { id: scanJobId },
      data: { processedPoints: estimated, heartbeatAt: new Date() },
      select: { status: true }
    })
    if (job.status === 'cancelled') throw new ScanCancelledError()
  }

  let reportKey = scanJob.externalReportKey || null
  let report = null

  if (scanSlots.running >= MAX_CONCURRENT_SCANS) {
    scanLog(scanJobId, `Waiting for a free scan slot (${MAX_CONCURRENT_SCANS} Ringscale scans already running)`)
  }
  await acquireScanSlot()
  try {
    if (!reportKey) {
      scanLog(scanJobId, `Standard mode: making sure "${project.businessName}" is in Ringscale saved locations`)
      await ensureLocationSaved(project.placeId)
      scanLog(scanJobId, `Submitting ${gridSize}x${gridSize} scan to Ringscale (radius ${radius} ${unit})`)
      const started = await runGridScan({
        placeId: project.placeId,
        keyword: keyword.keyword,
        lat: project.latitude,
        lng: project.longitude,
        gridSize,
        radius,
        measurement: unit
      })
      reportKey = started.reportKey
      report = started.report?.data_points ? started.report : null
      scanLog(scanJobId, report
        ? `Ringscale returned results immediately (report ${reportKey}, ${secondsSince(startedAt)})`
        : `Ringscale scan submitted (report ${reportKey}); checking every ${Math.round(POLL_INTERVAL_MS / 1000)}s`)
      // Save the key right away so a restart resumes polling instead of paying for a new scan
      if (reportKey) {
        await prisma.scanJob.update({
          where: { id: scanJobId },
          data: { provider: 'ringscale', externalReportKey: reportKey, heartbeatAt: new Date() }
        })
      }
    }

    if (!report) {
      if (!reportKey) throw new Error('Ringscale did not return scan results')
      if (scanJob.externalReportKey) scanLog(scanJobId, `Resuming: waiting for existing Ringscale report ${reportKey}`)
      report = await waitForScanReport(reportKey, { intervalMs: POLL_INTERVAL_MS, onTick })
    }
  } finally {
    releaseScanSlot()
  }

  const points = normalizeScanReport(report, gridSize, project.placeId)
  if (points.length === 0) throw new Error('Ringscale returned no grid points for this scan')

  // Results arrive all at once; replace anything a previous attempt wrote.
  await prisma.scanResult.deleteMany({ where: { scanJobId } })
  await prisma.scanResult.createMany({
    data: points.map(point => toScanResultDoc(scanJobId, point, point))
  })

  await prisma.scanJob.update({
    where: { id: scanJobId },
    data: {
      provider: 'ringscale',
      externalReportKey: report.report_key || reportKey,
      externalReportUrl: report.public_url || null,
      totalPoints: points.length
    }
  })
  scanLog(scanJobId, `Ringscale scan finished in ${secondsSince(startedAt)}: ${summarizeRanks(points)}`)
  return points.length
}

async function executeScanJob(scanJobId, options = {}) {
  const { resume = false, skipCache = false } = options

  try {
    const scanJob = await prisma.scanJob.findUnique({ where: { id: scanJobId } })
    if (!scanJob) {
      throw new Error('Scan job not found')
    }
    if (TERMINAL_STATUSES.includes(scanJob.status)) {
      return { success: false, error: `Scan already ${scanJob.status}` }
    }

    const [project, keyword] = await Promise.all([
      prisma.project.findUnique({ where: { id: scanJob.projectId } }),
      prisma.keyword.findUnique({ where: { id: scanJob.keywordId } })
    ])

    if (!project || !keyword) {
      throw new Error('Project or keyword not found')
    }

    const gridSettings = parseGridSettings(project)
    const isMock = gridSettings.isMock === true
    const scanProvider = getScanProvider()
    const gridSize = resolveGridSize(scanJob, gridSettings)
    const { radius, unit, radiusInKm } = resolveRadius(gridSettings)

    await prisma.scanJob.update({
      where: { id: scanJobId },
      data: {
        status: 'processing',
        provider: isMock ? 'mock' : scanProvider,
        gridSize,
        totalPoints: gridSize * gridSize,
        startedAt: scanJob.startedAt || new Date(),
        heartbeatAt: new Date()
      }
    })
    await invalidateUserStats(project.userId)

    const jobStartedAt = Date.now()
    scanLog(scanJobId, `${resume ? 'Resuming' : 'Starting'} scan: "${keyword.keyword}" for ${project.businessName} ` +
      `(${gridSize}x${gridSize} grid, ${radius} ${unit} radius, ${isMock ? 'mock/random' : scanProvider})`)

    let persisted
    if (isMock) {
      const gridPoints = generateHeatmapGrid(
        { lat: project.latitude, lng: project.longitude },
        'square',
        gridSize * gridSize,
        radiusInKm
      )
      persisted = await runMockScan(scanJob, project, keyword, gridPoints, radiusInKm, gridSettings, resume)
    } else if (scanProvider === 'ringscale') {
      persisted = await runRingscaleScan(scanJob, project, keyword, gridSize, radius, unit, radiusInKm, resume)
    } else {
      persisted = await runGooglePlacesScan(scanJob, project, keyword, gridSize, radiusInKm, resume, { skipCache })
    }

    // Only flip to completed if nobody cancelled it in the meantime
    await prisma.scanJob.updateMany({
      where: { id: scanJobId, status: { in: ACTIVE_STATUSES } },
      data: { status: 'completed', completedAt: new Date(), processedPoints: persisted }
    })

    // If this is a mock/random scan, delete any existing audit report
    // so the user sees the new mock results immediately in the "Full Report"
    if (isMock) {
      await prisma.businessAudit.deleteMany({ where: { projectId: project.id } })
    }

    if (redis) {
      try {
        await redis.del(`scan:results:${scanJobId}`, `scan:results:${scanJobId}:aggregate`)
      } catch (e) {
        console.warn('Redis Invalidation Error:', e.message)
      }
    }
    await invalidateUserStats(project.userId)

    scanLog(scanJobId, `✅ Completed in ${secondsSince(jobStartedAt)} (${persisted} pins saved)`)
    return { success: true, resultsCount: persisted }
  } catch (error) {
    if (error instanceof ScanCancelledError) {
      scanLog(scanJobId, '⏹ Cancelled')
      return { success: false, error: 'Cancelled' }
    }
    console.error(`[Scan ${String(scanJobId).slice(0, 8)}] ❌ Failed: ${error.message}`)
    const finalErrorMessage = friendlyScanError(error)

    try {
      await prisma.scanJob.updateMany({
        where: { id: scanJobId, status: { in: ACTIVE_STATUSES } },
        data: {
          status: 'failed',
          errorMessage: finalErrorMessage,
          completedAt: new Date()
        }
      })
    } catch (updateError) {
      console.error('Failed to mark scan job as failed:', updateError.message)
    }

    return { success: false, error: finalErrorMessage }
  }
}

// ─── STUCK-JOB RECOVERY ──────────────────────────────────────────────────────
// Scans run inside the web server process. If that process restarts (deploy,
// crash, OOM) mid-scan, the job used to stay "processing" forever and the UI
// sat at 99%. These helpers find such orphaned jobs and resume or close them.

async function claimRecovery(scanJobId) {
  if (!redis) return true
  try {
    const ok = await redis.set(`scan:recover:${scanJobId}`, '1', 'EX', 60, 'NX')
    return ok === 'OK'
  } catch {
    return true // runScanJob still refuses to double-start inside this process
  }
}

export async function recoverStaleScanJobs({ projectId } = {}) {
  const where = { status: { in: ACTIVE_STATUSES } }
  if (projectId) where.projectId = projectId

  const jobs = await prisma.scanJob.findMany({
    where,
    select: {
      id: true,
      projectId: true,
      processedPoints: true,
      totalPoints: true,
      createdAt: true,
      startedAt: true,
      heartbeatAt: true
    },
    take: 200
  })

  const now = Date.now()
  const summary = { resumed: 0, completed: 0, failed: 0 }

  for (const job of jobs) {
    if (ACTIVE_JOBS.has(job.id)) continue
    const lastBeat = new Date(job.heartbeatAt || job.startedAt || job.createdAt).getTime()
    if (now - lastBeat < STALE_MS) continue
    if (!(await claimRecovery(job.id))) continue
    if (ACTIVE_JOBS.has(job.id)) continue

    try {
      if (job.totalPoints > 0 && job.processedPoints >= job.totalPoints) {
        await prisma.scanJob.updateMany({
          where: { id: job.id, status: { in: ACTIVE_STATUSES } },
          data: { status: 'completed', completedAt: new Date() }
        })
        summary.completed++
      } else if (now - new Date(job.createdAt).getTime() < RESUME_WINDOW_MS) {
        console.warn(`[Scan Engine] Resuming orphaned scan job ${job.id} (${job.processedPoints}/${job.totalPoints})`)
        runScanJob(job.id, { resume: true }).catch(err => console.error('Resume scan error:', err))
        summary.resumed++
      } else {
        await prisma.scanJob.updateMany({
          where: { id: job.id, status: { in: ACTIVE_STATUSES } },
          data: {
            status: 'failed',
            errorMessage: 'Scan was interrupted before it finished. Please run it again.',
            completedAt: new Date()
          }
        })
        summary.failed++
      }
    } catch (err) {
      console.error(`[Scan Engine] Recovery failed for job ${job.id}:`, err.message)
    }
  }

  return summary
}

/** Throttled per-project recovery for request handlers that poll scan status. */
export async function maybeRecoverProjectScans(projectId) {
  if (!projectId) return
  const last = projectRecoveryRuns.get(projectId) || 0
  if (Date.now() - last < 20 * 1000) return
  projectRecoveryRuns.set(projectId, Date.now())
  if (projectRecoveryRuns.size > 5000) projectRecoveryRuns.clear()
  try {
    await recoverStaleScanJobs({ projectId })
  } catch (err) {
    console.warn('[Scan Engine] Project recovery check failed:', err.message)
  }
}

/** Starts a background sweep (once per process) that recovers orphaned scans. */
export function startScanJobSweeper() {
  if (globalThis.__rsScanSweeperStarted) return
  globalThis.__rsScanSweeperStarted = true

  const sweep = async () => {
    try {
      const { resumed, completed, failed } = await recoverStaleScanJobs()
      if (resumed || completed || failed) {
        console.log(`[Scan Engine] Sweeper: resumed ${resumed}, completed ${completed}, failed ${failed}`)
      }
    } catch (err) {
      console.warn('[Scan Engine] Sweeper error:', err.message)
    }
  }

  const first = setTimeout(sweep, 20 * 1000)
  first.unref?.()
  const timer = setInterval(sweep, 60 * 1000)
  timer.unref?.()
}
