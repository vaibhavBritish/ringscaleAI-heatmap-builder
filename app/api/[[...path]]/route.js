import { v4 as uuidv4 } from 'uuid'
import { NextResponse } from 'next/server'
import bcrypt from 'bcryptjs'
import { getServerSession } from 'next-auth'
import { authOptions } from '@/lib/auth'
import { getPlaceDetails, searchBusinessByText } from '@/lib/google-places'
import { searchBusinessLocations } from '@/lib/ringscale-api'
import { normalizeGridSettings, isSupportedGridSize, gridSizeFromDensity } from '@/lib/grid-config'
import { generateGrid, calculateAnalytics } from '@/lib/grid-utils'
import { runScanJob, maybeRecoverProjectScans } from '@/lib/scan-engine'
import { createProjectOnce } from '@/lib/project-create'
import { collapseDuplicateProjects } from '@/lib/project-dedupe'
import prisma from '@/lib/prisma'
import redis from '@/lib/redis'
import { rateLimit } from '@/lib/rate-limit'
import { headers } from 'next/headers'
import { getSecret } from '@/lib/secrets'
import { FIRST_MILESTONE_DAYS, getLastAuditEmailSentAt } from '@/lib/audit-milestones'

let legacyProjectIndexCleanupAttempted = false

// Helper function to handle CORS
function handleCORS(response) {
  response.headers.set('Access-Control-Allow-Origin', process.env.CORS_ORIGINS || '*')
  response.headers.set('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS')
  response.headers.set('Access-Control-Allow-Headers', 'Content-Type, Authorization')
  response.headers.set('Access-Control-Allow-Credentials', 'true')
  return response
}

async function cleanupLegacyProjectClientSlugIndex() {
  if (legacyProjectIndexCleanupAttempted) return
  legacyProjectIndexCleanupAttempted = true

  try {
    await prisma.$runCommandRaw({
      dropIndexes: 'projects',
      index: 'projects_clientSlug_key'
    })
    console.info('[projects] Dropped legacy index projects_clientSlug_key')
  } catch (error) {
    // If index is already removed or command is not supported in this environment, continue.
    console.warn('[projects] Legacy index cleanup skipped:', error?.message || error)
  }
}

// ─── BATCHED PROJECT SUMMARIES ───────────────────────────────────────────────
// /projects and /dashboard/stats used to run 2-3 queries PER project (N+1), which
// made partner accounts with many businesses very slow. These load everything
// for a list of projects in a constant number of queries.

async function loadProjectSummaryData(projectIds) {
  const keywordCounts = new Map()
  const audits = new Map()
  if (!projectIds.length) return { keywordCounts, audits }

  const idSet = new Set(projectIds)
  const [keywordGroups, auditRows] = await Promise.all([
    prisma.keyword.groupBy({
      by: ['projectId'],
      where: { projectId: { in: projectIds } },
      _count: { _all: true }
    }),
    prisma.businessAudit.findMany({
      where: { OR: [{ id: { in: projectIds } }, { projectId: { in: projectIds } }] },
      select: { id: true, projectId: true, optimizationScore: true, updatedAt: true, auditDataJson: true }
    }).catch(err => {
      console.warn('[Projects] Audit lookup notice:', err.message)
      return []
    })
  ])

  for (const g of keywordGroups) keywordCounts.set(g.projectId, g._count._all)
  for (const a of auditRows) {
    if (idSet.has(a.id)) audits.set(a.id, a)
    else if (a.projectId && !audits.has(a.projectId)) audits.set(a.projectId, a)
  }
  return { keywordCounts, audits }
}

function auditMilestoneFields(projectCreatedAtRaw, audit) {
  const projectCreatedAt = new Date(projectCreatedAtRaw || Date.now())
  const daysElapsed = Math.max(0, Math.floor((Date.now() - projectCreatedAt.getTime()) / (1000 * 60 * 60 * 24)))
  let periodic = {}
  if (audit?.auditDataJson) {
    try {
      periodic = JSON.parse(audit.auditDataJson).periodicReports || {}
    } catch {}
  }

  const isDay15Available = daysElapsed >= FIRST_MILESTONE_DAYS
  const isDay30Available = daysElapsed >= 30

  return {
    hasAudit: !!audit,
    auditScore: audit?.optimizationScore ?? null,
    auditUpdatedAt: audit?.updatedAt || null,
    daysElapsed,
    daysToDay15: Math.max(0, FIRST_MILESTONE_DAYS - daysElapsed),
    daysToDay30: Math.max(0, 30 - daysElapsed),
    isDay15Available,
    isDay30Available,
    isDay15Locked: !isDay15Available,
    isDay30Locked: !isDay30Available,
    day15Score: periodic.day15?.optimizationScore ?? (isDay15Available ? audit?.optimizationScore : null),
    day15ScoreDelta: periodic.day15?.scoreDelta ?? null,
    day30Score: periodic.day30?.optimizationScore ?? (isDay30Available ? audit?.optimizationScore : null),
    day30ScoreDelta: periodic.day30?.scoreDelta ?? null,
    day30EmailSent: periodic.day30?.emailSent ?? false,
    day30EmailSentAt: periodic.day30?.emailSentAt ?? null,
    lastAuditEmailSentAt: getLastAuditEmailSentAt(periodic),
    periodicReports: periodic
  }
}

// Latest scan job per keyword, from one query over the project's jobs (newest first).
// Also auto-heals jobs whose points are all processed but whose status never flipped.
async function buildProjectScans(projectId, projectJobs) {
  const allKeywords = await prisma.keyword.findMany({ where: { projectId } })
  const latestByKeyword = new Map()
  for (const job of projectJobs) {
    if (!latestByKeyword.has(job.keywordId)) latestByKeyword.set(job.keywordId, job)
  }

  return Promise.all(allKeywords.map(async (kw) => {
    let latestJob = latestByKeyword.get(kw.id) || null

    if (
      latestJob &&
      ['queued', 'processing'].includes(latestJob.status) &&
      (latestJob.totalPoints || 0) > 0 &&
      (latestJob.processedPoints || 0) >= (latestJob.totalPoints || 0)
    ) {
      await prisma.scanJob.updateMany({
        where: { id: latestJob.id, status: { in: ['queued', 'processing'] } },
        data: { status: 'completed', completedAt: new Date() }
      })
      latestJob = { ...latestJob, status: 'completed' }
    }

    return {
      keyword: kw.keyword,
      keywordId: kw.id,
      scanId: latestJob?.id || null,
      status: latestJob?.status || 'none',
      processedPoints: latestJob?.processedPoints || 0,
      totalPoints: latestJob?.totalPoints || 0
    }
  }))
}

const PROJECT_JOB_SELECT = {
  id: true,
  keywordId: true,
  status: true,
  processedPoints: true,
  totalPoints: true,
  createdAt: true
}

// Get authenticated user
async function getAuthUser(request) {
  const session = await getServerSession(authOptions)
  return session?.user || null
}

// ─── AUTOMATION HELPERS ──────────────────────────────────────────────────────

