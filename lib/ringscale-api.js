// Ringscale API client.
//
// Used for business search, grid scans and rank data. Every request is a
// form-encoded POST with the api_key in the body.
//
// Flow for one keyword scan:
//   1. ensureLocationSaved(placeId)  → the place must be in the account's Saved Locations
//   2. runGridScan(...)              → starts the scan (eager: replies within ~20s)
//   3. waitForScanReport(reportKey)  → polls /v1/reports/{key}/ until the scan is done
//   4. normalizeScanReport(report)   → grid points with row/col, rank and competitors

import redis from './redis.js'
import { getSecret } from './secrets.js'
import { reportSystemError } from './error-reporter.js'

/** Ringscale settings from the environment, e.g. ringscaleEnv('SCAN_MODE') reads RINGSCALE_SCAN_MODE. */
export const ringscaleEnv = (name) => process.env[`RINGSCALE_${name}`]

// The rank-data provider's API host; override with RINGSCALE_API_BASE_URL.
const BASE_URL = ringscaleEnv('API_BASE_URL') || 'https://api.localfalcon.com'
const PLATFORM = 'google'

export class RingscaleApiError extends Error {
  constructor(message, { status = 500, data = null } = {}) {
    super(message)
    this.name = 'RingscaleApiError'
    this.status = status
    this.data = data
  }
}

/**
 * Which service runs grid scans and business search: 'google' (Google Places API,
 * the default) or 'ringscale'. Set with SCAN_PROVIDER.
 */
export function getScanProvider() {
  return String(process.env.SCAN_PROVIDER || 'google').trim().toLowerCase() === 'ringscale' ? 'ringscale' : 'google'
}

export function isRingscaleConfigured() {
  return Boolean(getSecret('RINGSCALE_API_KEY'))
}

const isCreditMessage = (msg) => /credit/i.test(msg || '')

