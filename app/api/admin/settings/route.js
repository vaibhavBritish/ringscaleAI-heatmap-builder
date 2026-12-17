import prisma from "@/lib/prisma"
import { NextResponse } from "next/server"
import { getServerSession } from "next-auth"
import { authOptions } from "@/lib/auth"
import { getSecret } from "@/lib/secrets"
import redis from "@/lib/redis"

async function checkAdmin() {
    const session = await getServerSession(authOptions)
    if (!session || !['superadmin', 'admin'].includes(session.user.role)) {
        return false
    }
    return true
}

const DEFAULT_SETTINGS = [
    {
        key: "branding",
        value: {
            appName: "Ringscale AI",
            supportEmail: "support@ringscale.ai",
            supportPhone: "(619) 625-6148",
            maintenanceMode: false
        }
    },
    {
        key: "plans",
        value: {
            Trial: { credits: 300, name: "Trial" },
            advance: { credits: 1200, name: "Advance" },
            pro: { credits: 2400, name: "Pro" },
            pro_plus: { credits: 5000, name: "Pro Plus" }
        }
    },
    {
        key: "api_status",
        value: {
            googleMaps: !!getSecret('GOOGLE_API_KEY'),
            stripe: !!getSecret('STRIPE_SECRET_KEY'),
            openai: !!getSecret('OPENAI_API_KEY'),
            mail: !!getSecret('EMAIL_SERVER_PASSWORD')
        }
    },
    {
        key: "google_quota",
        value: {
            dailyLimit: parseInt(process.env.DAILY_GOOGLE_API_LIMIT || '250')
        }
    }
]

export async function GET() {
    if (!await checkAdmin()) {
        // //console.log("--- SETTINGS DEBUG --- Unauthorized access attempt")
        return NextResponse.json({ error: "Unauthorized" }, { status: 403 })
    }

    try {
        // //console.log("--- SETTINGS DEBUG --- Fetching global settings...")
        
        // Use bracket access to bypass potential stale model mapping in stale objects
        const model = prisma['globalSetting']
        
        if (!model) {
            console.error("--- SETTINGS DEBUG --- GlobalSetting model is MISSING in Prisma Client")
            throw new Error("System configuration model not found. Please restart the server.")
        }

        const settings = await model.findMany()
        // //console.log("--- SETTINGS DEBUG --- Found settings count:", settings.length)
        
        // If no settings exist, seed defaults
        if (settings.length === 0) {
            // //console.log("--- SETTINGS DEBUG --- Seeding default settings...")
            await Promise.all(
                DEFAULT_SETTINGS.map(s => 
                    model.create({ data: s })
                )
            )
            // //console.log("--- SETTINGS DEBUG --- Seeding complete.")
            return NextResponse.json(DEFAULT_SETTINGS.reduce((acc, curr) => {
                acc[curr.key] = curr.value
                return acc
            }, {}))
        }

        let googleQuotaStatus = null
        try {
            const { getQuotaUsage } = await import("@/lib/google-places")
            googleQuotaStatus = await getQuotaUsage()
        } catch (quotaErr) {
            console.error("Failed to fetch google quota status:", quotaErr)
        }

        let ringscaleStatus = null
        try {
            const { getAccountInfo, isRingscaleConfigured, getScanProvider } = await import("@/lib/ringscale-api")
            // Only shown while scans run on Ringscale (SCAN_PROVIDER=ringscale)
            if (getScanProvider() !== 'ringscale') {
                ringscaleStatus = null
            } else if (isRingscaleConfigured()) {
                const account = await getAccountInfo()
                ringscaleStatus = { configured: true, credits: account?.credits || null }
            } else {
                ringscaleStatus = { configured: false, credits: null }
            }
        } catch (lfErr) {
            console.error("Failed to fetch Ringscale account:", lfErr.message)
            ringscaleStatus = { configured: true, credits: null, error: lfErr.message }
        }

        const settingsMap = settings.reduce((acc, curr) => {
            acc[curr.key] = curr.value
            return acc
        }, {})

        return NextResponse.json({
            ...settingsMap,
            google_quota_status: googleQuotaStatus,
            ringscale_status: ringscaleStatus
        })
    } catch (error) {
        console.error('Error fetching settings:', error)
        return NextResponse.json({ error: 'Failed to fetch settings' }, { status: 500 })
    }
}

export async function PATCH(request) {
    if (!await checkAdmin()) {
        return NextResponse.json({ error: "Unauthorized" }, { status: 403 })
    }

    try {
        const body = await request.json()
        const { key, value, action } = body

        // Reset quota action
        if (action === 'reset_google_quota' || key === 'reset_google_quota' || key === 'google_quota_reset') {
            const { resetDailyQuota } = await import("@/lib/google-places")
            await resetDailyQuota()
            if (redis) {
                try {
                    await redis.del('config:google:dailyLimit')
                } catch (e) {}
            }
            return NextResponse.json({ message: "Google API daily quota counter reset to 0 successfully." })
        }

        if (!key || value === undefined) {
            return NextResponse.json({ error: "Key and value are required" }, { status: 400 })
        }

        const model = prisma['globalSetting']
        if (!model) {
            throw new Error("System configuration model not found. Please restart the server.")
        }

        const setting = await model.upsert({
            where: { key },
            update: { value },
            create: { key, value }
        })

        // Clear cache for quota if that's what was updated
        if (key === 'google_quota' && redis) {
            try {
                await redis.del('config:google:dailyLimit')
            } catch (e) {
                console.error('Failed to clear quota cache:', e)
            }
        }

        return NextResponse.json({ message: "Setting updated successfully", setting })
    } catch (error) {
        console.error('Error updating setting:', error)
        return NextResponse.json({ error: 'Failed to update setting' }, { status: 500 })
    }
}