async function triggerExternalSetup(project, user) {
  const logPath = "/Users/vaibhav/Documents/seo-heatman copy/Seo-heatmap-builder/debug-automation.log"
  let currentStep = "Initialization"
  
  try {
    console.log(`[Automation] 🚀 Starting Internal Monolith for: ${project?.businessName}`)
    
    if (!project?.businessName) {
      throw new Error("Missing business name")
    }

    currentStep = "Slug & Content Generation"
    const slug = project.businessName.toLowerCase().replace(/[^a-z0-9]/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '')
    const uniqueSlug = `${slug}-${Math.random().toString(36).substring(2, 6)}`
    
    // Fetch deep data from Google
    let place = null
    if (project.placeId) {
      try {
        place = await getPlaceDetails(project.placeId)
        console.log("[Automation] ✅ Fetched Google data locally.")
      } catch (e) {
        console.warn("[Automation] ⚠️ Google fetch failed:", e.message)
      }
    }

    const industry = place?.primaryType || project.primaryType || "Global Business"
    const description = place?.summary || `Experience quality ${industry} services at ${project.businessName}.`
    const website = place?.website || ""
    const gmbLink = project.placeId ? `https://www.google.com/maps/place/?q=place_id:${project.placeId}` : ""

    currentStep = "Database Entry"
    await prisma.project.update({
      where: { id: project.id },
      data: {
        clientSlug: uniqueSlug,
        industry: industry,
        description: description,
        gmbLink: gmbLink,
        heroImage: place?.heroImage || "https://images.unsplash.com/photo-1557804506-669a67965ba0?auto=format&fit=crop&q=80",
        reviewPageUrl: `/review/${uniqueSlug}`,
        qrCodeUrl: `/q/${uniqueSlug}`,
        keyFeatures: ["Verified Reviews", "Mobile Optimized", "AI Enhanced Feedback"]
      }
    })

    console.log("[Automation] 🎉 MONOLITH SETUP COMPLETE.")
    return { 
      success: true, 
      reviewUrl: `/review/${uniqueSlug}`, 
      qrUrl: `/q/${uniqueSlug}` 
    }

  } catch (err) {
    const errorMsg = `[Monolith Error] ${currentStep}: ${err.message}`
    console.error(errorMsg)
    
    try {
      require('fs').appendFileSync(logPath, `\n[${new Date().toISOString()}] ${errorMsg}\n`)
    } catch(e) {}

    return { success: false, error: err.message, step: currentStep }
  }
}

// ─────────────────────────────────────────────────────────────────────────────

// OPTIONS handler for CORS
export async function OPTIONS() {
  return handleCORS(new NextResponse(null, { status: 200 }))
}