async function lfRequest(path, params = {}, { timeoutMs = 30000 } = {}) {
  const apiKey = getSecret('RINGSCALE_API_KEY')
  if (!apiKey) {
    throw new RingscaleApiError('RINGSCALE_API_KEY is not configured', { status: 500 })
  }

  const body = new URLSearchParams({ api_key: apiKey })
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== '') body.set(key, String(value))
  }

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  let response
  let json
  try {
    response = await fetch(`${BASE_URL}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body,
      signal: controller.signal
    })
    const text = await response.text()
    try {
      json = text ? JSON.parse(text) : {}
    } catch {
      json = { success: false, message: text.slice(0, 300) }
    }
  } catch (err) {
    if (err.name === 'AbortError') {
      throw new RingscaleApiError(`Ringscale request timed out (${path})`, { status: 504 })
    }
    throw new RingscaleApiError(`Ringscale request failed: ${err.message}`, { status: 502 })
  } finally {
    clearTimeout(timer)
  }

  const data = json?.data ?? null
  if (response.status === 202 || data?.status === 'processing') {
    return { processing: true, data: data || {} }
  }

  if (!response.ok || json?.success === false) {
    const message = (typeof json?.message === 'string' && json.message) || `Ringscale API error (${response.status})`
    const error = new RingscaleApiError(message, { status: response.status, data: json })
    if ([401, 403, 429].includes(response.status) || isCreditMessage(message)) {
      reportSystemError('RINGSCALE_API', error, { path, status: response.status })
    }
    throw error
  }

  return { processing: false, data }
}

const toNumber = (v, fallback = 0) => {
  const n = Number(v)
  return Number.isFinite(n) ? n : fallback
}

// ─── BUSINESS SEARCH ─────────────────────────────────────────────────────────

/**
 * Searches Google Maps businesses through Ringscale. Costs 2 Ringscale
 * credits per successful search, so results are cached for 24 hours.
 * Returns the same shape the app used for Google Places search results.
 */
export async function searchBusinessLocations(query, { proximity } = {}) {
  const q = String(query || '').trim()
  if (!q) return []

  const cacheKey = `lf:search:${q.toLowerCase()}:${String(proximity || '').toLowerCase().trim()}`
  if (redis) {
    try {
      const cached = await redis.get(cacheKey)
      if (cached) return JSON.parse(cached)
    } catch {}
  }

  const { data } = await lfRequest('/v2/locations/search', { name: q, proximity, platform: PLATFORM })
  const items = Array.isArray(data) ? data : (data?.results || [])

  const results = items.map(item => {
    const categoryKeys = item.categories && typeof item.categories === 'object' ? Object.keys(item.categories) : []
    return {
      placeId: item.place_id,
      name: item.name || '',
      address: item.address || '',
      latitude: toNumber(item.lat),
      longitude: toNumber(item.lng),
      rating: toNumber(item.rating),
      reviewCount: toNumber(item.reviews),
      primaryType: categoryKeys[0] || '',
      types: categoryKeys,
      phone: item.phone || '',
      website: item.url || '',
      mapLink: item.map_link || ''
    }
  }).filter(r => r.placeId)

  if (redis && results.length > 0) {
    try { await redis.set(cacheKey, JSON.stringify(results), 'EX', 86400) } catch {}
  }
  return results
}

// ─── SAVED LOCATIONS ─────────────────────────────────────────────────────────

const savedLocations = (globalThis.__rsLfSavedLocations ||= new Set())

/** Adds the place to the Ringscale account's Saved Locations (required before scanning). */
export async function ensureLocationSaved(placeId) {
  if (!placeId) throw new RingscaleApiError('Business has no Google place ID, so it cannot be scanned', { status: 400 })
  if (savedLocations.has(placeId)) return

  const cacheKey = `lf:saved:${placeId}`
  if (redis) {
    try {
      if (await redis.get(cacheKey)) {
        savedLocations.add(placeId)
        return
      }
    } catch {}
  }

  try {
    await lfRequest('/v2/locations/add', { platform: PLATFORM, place_id: placeId })
  } catch (err) {
    // The API does not document a "duplicate" response; treat anything that says the
    // place is already saved as success and let real failures surface.
    if (!/already|exist|duplicate/i.test(err.message)) throw err
  }

  savedLocations.add(placeId)
  if (redis) {
    try { await redis.set(cacheKey, '1', 'EX', 30 * 86400) } catch {}
  }
}

// ─── SCANS ───────────────────────────────────────────────────────────────────

/**
 * Starts a grid scan centered on lat/lng. With eager=true Ringscale replies
 * within ~20 seconds: either the finished report or a report_key to poll.
 */
export async function runGridScan({ placeId, keyword, lat, lng, gridSize, radius, measurement }) {
  const { processing, data } = await lfRequest('/v2/run-scan/', {
    place_id: placeId,
    keyword,
    lat,
    lng,
    grid_size: gridSize,
    radius,
    measurement,
    platform: PLATFORM,
    eager: 'true'
  }, { timeoutMs: 90000 })

  const reportKey = data?.report_key || null
  if (!reportKey && processing) {
    throw new RingscaleApiError('Ringscale accepted the scan but returned no report key', { status: 502, data })
  }
  return { reportKey, report: processing ? null : data }
}

export async function getScanReport(reportKey) {
  const { processing, data } = await lfRequest(`/v1/reports/${encodeURIComponent(reportKey)}/`)
  return processing ? null : data
}

/**
 * Polls a scan report until it is ready. `onTick` runs after every unfinished
 * poll; it can throw to stop waiting (e.g. when the job was cancelled).
 */
export async function waitForScanReport(reportKey, { intervalMs = 8000, timeoutMs = 20 * 60 * 1000, onTick } = {}) {
  const deadline = Date.now() + timeoutMs
  while (true) {
    const report = await getScanReport(reportKey)
    if (report?.data_points) return report
    if (Date.now() > deadline) {
      throw new RingscaleApiError('Ringscale scan did not finish in time', { status: 504 })
    }
    if (onTick) await onTick()
    await new Promise(resolve => setTimeout(resolve, intervalMs))
  }
}

/**
 * Converts a Ringscale report into grid points the app stores as ScanResults.
 * row 0 is the southern row and col 0 the western column, matching
 * generateHeatmapGrid(), so the preview pins and the scanned pins line up.
 */
export function normalizeScanReport(report, gridSize, targetPlaceId) {
  const raw = (report?.data_points || [])
    .map(p => ({ ...p, lat: toNumber(p.lat, NaN), lng: toNumber(p.lng, NaN) }))
    .filter(p => Number.isFinite(p.lat) && Number.isFinite(p.lng))
  if (raw.length === 0) return []

  const n = Math.max(1, Number(gridSize) || Math.round(Math.sqrt(raw.length)))
  const lats = raw.map(p => p.lat)
  const lngs = raw.map(p => p.lng)
  const minLat = Math.min(...lats)
  const minLng = Math.min(...lngs)
  const latStep = n > 1 ? (Math.max(...lats) - minLat) / (n - 1) : 0
  const lngStep = n > 1 ? (Math.max(...lngs) - minLng) / (n - 1) : 0
  const cell = (value, min, step) => step > 0 ? Math.min(n - 1, Math.max(0, Math.round((value - min) / step))) : 0

  return raw.map(point => {
    const rankNum = typeof point.rank === 'number' ? point.rank : parseInt(point.rank, 10)
    const found = point.found === true && Number.isFinite(rankNum) && rankNum > 0 && rankNum <= 20
    const results = Array.isArray(point.results) ? point.results : []

    const competitors = results
      .filter(r => r.place_id && r.place_id !== targetPlaceId)
      .slice(0, 5)
      .map(r => ({
        placeId: r.place_id,
        name: r.name || r.business || '',
        address: r.address || '',
        rank: toNumber(r.rank, null),
        rating: toNumber(r.rating),
        reviewCount: toNumber(r.reviews)
      }))

    return {
      latitude: point.lat,
      longitude: point.lng,
      row: cell(point.lat, minLat, latStep),
      col: cell(point.lng, minLng, lngStep),
      found,
      rank: found ? rankNum : null,
      competitors
    }
  })
}

// ─── ON-DEMAND (FAST) RANK CHECKS ────────────────────────────────────────────
// The On-Demand API returns the ranking at one coordinate immediately, so a whole
// grid can be checked in parallel in seconds. It needs the `on_demand_api_access`
// permission on the Ringscale account and is billed per request, separately
// from credits. Without it, scans fall back to the standard queued /v2/run-scan/.

const onDemandState = (globalThis.__rsLfOnDemand ||= { value: null, checkedAt: 0 })
// "Yes" is remembered for 6 hours so scans don't wait on the check; "no" is rechecked sooner.
const ON_DEMAND_RECHECK_MS = 10 * 60 * 1000
const ON_DEMAND_YES_TTL_MS = 6 * 60 * 60 * 1000

const truthy = (v) => v === true || v === 1 || v === '1' || v === 'true'

/** Whether fast per-point scans are available (cached: 6 hours if yes, 10 minutes if no). */
export async function hasOnDemandAccess() {
  const mode = (ringscaleEnv('SCAN_MODE') || 'auto').toLowerCase()
  if (mode === 'standard') return false
  const ttl = onDemandState.value ? ON_DEMAND_YES_TTL_MS : ON_DEMAND_RECHECK_MS
  if (onDemandState.value !== null && Date.now() - onDemandState.checkedAt < ttl) {
    return onDemandState.value
  }
  let value = mode === 'ondemand'
  if (!value) {
    try {
      const account = await getAccountInfo()
      value = truthy(account?.permissions?.on_demand_api_access)
    } catch (err) {
      console.warn('[Ringscale] Could not check On-Demand access:', err.message)
    }
  }
  // The account's permission flag can lag behind the access really being
  // enabled, so if it says no, try one On-Demand request and trust that.
  if (!value) {
    try {
      const results = await getRankingAtPoint({ keyword: 'restaurant', lat: 40.758, lng: -73.9855 })
      value = results.length > 0
    } catch (err) {
      console.warn('[Ringscale] On-Demand probe failed:', err.message)
    }
  }
  onDemandState.value = value
  onDemandState.checkedAt = Date.now()
  return value
}

export function markOnDemandUnavailable() {
  onDemandState.value = false
  onDemandState.checkedAt = Date.now()
}

/** Map Pack results at one coordinate, ordered by rank. */
export async function getRankingAtPoint({ keyword, lat, lng, zoom = 13 }) {
  const { data } = await lfRequest('/v1/result/', { keyword, lat, lng, zoom }, { timeoutMs: 30000 })
  const items = Array.isArray(data) ? data : (data?.results || [])
  // /v1/result/ returns title, map_id_encoded (the Google place ID), reviews_cnt
  // and latitude/longitude; the older names are kept as fallbacks.
  return items.map((r, i) => ({
    rank: toNumber(r.rank, i + 1),
    placeId: r.place_id || r.map_id_encoded || null,
    name: r.title || r.business || r.name || '',
    address: r.address || '',
    rating: toNumber(r.rating),
    reviewCount: toNumber(r.reviews_cnt ?? r.reviews),
    latitude: toNumber(r.latitude ?? r.lat),
    longitude: toNumber(r.longitude ?? r.lng)
  })).sort((a, b) => a.rank - b.rank)
}

// ─── ACCOUNT ─────────────────────────────────────────────────────────────────

/** Ringscale account info, including remaining credits. */
export async function getAccountInfo() {
  const { data } = await lfRequest('/v2/account')
  return data
}