// Route handler function
async function handleRoute(request, props) {
  const params = await props.params
  const { path = [] } = params
  const route = `/${path.join('/')}`
  const method = request.method

  try {
    // ==================== PUBLIC ROUTES ====================

    // Root endpoint
    if ((route === '/' || route === '/root') && method === 'GET') {
      return handleCORS(NextResponse.json({ message: 'Local Rank Heatmap API', version: '1.0.0' }))
    }

    // Health check
    if (route === '/health' && method === 'GET') {
      return handleCORS(NextResponse.json({ status: 'healthy', timestamp: new Date().toISOString() }))
    }

    // ==================== AUTH ROUTES ====================
    // Auth routes (register, me, login) are now handled by specific route handlers
    // in the app/api/auth directory for better performance and route isolation.


    // ==================== PROTECTED ROUTES ====================

    // Check authentication for protected routes
    const protectedPrefixes = ['/projects', '/keywords', '/scans', '/reports', '/dashboard', '/google']
    const isProtectedRoute = protectedPrefixes.some(prefix => route.startsWith(prefix))

    let currentUser = null
    if (isProtectedRoute) {
      currentUser = await getAuthUser(request)
      if (!currentUser) {
        return handleCORS(NextResponse.json({ error: 'Unauthorized' }, { status: 401 }))
      }
    }

    // Helper to check if plan/trial is expired (Time OR Credits)
    const isPlanExpired = (user) => {
      if (!user) return true
      if (['admin', 'superadmin'].includes(user.role)) return false
      const now = new Date()
      // Use planEndsAt if available, otherwise fallback to trialEndsAt
      const expiryDate = user.planEndsAt || user.trialEndsAt
      const isTimeExpired = expiryDate && new Date(expiryDate) < now
      const isCreditsExpired = (user.credits || 0) <= 0
      
      return isTimeExpired || isCreditsExpired
    }

    // Helper to get max radius based on plan (in miles)
    const getMaxRadius = (plan, role) => {
      if (['admin', 'superadmin'].includes(role)) return 100
      const p = (plan || 'trial')
        .toLowerCase()
        .replace('plan_', '')
        .replace(' ', '_')
        .replace('lite', 'advance')

      const limits = {
        'trial': 5,
        'advance': 5,
        'pro': 10,
        'pro_plus': 12.4 // 20km max
      }
      return limits[p] || 5
    }

    // Helper to verify project ownership (supports admins, staff, and clientSlug)
    const verifyProject = async (projectId, userId) => {
      const isAdminOrStaff = ['admin', 'superadmin', 'staff'].includes(currentUser?.role)
      const project = await prisma.project.findFirst({
        where: isAdminOrStaff
          ? { OR: [{ id: projectId }, { clientSlug: projectId }] }
          : { OR: [{ id: projectId }, { clientSlug: projectId }], userId }
      })
      return !!project
    }

    // Helper to verify scan ownership
    const verifyScan = async (scanId, userId) => {
      const scan = await prisma.scanJob.findFirst({ where: { id: scanId } })
      if (!scan) return false
      return verifyProject(scan.projectId, userId)
    }

    // ==================== PROXY ROUTES ====================

    // Image proxy for PDF generation (CORS bypass)
    if (route === '/proxy/image' && method === 'GET') {
      const { searchParams } = new URL(request.url)
      const imageUrl = searchParams.get('url')

      if (!imageUrl) {
        return handleCORS(NextResponse.json({ error: 'URL is required' }, { status: 400 }))
      }

      try {
        const headers = new Headers()
        const referer = process.env.BASE_URL || request.headers.get('referer') || ''
        if (referer) headers.set('Referer', referer)

        const response = await fetch(imageUrl, { headers })

        if (!response.ok) {
          const text = await response.text().catch(() => 'No error body')
          console.error('Google Map Proxy Error:', response.status, text)
          const errorMsg = text.length > 500 ? `Status ${response.status}` : text
          return handleCORS(NextResponse.json({ error: `Google Map Error: ${errorMsg}`, status: response.status }, { status: response.status }))
        }

        const blob = await response.blob()
        const responseHeaders = new Headers()
        responseHeaders.set('Content-Type', response.headers.get('Content-Type') || 'image/png')
        responseHeaders.set('Cache-Control', 'public, max-age=86400')

        const nextResponse = new NextResponse(blob, { status: 200, headers: responseHeaders })
        return handleCORS(nextResponse)
      } catch (error) {
        console.error('Proxy error:', error)
        return handleCORS(NextResponse.json({ error: 'Proxy error: ' + error.message }, { status: 500 }))
      }
    }

    // Secure Google Static Map Proxy (Constructs URL on server to hide API Key)
    if (route === '/google/static-map' && method === 'GET') {
      const { searchParams } = new URL(request.url)
      
      const apiKey = getSecret('GOOGLE_API_KEY')
      if (!apiKey) {
        return handleCORS(NextResponse.json({ error: 'Server API key missing' }, { status: 500 }))
      }

      // Build parameters string excluding the key
      const params = new URLSearchParams()
      searchParams.forEach((value, key) => {
        if (key !== 'key') {
          params.append(key, value)
        }
      })
      
      // Add the private key on the server
      params.append('key', apiKey)

      const staticMapUrl = `https://maps.googleapis.com/maps/api/staticmap?${params.toString()}`

      try {
        // No referrer header needed — server-side requests to Google Static Maps API
        // work with just the API key. Referrer restrictions should be removed from the
        // key in Google Cloud Console for server-side usage.
        const response = await fetch(staticMapUrl)
        if (!response.ok) {
          const text = await response.text().catch(() => 'Error')
          console.error('[StaticMap] Google API error:', response.status, text.substring(0, 300))
          return handleCORS(NextResponse.json({ error: `Google Map Error: ${text}` }, { status: response.status }))
        }

        const blob = await response.blob()
        const mapHeaders = new Headers()
        mapHeaders.set('Content-Type', 'image/png')
        mapHeaders.set('Cache-Control', 'public, max-age=86400')

        return handleCORS(new NextResponse(blob, { status: 200, headers: mapHeaders }))
      } catch (error) {
        console.error('[StaticMap] Fetch error:', error.message)
        return handleCORS(NextResponse.json({ error: 'Backend Map Error: ' + error.message }, { status: 500 }))
      }
    }

    // ==================== GOOGLE API ROUTES ====================

    // Search businesses (Ringscale business search; route path kept for existing clients)
    if (route === '/google/search-business' && method === 'POST') {
      // RATE LIMIT: 10 searches per 60 seconds
      const limiter = await rateLimit(currentUser.id, 'search-business', 10, 60)
      if (!limiter.success) {
        return handleCORS(NextResponse.json({ 
          error: 'Too many search attempts. Please wait a minute.',
          code: 'RATE_LIMIT_EXCEEDED'
        }, { status: 429 }))
      }
      const body = await request.json()
      const { query, proximity } = body

      if (!query) {
        return handleCORS(NextResponse.json({ error: 'Query is required' }, { status: 400 }))
      }

      // Ringscale first (cached 24h; each live search costs 2 Ringscale credits).
      // Its name search is strict and can drop businesses Google finds (data.true_count > count),
      // so fall back to Google search. Both return Google place IDs, so scans still run on Ringscale.
      let results = []
      let source = 'ringscale'
      try {
        results = await searchBusinessLocations(query, { proximity })
      } catch (lfErr) {
        console.warn('[Business Search] Ringscale search failed:', lfErr.message)
      }
      if (!results.length) {
        source = 'google'
        results = await searchBusinessByText(proximity ? `${query} ${proximity}` : query)
      }
      console.log(`[Business Search] "${query}" → ${results.length} result(s) from ${source === 'google' ? 'Google (Ringscale found none)' : 'Ringscale'}`)
      return handleCORS(NextResponse.json({ results, source }))
    }

    // Get place details
    if (route === '/google/place-details' && method === 'POST') {
      const body = await request.json()
      const { placeId } = body

      if (!placeId) {
        return handleCORS(NextResponse.json({ error: 'Place ID are required' }, { status: 400 }))
      }

      const cacheKey = `google:place:${placeId}`
      if (redis) {
        try {
          const cached = await redis.get(cacheKey)
          if (cached) return handleCORS(NextResponse.json(JSON.parse(cached)))
        } catch (e) {}
      }

      const details = await getPlaceDetails(placeId)

      if (redis && details) {
        try { await redis.set(cacheKey, JSON.stringify(details), 'EX', 604800) } catch (e) {}
      }

      return handleCORS(NextResponse.json(details))
    }

    // Keyword suggestions
    if (route === '/google/keyword-suggestions' && method === 'GET') {
      const { searchParams } = new URL(request.url)
      const query = searchParams.get('q')

      if (!query) {
        return handleCORS(NextResponse.json({ results: [] }))
      }

      const cacheKey = `google:suggestions:${query.toLowerCase().trim()}`
      if (redis) {
        try {
          const cached = await redis.get(cacheKey)
          if (cached) return handleCORS(NextResponse.json({ results: JSON.parse(cached), cached: true }))
        } catch (e) {}
      }

      const { getQuerySuggestions } = require('@/lib/google-places')
      const results = await getQuerySuggestions(query)

      if (redis && results?.length > 0) {
        try { await redis.set(cacheKey, JSON.stringify(results), 'EX', 86400) } catch (e) {}
      }

      return handleCORS(NextResponse.json({ results }))
    }

    // ==================== PROJECT ROUTES ====================

    if (route === '/projects' && method === 'GET') {
      const cacheKey = `user:projects:${currentUser.id}`
      if (redis) {
        try {
          const cached = await redis.get(cacheKey)
          if (cached) return handleCORS(NextResponse.json(JSON.parse(cached)))
        } catch (e) {}
      }

      const projects = await prisma.project.findMany({
        where: { userId: currentUser.id },
        select: {
          id: true,
          businessName: true,
          placeId: true,
          address: true,
          latitude: true,
          longitude: true,
          createdAt: true
          // we omit gridSettings here as it's not needed for the list view
        },
        orderBy: { createdAt: 'desc' }
      })

      // Keyword counts, latest scan and audit status for ALL projects in a few batched queries
      const projectIds = projects.map(p => p.id)
      const [{ keywordCounts, audits }, scanRows] = await Promise.all([
        loadProjectSummaryData(projectIds),
        projectIds.length
          ? prisma.scanJob.findMany({
              where: { projectId: { in: projectIds } },
              select: { projectId: true, status: true, createdAt: true },
              orderBy: { createdAt: 'desc' }
            })
          : []
      ])
      const latestScanByProject = new Map()
      for (const s of scanRows) {
        if (!latestScanByProject.has(s.projectId)) latestScanByProject.set(s.projectId, s)
      }

      const enrichedProjects = projects.map((project) => {
        const latestScan = latestScanByProject.get(project.id)
        return {
          ...project,
          keywordCount: keywordCounts.get(project.id) || 0,
          latestScanDate: latestScan?.createdAt || null,
          latestScanStatus: latestScan?.status || null,
          ...auditMilestoneFields(project.createdAt, audits.get(project.id))
        }
      })
      // Each business once: hide duplicate copies of the same place (kept in the DB)
      const scanCountByProject = new Map()
      for (const s of scanRows) scanCountByProject.set(s.projectId, (scanCountByProject.get(s.projectId) || 0) + 1)
      const visibleProjects = collapseDuplicateProjects(enrichedProjects, p =>
        (scanCountByProject.get(p.id) || 0) * 1000 + p.keywordCount)

      const projectsResponse = { projects: visibleProjects }
      if (redis) {
        try { await redis.set(cacheKey, JSON.stringify(projectsResponse), 'EX', 300) } catch (e) {}
      }

      return handleCORS(NextResponse.json(projectsResponse))
    }

    // Create or update project
    if (route === '/projects' && method === 'POST') {
      // RATE LIMIT: 5 projects per 60 seconds (generous but prevents rapid-fire)
      const limiter = await rateLimit(currentUser.id, 'create-project', 5, 60)
      if (!limiter.success) {
        return handleCORS(NextResponse.json({ 
          error: 'Too many project creation attempts. Please wait a minute.',
          code: 'RATE_LIMIT_EXCEEDED'
        }, { status: 429 }))
      }

      const body = await request.json()
      const businessName = body.businessName || body.name
      const placeId = body.placeId || body.businessId
      const coordinates = body.coordinates || { lat: body.latitude, lng: body.longitude }
      const { address, primaryType, keywords = [] } = body
      // Scans run on Ringscale square grids (3x3, 5x5, 7x7)
      const gridSettings = body.gridSettings ? normalizeGridSettings(body.gridSettings) : null

      if (!businessName || !placeId) {
        return handleCORS(NextResponse.json({ error: 'Business name and place ID are required' }, { status: 400 }))
      }

      if (isPlanExpired(currentUser)) {
        return handleCORS(NextResponse.json({
          error: 'Plan expired or out of credits. Please upgrade to continue scanning.',
          code: 'PLAN_EXPIRED',
          credits: currentUser.credits
        }, { status: 403 }))
      }

      // Check for existing project with this placeId for this user
      let project = await prisma.project.findFirst({ where: { placeId, userId: currentUser.id } })

      let projectId
      if (project) {
        projectId = project.id
        project = await prisma.project.update({
          where: { id: projectId },
          data: {
            businessName,
            address: address || project.address,
            latitude: coordinates?.lat || project.latitude,
            longitude: coordinates?.lng || project.longitude,
            gridSettings: gridSettings || project.gridSettings,
            updatedAt: new Date()
          }
        })
      } else {
        projectId = uuidv4()
        try {
          // Locked find-or-create: requests arriving together get the same project
          project = await createProjectOnce({
            id: projectId,
            userId: currentUser.id,
            companyId: currentUser.companyId,
            businessName,
            placeId,
            address: address || '',
            latitude: coordinates?.lat || 0,
            longitude: coordinates?.lng || 0,
            primaryType: primaryType || '',
            gridSettings: gridSettings || null,
            createdAt: new Date(),
            updatedAt: new Date()
          })
          projectId = project.id
        } catch (createError) {
          const isLegacyClientSlugConflict =
            createError?.code === 'P2002' &&
            String(createError?.meta?.target || '').includes('projects_clientSlug_key')

          if (!isLegacyClientSlugConflict) throw createError
        }
        if (!project) {

          await cleanupLegacyProjectClientSlugIndex()

          // Retry once after cleaning up stale DB index.
          project = await prisma.project.create({
            data: {
              id: projectId,
              userId: currentUser.id,
              companyId: currentUser.companyId,
              businessName,
              placeId,
              address: address || '',
              latitude: coordinates?.lat || 0,
              longitude: coordinates?.lng || 0,
              primaryType: primaryType || '',
              gridSettings: gridSettings || null,
              createdAt: new Date(),
              updatedAt: new Date()
            }
          })
        }
      }

      // Radius validation
      const maxAllowedRadiusMiles = getMaxRadius(currentUser.plan, currentUser.role)
      const requestedRadius = gridSettings?.radius || 5
      const requestedUnit = gridSettings?.unit || 'km'
      const requestedRadiusMiles = requestedUnit === 'km' ? requestedRadius / 1.60934 : requestedRadius
      
      if (requestedRadiusMiles > maxAllowedRadiusMiles + 0.1) { // 0.1 margin for float errors
        return handleCORS(NextResponse.json({
          error: `Your current plan allows a maximum search radius of ${maxAllowedRadiusMiles} miles (${Math.round(maxAllowedRadiusMiles * 1.60934)} km). Please upgrade for more.`,
          maxAllowedRadius: maxAllowedRadiusMiles
        }, { status: 403 }))
      }

      // Automatically add keywords and start scan jobs
      const scanJobIds = []
      if (keywords.length > 0) {
        const isAdmin = ['admin', 'superadmin'].includes(currentUser.role)
        // Credit check: 100 credits per keyword (waived for admins)
        const creditsNeeded = isAdmin ? 0 : keywords.length * 100
        const userDoc = await prisma.user.findUnique({ where: { id: currentUser.id } })
        if (!isAdmin && (userDoc?.credits || 0) < creditsNeeded) {
          return handleCORS(NextResponse.json({
            error: `Not enough credits. You need ${creditsNeeded} credits for ${keywords.length} keyword(s). You have ${userDoc?.credits || 0}.`,
            creditsNeeded,
            creditsAvailable: userDoc?.credits || 0
          }, { status: 402 }))
        }

        let keywordsAdded = 0
        for (const kw of keywords) {
          let kwDoc = await prisma.keyword.findFirst({ where: { projectId, keyword: kw } })

          if (!kwDoc) {
            kwDoc = await prisma.keyword.create({
              data: {
                id: uuidv4(),
                projectId,
                keyword: kw,
                createdAt: new Date(),
                updatedAt: new Date()
              }
            })
            keywordsAdded++
          }

          // Create a new scan job for this keyword
          const scanJobId = uuidv4()
          const radius = gridSettings?.radius || 5
          const unit = gridSettings?.unit || 'km'
          const calculatedRadiusMeters = unit === 'mi' ? Math.round(radius * 1609.34) : Math.round(radius * 1000)

          await prisma.scanJob.create({
            data: {
              id: scanJobId,
              projectId,
              keywordId: kwDoc.id,
              status: 'queued',
              processedPoints: 0,
              gridSize: gridSettings?.gridSize || 5,
              totalPoints: gridSettings?.density || 25,
              searchRadiusMeters: calculatedRadiusMeters,
              createdAt: new Date()
            }
          })
          scanJobIds.push(scanJobId)

          // Trigger the job in background
          runScanJob(scanJobId).catch(err => console.error('Background scan error:', err))
        }

        // Deduct credits for newly added keywords only (waived for admins)
        if (!isAdmin && keywordsAdded > 0) {
          await prisma.user.update({
            where: { id: currentUser.id },
            data: { credits: { decrement: keywordsAdded * 100 } }
          })
        }
      }

      const updatedUser = await prisma.user.findUnique({ where: { id: currentUser.id } })

      // TRIGGER AUTOMATION IN BACKGROUND
      triggerExternalSetup(project, updatedUser).catch(err => console.error('Automation trigger error:', err))

      // Invalidate dashboard stats
      if (redis) {
        try { 
          await redis.del(`user:stats:${currentUser.id}`)
          await redis.del(`user:projects:${currentUser.id}`)
        } catch (e) {}
      }

      return handleCORS(NextResponse.json({ project, scanJobIds, creditsRemaining: updatedUser?.credits || 0 }))
    }

    // Get single project
    const projectMatch = route.match(/^\/projects\/([^/]+)$/)
    if (projectMatch && method === 'GET') {
      const projectId = projectMatch[1]
      const isAdminOrStaff = ['admin', 'superadmin', 'staff'].includes(currentUser?.role)
      let project = await prisma.project.findFirst({
        where: isAdminOrStaff
          ? { OR: [{ id: projectId }, { clientSlug: projectId }] }
          : { OR: [{ id: projectId }, { clientSlug: projectId }], userId: currentUser.id }
      })

      if (!project) {
        return handleCORS(NextResponse.json({ error: 'Project not found' }, { status: 404 }))
      }

      // If coordinates are 0 or missing, dynamically resolve them to the exact business location
      if (!project.latitude || !project.longitude || (project.latitude === 0 && project.longitude === 0)) {
        try {
          if (project.placeId && project.placeId.startsWith('ChIJ')) {
            const place = await getPlaceDetails(project.placeId)
            if (place && place.latitude && place.longitude) {
              project.latitude = place.latitude
              project.longitude = place.longitude
              if (place.address && (!project.address || project.address.startsWith('Website:'))) {
                project.address = place.address
              }
              await prisma.project.update({
                where: { id: project.id },
                data: {
                  latitude: place.latitude,
                  longitude: place.longitude,
                  address: project.address
                }
              }).catch(() => {})
            }
          }
        } catch (coordErr) {
          console.warn('[projects/:id] Auto-resolve coordinates error:', coordErr.message)
        }
      }

      const keywords = await prisma.keyword.findMany({
        where: { projectId: project.id },
        orderBy: { createdAt: 'desc' }
      })
      let scans = await prisma.scanJob.findMany({
        where: { projectId: project.id },
        orderBy: { createdAt: 'desc' },
        take: 10
      })

      // Auto-populate completed scan from BusinessAudit if scanJobs table is empty
      if (scans.length === 0) {
        try {
          const audit = await prisma.businessAudit.findFirst({
            where: { OR: [{ id: project.id }, { projectId: project.id }] }
          })
          if (audit?.auditDataJson) {
            const auditData = JSON.parse(audit.auditDataJson)
            if (Array.isArray(auditData.scanResults) && auditData.scanResults.length > 0 && keywords.length > 0) {
              const defaultKw = keywords[0]
              const scanJobId = uuidv4()
              const newScan = await prisma.scanJob.create({
                data: {
                  id: scanJobId,
                  projectId: project.id,
                  keywordId: defaultKw.id,
                  status: 'completed',
                  gridSize: 7,
                  spacingMeters: 1000,
                  searchRadiusMeters: 3000,
                  processedPoints: auditData.scanResults.length,
                  totalPoints: auditData.scanResults.length,
                  createdAt: new Date(),
                  completedAt: new Date()
                }
              })
              const compJson = JSON.stringify(auditData.competitors || [])
              await Promise.all(auditData.scanResults.map((pt, idx) => prisma.scanResult.create({
                data: {
                  id: uuidv4(),
                  scanJobId,
                  rowIndex: Math.floor(idx / 7),
                  colIndex: idx % 7,
                  latitude: pt.latitude,
                  longitude: pt.longitude,
                  found: pt.found ?? true,
                  rank: pt.rank ?? 3,
                  competitorsJson: compJson,
                  createdAt: new Date()
                }
              })))
              scans = [newScan]
            }
          }
        } catch (e) {
          console.warn('[projects/:id] Auto-seed scan from audit error:', e.message)
        }
      }

      return handleCORS(NextResponse.json({ project, keywords, scans }))
    }

    // Delete project
    if (projectMatch && method === 'DELETE') {
      const projectId = projectMatch[1]
      await prisma.project.deleteMany({ where: { id: projectId, userId: currentUser.id } })
      await prisma.keyword.deleteMany({ where: { projectId } })
      await prisma.scanJob.deleteMany({ where: { projectId } })

      // Invalidate dashboard stats
      if (redis) {
        try { 
          await redis.del(`user:stats:${currentUser.id}`)
          await redis.del(`user:projects:${currentUser.id}`)
        } catch (e) {}
      }

      return handleCORS(NextResponse.json({ success: true }))
    }

    // SETUP ASSETS (Review Page + QR) - MANUAL TRIGGER
    const setupAssetsMatch = route.match(/^\/projects\/([^/]+)\/setup-assets$/)
    if (setupAssetsMatch && method === 'POST') {
      const projectId = setupAssetsMatch[1]
      const project = await prisma.project.findFirst({ where: { id: projectId, userId: currentUser.id } })

      if (!project) {
        return handleCORS(NextResponse.json({ error: 'Project not found' }, { status: 404 }))
      }

      const result = await triggerExternalSetup(project, currentUser)
      if (!result || result.success === false) {
        return handleCORS(NextResponse.json({ 
          error: result?.error || 'Failed to generate assets. Unknown error occurred.',
          details: result?.step ? `Failed at step: ${result.step}` : 'Ensure services are online.' 
        }, { status: 500 }))
      }

      return handleCORS(NextResponse.json(result))
    }

    // ==================== KEYWORD ROUTES ====================

    // List keywords for project
    const keywordsMatch = route.match(/^\/projects\/([^/]+)\/keywords$/)
    if (keywordsMatch && method === 'GET') {
      const projectId = keywordsMatch[1]
      if (!(await verifyProject(projectId, currentUser.id))) {
        return handleCORS(NextResponse.json({ error: 'Project not found' }, { status: 404 }))
      }

      const keywords = await prisma.keyword.findMany({
        where: { projectId },
        orderBy: { createdAt: 'desc' }
      })
      return handleCORS(NextResponse.json({ keywords }))
    }

    // Create keyword
    if (keywordsMatch && method === 'POST') {
      const projectId = keywordsMatch[1]
      if (!(await verifyProject(projectId, currentUser.id))) {
        return handleCORS(NextResponse.json({ error: 'Project not found' }, { status: 404 }))
      }

      const body = await request.json()
      const { keyword } = body

      if (!keyword) {
        return handleCORS(NextResponse.json({ error: 'Keyword is required' }, { status: 400 }))
      }

      // Check for existing keyword in this project (case-insensitive)
      const existingKeyword = await prisma.keyword.findFirst({
        where: {
          projectId,
          keyword: { equals: keyword.trim(), mode: 'insensitive' }
        }
      })

      if (existingKeyword) {
        const userDoc = await prisma.user.findUnique({ where: { id: currentUser.id } })
        return handleCORS(NextResponse.json({ ...existingKeyword, creditsRemaining: userDoc?.credits || 0 }))
      }

      // Credit check: 100 credits per new keyword (waived for admins)
      const isAdmin = ['admin', 'superadmin'].includes(currentUser.role)
      const KEYWORD_COST = isAdmin ? 0 : 100
      const userDoc = await prisma.user.findUnique({ where: { id: currentUser.id } })
      const currentCredits = userDoc?.credits || 0

      const notEnoughCredits = (have) => handleCORS(NextResponse.json({
        error: `Not enough credits. Adding a keyword costs ${KEYWORD_COST} credits. You have ${have}.`,
        creditsRemaining: have,
        creditsNeeded: KEYWORD_COST
      }, { status: 402 }))

      if (!isAdmin && currentCredits < KEYWORD_COST) {
        return notEnoughCredits(currentCredits)
      }

      // Check-and-deduct in ONE atomic update, so two requests at the same moment can't
      // both pass the balance check and push credits below zero
      if (!isAdmin && KEYWORD_COST > 0) {
        const charged = await prisma.user.updateMany({
          where: { id: currentUser.id, credits: { gte: KEYWORD_COST } },
          data: { credits: { decrement: KEYWORD_COST } }
        })
        if (charged.count === 0) {
          const fresh = await prisma.user.findUnique({ where: { id: currentUser.id }, select: { credits: true } })
          return notEnoughCredits(fresh?.credits || 0)
        }
      }

      let keywordDoc
      try {
        keywordDoc = await prisma.keyword.create({
          data: {
            id: uuidv4(),
            projectId,
            keyword,
            createdAt: new Date(),
            updatedAt: new Date()
          }
        })
      } catch (createErr) {
        // Refund: the keyword was never created
        if (!isAdmin && KEYWORD_COST > 0) {
          await prisma.user.update({
            where: { id: currentUser.id },
            data: { credits: { increment: KEYWORD_COST } }
          }).catch(() => {})
        }
        throw createErr
      }

      const updatedUser = isAdmin
        ? userDoc
        : await prisma.user.findUnique({ where: { id: currentUser.id }, select: { credits: true } })

      return handleCORS(NextResponse.json({
        ...keywordDoc,
        creditsDeducted: KEYWORD_COST,
        creditsRemaining: updatedUser?.credits ?? 0
      }))
    }

    // Delete keyword
    const keywordDeleteMatch = route.match(/^\/keywords\/([^/]+)$/)
    if (keywordDeleteMatch && method === 'DELETE') {
      const keywordId = keywordDeleteMatch[1]
      const keywordDoc = await prisma.keyword.findFirst({ where: { id: keywordId } })
      if (!keywordDoc || !(await verifyProject(keywordDoc.projectId, currentUser.id))) {
        return handleCORS(NextResponse.json({ error: 'Keyword not found' }, { status: 404 }))
      }
      await prisma.keyword.delete({ where: { id: keywordId } })
      return handleCORS(NextResponse.json({ success: true }))
    }

    // ==================== SCAN ROUTES ====================

    // Create scan job(s)
    if (route === '/scans' && method === 'POST') {
      // RATE LIMIT: 5 scans per 10 seconds
      const limiter = await rateLimit(currentUser.id, 'create-scan', 5, 10)
      if (!limiter.success) {
        return handleCORS(NextResponse.json({ 
          error: 'Too many requests. Please wait a few seconds before starting another scan.',
          code: 'RATE_LIMIT_EXCEEDED'
        }, { status: 429 }))
      }

      const body = await request.json()
      const { 
        projectId, 
        keywordId, 
        keywordIds, 
        gridSize = 5, 
        density = 25,
        spacingMeters = 1000, 
        searchRadiusMeters: bodyRadiusMeters,
        radius,
        unit = 'km'
      } = body

      let searchRadiusMeters = bodyRadiusMeters
      if (!searchRadiusMeters && radius) {
        searchRadiusMeters = unit === 'mi' ? Math.round(radius * 1609.34) : Math.round(radius * 1000)
      } else if (!searchRadiusMeters) {
        searchRadiusMeters = 5000
      }

      if (!projectId || (!keywordId && (!keywordIds || !keywordIds.length))) {
        return handleCORS(NextResponse.json({ error: 'Project ID and keyword ID(s) are required' }, { status: 400 }))
      }

      if (!(await verifyProject(projectId, currentUser.id))) {
        return handleCORS(NextResponse.json({ error: 'Project not found' }, { status: 404 }))
      }

      // Radius validation
      const isAdmin = ['admin', 'superadmin'].includes(currentUser.role)
      const maxAllowedRadius = isAdmin ? 100 : 12.4
      const requestedRadius = radius || (bodyRadiusMeters ? bodyRadiusMeters / 1609.34 : 5)
      const requestedRadiusMiles = unit === 'mi' ? requestedRadius : requestedRadius / 1.60934
      
      if (!isAdmin && requestedRadiusMiles > maxAllowedRadius + 0.1) {
        return handleCORS(NextResponse.json({
          error: `Your current plan allows a maximum search radius of ${maxAllowedRadius} miles. Please upgrade for more.`,
          maxAllowedRadius
        }, { status: 403 }))
      }

      if (isPlanExpired(currentUser)) {
        return handleCORS(NextResponse.json({
          error: 'Plan expired or out of credits. Please upgrade to continue scanning.',
          code: 'PLAN_EXPIRED',
          credits: currentUser.credits
        }, { status: 403 }))
      }

      const idsToProcess = keywordIds || [keywordId]
      const scanJobs = []
      const scanGridSize = isSupportedGridSize(gridSize) ? Number(gridSize) : gridSizeFromDensity(density)

      for (const id of idsToProcess) {
        const scanJob = await prisma.scanJob.create({
          data: {
            id: uuidv4(),
            projectId,
            keywordId: id,
            status: 'queued',
            gridSize: scanGridSize,
            spacingMeters,
            searchRadiusMeters,
            processedPoints: 0,
            totalPoints: scanGridSize * scanGridSize,
            createdAt: new Date()
          }
        })
        // Start scan in background (async)
        runScanJob(scanJob.id).catch(err => console.error('Background scan error:', err))
        scanJobs.push(scanJob)
      }

      // Invalidate dashboard stats
      if (redis) {
        try { 
          await redis.del(`user:stats:${currentUser.id}`)
          await redis.del(`user:projects:${currentUser.id}`)
        } catch (e) {}
      }

      return handleCORS(NextResponse.json(scanJobs.length === 1 ? scanJobs[0] : { success: true, count: scanJobs.length, scans: scanJobs }))
    }

    // Cancel scan job
    const scanCancelMatch = route.match(/^\/scans\/([^/]+)\/cancel$/)
    if (scanCancelMatch && method === 'POST') {
      const scanJobId = scanCancelMatch[1]
      if (!(await verifyScan(scanJobId, currentUser.id))) {
        return handleCORS(NextResponse.json({ error: 'Scan not found' }, { status: 404 }))
      }
      await prisma.scanJob.update({
        where: { id: scanJobId },
        data: { status: 'cancelled', completedAt: new Date() }
      })
      return handleCORS(NextResponse.json({ success: true }))
    }

    // Get scan job status
    const scanStatusMatch = route.match(/^\/scans\/([^/]+)$/)
    if (scanStatusMatch && method === 'GET') {
      const scanId = scanStatusMatch[1]
      let scanJob = await prisma.scanJob.findFirst({ where: { id: scanId } })

      if (!scanJob || !(await verifyProject(scanJob.projectId, currentUser.id))) {
        return handleCORS(NextResponse.json({ error: 'Scan job not found' }, { status: 404 }))
      }

      // Resume/close the job if it was orphaned by a server restart (throttled per project)
      if (['queued', 'processing'].includes(scanJob.status)) {
        await maybeRecoverProjectScans(scanJob.projectId)
        scanJob = (await prisma.scanJob.findFirst({ where: { id: scanId } })) || scanJob
      }

      return handleCORS(NextResponse.json(scanJob))
    }

    // Get scan results
    const scanResultsMatch = route.match(/^\/scans\/([^/]+)\/results$/)
    if (scanResultsMatch && method === 'GET') {
      const scanId = scanResultsMatch[1]

      let scanJob = await prisma.scanJob.findFirst({ where: { id: scanId } })
      if (!scanJob || !(await verifyProject(scanJob.projectId, currentUser.id))) {
        return handleCORS(NextResponse.json({ error: 'Scan job not found' }, { status: 404 }))
      }

      const urlObj = new URL(request.url)
      const isAggregate = urlObj.searchParams.get('aggregate') === 'true'

      const cacheKey = `scan:results:${scanId}${isAggregate ? ':aggregate' : ''}`
      if (redis) {
        try {
          const cached = await redis.get(cacheKey)
          if (cached) {
            return handleCORS(NextResponse.json(JSON.parse(cached)))
          }
        } catch (e) {
          console.warn('Redis Cache Get Error:', e)
        }
      }

      // While a scan is in flight, make sure it isn't an orphan left behind by a restart
      // (this is what used to leave the progress bar stuck at 99%)
      const isActiveScan = ['queued', 'processing'].includes(scanJob.status)
      if (isActiveScan || isAggregate) {
        await maybeRecoverProjectScans(scanJob.projectId)
        if (isActiveScan) {
          scanJob = (await prisma.scanJob.findFirst({ where: { id: scanId } })) || scanJob
        }
      }

      // One query for all of this project's jobs (used for aggregate + per-keyword status)
      const [project, keyword, projectJobs] = await Promise.all([
        prisma.project.findFirst({ where: { id: scanJob.projectId } }),
        prisma.keyword.findFirst({ where: { id: scanJob.keywordId } }),
        prisma.scanJob.findMany({
          where: { projectId: scanJob.projectId },
          select: PROJECT_JOB_SELECT,
          orderBy: { createdAt: 'desc' }
        })
      ])

      let mergedResults = []

      if (isAggregate) {
        // ALL scan jobs for this project, to get project-wide best ranks
        const allProjectScanJobIds = projectJobs.map(j => j.id)

        // Fetch ALL results across ALL jobs, but exclude competitorsJson for the first pass to save memory
        const allResults = await prisma.scanResult.findMany({
          where: { scanJobId: { in: allProjectScanJobIds } },
          select: {
            id: true,
            rowIndex: true,
            colIndex: true,
            latitude: true,
            longitude: true,
            found: true,
            rank: true,
            scanJobId: true
          }
        })

        // Group by coordinate (row,col) and pick BEST RANK ID
        const bestResultMap = new Map()
        
        allResults.forEach(r => {
          if (r.rowIndex === null) return 

          const coordKey = `${r.rowIndex},${r.colIndex}`
          const existing = bestResultMap.get(coordKey)

          if (!r.found && (!existing || !existing.found)) {
            if (!existing) bestResultMap.set(coordKey, r)
            return
          }
          
          if (!existing || !existing.found || (r.rank && (!existing.rank || r.rank < existing.rank))) {
            bestResultMap.set(coordKey, r)
          }
        })

        // Fetch competitorsJson only for the best results to save significant memory
        const bestIds = Array.from(bestResultMap.values()).map(r => r.id)
        const detailedResults = await prisma.scanResult.findMany({
          where: { id: { in: bestIds } },
          select: {
            id: true,
            competitorsJson: true,
            errorMessage: true
          }
        })
        const detailMap = new Map(detailedResults.map(d => [d.id, d]))

        mergedResults = Array.from(bestResultMap.values()).sort((a, b) => {
          if (a.rowIndex !== b.rowIndex) return a.rowIndex - b.rowIndex
          return a.colIndex - b.colIndex
        }).map(r => {
          const detail = detailMap.get(r.id)
          return {
            ...r,
            competitors: detail?.competitorsJson ? JSON.parse(detail.competitorsJson) : [],
            error: detail?.errorMessage || null
          }
        })
      } else {
        // Standard single-scan result (Hybrid)
        const scanResults = await prisma.scanResult.findMany({
          where: { scanJobId: scanId },
          select: {
            id: true,
            scanJobId: true,
            scanPointId: true,
            rowIndex: true,
            colIndex: true,
            latitude: true,
            longitude: true,
            found: true,
            rank: true,
            errorMessage: true,
            competitorsJson: true
          },
          orderBy: [{ rowIndex: 'asc' }, { colIndex: 'asc' }]
        })

        // For backward compatibility, check if we need points
        const needsPoints = scanResults.some(r => r.rowIndex === null && r.scanPointId)
        let pointMap = new Map()
        if (needsPoints) {
          const points = await prisma.scanPoint.findMany({ where: { scanJobId: scanId } })
          pointMap = new Map(points.map(p => [p.id, p]))
        }

        mergedResults = scanResults.map(r => {
          let row = r.rowIndex, col = r.colIndex, lat = r.latitude, lng = r.longitude
          if (row === null && r.scanPointId) {
            const p = pointMap.get(r.scanPointId)
            if (p) {
              row = p.rowIndex; col = p.colIndex; lat = p.latitude; lng = p.longitude
            }
          }

          return {
            id: r.id,
            scanJobId: r.scanJobId,
            rowIndex: row,
            colIndex: col,
            latitude: lat,
            longitude: lng,
            found: r.found,
            rank: r.rank,
            competitors: r.competitorsJson ? JSON.parse(r.competitorsJson) : [],
            error: r.errorMessage || null
          }
        })
      }

      const analytics = calculateAnalytics(mergedResults)

      // All keywords for this project with their latest scans (no per-keyword queries)
      const projectScans = await buildProjectScans(scanJob.projectId, projectJobs)

      // Get all competitors across all points
      const allCompetitors = new Map()
      mergedResults.forEach(r => {
        r.competitors.forEach(c => {
          if (!allCompetitors.has(c.placeId)) {
            allCompetitors.set(c.placeId, { ...c, appearances: 0, totalRank: 0 })
          }
          const comp = allCompetitors.get(c.placeId)
          comp.appearances++
          comp.totalRank += c.rank
        })
      })
      const topCompetitors = Array.from(allCompetitors.values())
        .map(c => ({
          ...c,
          avgRank: c.totalRank / c.appearances
        }))
        .sort((a, b) => b.appearances - a.appearances)
        .slice(0, 10)

      const finalResponse = {
        scanJob,
        project,
        keyword,
        results: mergedResults,
        analytics,
        topCompetitors,
        projectScans
      }

      // Cache only once nothing in the project is still running: the response carries every
      // keyword's status, and a cached "processing" kept the page saying "Scanning live".
      const projectIdle = projectScans.every(s => !['queued', 'processing'].includes(s.status))
      if (redis && scanJob.status === 'completed' && projectIdle) {
        try {
          // Random TTL between 15-30 minutes (900-1800 seconds)
          const randomTTL = Math.floor(Math.random() * 900) + 900
          await redis.set(cacheKey, JSON.stringify(finalResponse), 'EX', randomTTL)
        } catch (e) {
          console.warn('Redis Cache Set Error:', e)
        }
      }

      return handleCORS(NextResponse.json(finalResponse))
    }

    // Rescan project keyword
    if (route === '/scans/rescan' && method === 'POST') {
      const body = await request.json()
      const { projectId, keywordId } = body

      if (!projectId || !keywordId) {
        return handleCORS(NextResponse.json({ error: 'Project ID and Keyword ID are required' }, { status: 400 }))
      }

      if (isPlanExpired(currentUser)) {
        return handleCORS(NextResponse.json({
          error: 'Plan expired or out of credits. Please upgrade to continue scanning.',
          code: 'PLAN_EXPIRED',
          credits: currentUser.credits
        }, { status: 403 }))
      }

      const project = await prisma.project.findFirst({ where: { id: projectId, userId: currentUser.id } })
      if (!project) {
        return handleCORS(NextResponse.json({ error: 'Project not found' }, { status: 404 }))
      }

      const gridSettings = normalizeGridSettings(typeof project.gridSettings === 'string' ? JSON.parse(project.gridSettings) : project.gridSettings);
      const rawRadius = gridSettings?.radius || 5;
      const unit = gridSettings?.unit || 'km';
      const searchRadiusMeters = unit === 'mi' ? Math.round(rawRadius * 1609.34) : Math.round(rawRadius * 1000);

      const scanJobId = uuidv4()
      await prisma.scanJob.create({
        data: {
          id: scanJobId,
          projectId,
          keywordId,
          status: 'queued',
          processedPoints: 0,
          gridSize: gridSettings.gridSize,
          totalPoints: gridSettings.density,
          searchRadiusMeters,
          createdAt: new Date()
        }
      })

      // Trigger background worker
      runScanJob(scanJobId, { skipCache: true }).catch(err => console.error('Rescan error:', err))

      return handleCORS(NextResponse.json({ success: true, scanJobId }))
    }

    // List scan history for project
    const scanHistoryMatch = route.match(/^\/projects\/([^/]+)\/scans$/)
    if (scanHistoryMatch && method === 'GET') {
      const projectId = scanHistoryMatch[1]
      if (!(await verifyProject(projectId, currentUser.id))) {
        return handleCORS(NextResponse.json({ error: 'Project not found' }, { status: 404 }))
      }

      const scans = await prisma.scanJob.findMany({
        where: { projectId },
        orderBy: { createdAt: 'desc' }
      })

      // Enrich with keyword info and basic analytics — two batched queries, and only the
      // fields analytics needs (previously loaded every result incl. raw Google JSON per scan)
      const scanIds = scans.map(s => s.id)
      const keywordIds = [...new Set(scans.map(s => s.keywordId))]
      const [keywordRows, resultRows] = await Promise.all([
        keywordIds.length
          ? prisma.keyword.findMany({ where: { id: { in: keywordIds } }, select: { id: true, keyword: true } })
          : [],
        scanIds.length
          ? prisma.scanResult.findMany({
              where: { scanJobId: { in: scanIds } },
              select: { scanJobId: true, found: true, rank: true }
            })
          : []
      ])
      const keywordById = new Map(keywordRows.map(k => [k.id, k.keyword]))
      const resultsByScan = new Map()
      for (const r of resultRows) {
        if (!resultsByScan.has(r.scanJobId)) resultsByScan.set(r.scanJobId, [])
        resultsByScan.get(r.scanJobId).push({ found: r.found, rank: r.rank })
      }

      const enrichedScans = scans.map(scan => ({
        ...scan,
        keyword: keywordById.get(scan.keywordId) || 'Unknown',
        analytics: calculateAnalytics(resultsByScan.get(scan.id) || [])
      }))

      return handleCORS(NextResponse.json({ scans: enrichedScans }))
    }

    // Get Project-wide aggregate results (equivalent to aggregate scan results)
    const projectResultsMatch = route.match(/^\/projects\/([^/]+)\/results$/)
    if (projectResultsMatch && method === 'GET') {
      const projectId = projectResultsMatch[1]
      if (!(await verifyProject(projectId, currentUser.id))) {
        return handleCORS(NextResponse.json({ error: 'Project not found' }, { status: 404 }))
      }

      const project = await prisma.project.findFirst({
        where: { OR: [{ id: projectId }, { clientSlug: projectId }] }
      })
      const effectiveProjectId = project ? project.id : projectId

      // All of this project's jobs in one query (newest first)
      const projectJobs = await prisma.scanJob.findMany({
        where: { projectId: effectiveProjectId },
        select: PROJECT_JOB_SELECT,
        orderBy: { createdAt: 'desc' }
      })

      if (projectJobs.length === 0) {
        return handleCORS(NextResponse.json({ error: 'No scan jobs found for this project' }, { status: 404 }))
      }

      const allProjectScanJobIds = projectJobs.map(j => j.id)

      const allResults = await prisma.scanResult.findMany({
        where: { scanJobId: { in: allProjectScanJobIds } },
        select: { id: true, rowIndex: true, colIndex: true, latitude: true, longitude: true, found: true, rank: true, scanJobId: true }
      })

      const bestResultMap = new Map()
      allResults.forEach(r => {
        if (r.rowIndex === null) return
        const coordKey = `${r.rowIndex},${r.colIndex}`
        const existing = bestResultMap.get(coordKey)
        if (!r.found && (!existing || !existing.found)) {
          if (!existing) bestResultMap.set(coordKey, r)
          return
        }
        if (!existing || !existing.found || (r.rank && (!existing.rank || r.rank < existing.rank))) {
          bestResultMap.set(coordKey, r)
        }
      })

      const bestIds = Array.from(bestResultMap.values()).map(r => r.id)
      const detailedResults = await prisma.scanResult.findMany({
        where: { id: { in: bestIds } },
        select: { id: true, competitorsJson: true, errorMessage: true }
      })
      const detailMap = new Map(detailedResults.map(d => [d.id, d]))

      const mergedResults = Array.from(bestResultMap.values()).sort((a, b) => {
        if (a.rowIndex !== b.rowIndex) return a.rowIndex - b.rowIndex
        return a.colIndex - b.colIndex
      }).map(r => {
        const detail = detailMap.get(r.id)
        return {
          ...r,
          competitors: detail?.competitorsJson ? JSON.parse(detail.competitorsJson) : [],
          error: detail?.errorMessage || null
        }
      })

      const analytics = calculateAnalytics(mergedResults)
      const projectScans = await buildProjectScans(effectiveProjectId, projectJobs)

      // Aggregating top competitors
      const allCompetitors = new Map()
      mergedResults.forEach(r => {
        r.competitors.forEach(c => {
          if (!allCompetitors.has(c.placeId)) allCompetitors.set(c.placeId, { ...c, appearances: 0, totalRank: 0 })
          const comp = allCompetitors.get(c.placeId)
          comp.appearances++; comp.totalRank += c.rank
        })
      })
      const topCompetitors = Array.from(allCompetitors.values()).map(c => ({ ...c, avgRank: c.totalRank / c.appearances })).sort((a, b) => b.appearances - a.appearances).slice(0, 10)

      return handleCORS(NextResponse.json({ project, results: mergedResults, analytics, topCompetitors, projectScans }))
    }

    // ==================== DASHBOARD ROUTES ====================

    if (route === '/dashboard/stats' && method === 'GET') {
      const cacheKey = `user:stats:${currentUser.id}`
      if (redis) {
        try {
          const cached = await redis.get(cacheKey)
          if (cached) {
            return handleCORS(NextResponse.json(JSON.parse(cached)))
          }
        } catch (e) {
          console.warn('Redis Stats Get Error:', e)
        }
      }

      // Fresh user (session/JWT may be stale after admin credit updates) + all projects, in parallel
      const [freshUser, userProjects] = await Promise.all([
        prisma.user.findUnique({
          where: { id: currentUser.id },
          select: { credits: true, plan: true, planEndsAt: true, trialEndsAt: true, planStartedAt: true, stripeCustomerId: true }
        }),
        prisma.project.findMany({
          where: { userId: currentUser.id },
          select: { id: true, businessName: true, address: true, placeId: true, createdAt: true },
          orderBy: { createdAt: 'desc' }
        })
      ])

      const userProjectIds = userProjects.map(p => p.id)

      const [totalScans, recentScanJobs, { keywordCounts, audits }] = await Promise.all([
        userProjectIds.length ? prisma.scanJob.count({ where: { projectId: { in: userProjectIds } } }) : 0,
        userProjectIds.length
          ? prisma.scanJob.findMany({
              where: { projectId: { in: userProjectIds } },
              select: {
                id: true,
                projectId: true,
                keywordId: true,
                status: true,
                processedPoints: true,
                totalPoints: true,
                createdAt: true,
                completedAt: true
              },
              orderBy: { createdAt: 'desc' },
              take: 10
            })
          : [],
        loadProjectSummaryData(userProjectIds)
      ])

      // Enrich recent scans with project + keyword info (2 batched queries instead of 20)
      const recentProjectIds = [...new Set(recentScanJobs.map(s => s.projectId))]
      const recentKeywordIds = [...new Set(recentScanJobs.map(s => s.keywordId))]
      const [recentProjects, recentKeywords] = await Promise.all([
        recentProjectIds.length ? prisma.project.findMany({ where: { id: { in: recentProjectIds } } }) : [],
        recentKeywordIds.length
          ? prisma.keyword.findMany({ where: { id: { in: recentKeywordIds } }, select: { id: true, keyword: true } })
          : []
      ])
      const projectById = new Map(recentProjects.map(p => [p.id, p]))
      const keywordById = new Map(recentKeywords.map(k => [k.id, k.keyword]))
      const recentScans = recentScanJobs.map(scan => ({
        ...scan,
        keyword: keywordById.get(scan.keywordId),
        project: projectById.get(scan.projectId) || null
      }))

      // Each business once: hide duplicate copies of the same place (kept in the DB)
      const visibleUserProjects = collapseDuplicateProjects(userProjects, p => keywordCounts.get(p.id) || 0)
      const totalProjects = visibleUserProjects.length
      const userBusinesses = visibleUserProjects.map(p => ({
        id: p.id,
        businessName: p.businessName,
        address: p.address,
        keywordCount: keywordCounts.get(p.id) || 0,
        ...auditMilestoneFields(p.createdAt, audits.get(p.id))
      }))

      const statsResponse = { 
        totalProjects, 
        totalScans, 
        recentScans,
        businesses: userBusinesses,
        user: {
          credits: freshUser?.credits ?? currentUser.credits,
          plan: freshUser?.plan ?? currentUser.plan,
          planEndsAt: freshUser?.planEndsAt ?? currentUser.planEndsAt,
          trialEndsAt: freshUser?.trialEndsAt ?? currentUser.trialEndsAt,
          planStartedAt: freshUser?.planStartedAt ?? currentUser.planStartedAt,
          stripeCustomerId: freshUser?.stripeCustomerId ?? currentUser.stripeCustomerId
        }
      }

      if (redis) {
        try {
          // Random TTL between 2-5 minutes (120-300 seconds)
          const randomTTL = Math.floor(Math.random() * 180) + 120
          await redis.set(cacheKey, JSON.stringify(statsResponse), 'EX', randomTTL)
        } catch (e) {
          console.warn('Redis Stats Set Error:', e)
        }
      }

      return handleCORS(NextResponse.json(statsResponse))
    }

    // Route not found
    return handleCORS(NextResponse.json(
      { error: `Route ${route} not found` },
      { status: 404 }
    ))

  } catch (error) {
    if (error.message === 'DAILY_QUOTA_REACHED') {
      return handleCORS(NextResponse.json(
        { error: 'Daily Google API safety limit reached. Searches and scans are temporarily paused to protect against billing.' },
        { status: 429 }
      ))
    }
    console.error('API Error:', error)
    return handleCORS(NextResponse.json(
      { error: error.message || 'Internal server error' },
      { status: 500 }
    ))
  }
}

// Export all HTTP methods
export const GET = handleRoute
export const POST = handleRoute
export const PUT = handleRoute
export const DELETE = handleRoute
export const PATCH = handleRoute
