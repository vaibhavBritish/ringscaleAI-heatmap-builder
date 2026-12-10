import { headers } from 'next/headers';

// Directory.country values that are shown to each visitor region.
// 'global' directories (Yelp, Brownbook, ...) are shown everywhere.
const REGION_COUNTRIES = {
  IN: ['India', 'global'],
  NA: ['USA', 'Canada', 'global'],
};

const ipCountryCache = new Map(); // ip -> { country, expires }
const CACHE_TTL_MS = 6 * 60 * 60 * 1000;

function isPrivateIp(ip) {
  return (
    !ip ||
    ip === '::1' ||
    ip.startsWith('127.') ||
    ip.startsWith('10.') ||
    ip.startsWith('192.168.') ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(ip) ||
    ip.startsWith('::ffff:127.') ||
    ip.startsWith('fc') ||
    ip.startsWith('fd')
  );
}

async function lookupIpCountry(ip) {
  const cached = ipCountryCache.get(ip);
  if (cached && cached.expires > Date.now()) return cached.country;

  try {
    const res = await fetch(`https://ipapi.co/${encodeURIComponent(ip)}/country/`, {
      signal: AbortSignal.timeout(2500),
      cache: 'no-store',
    });
    if (!res.ok) return null;
    const country = (await res.text()).trim().toUpperCase();
    if (!/^[A-Z]{2}$/.test(country)) return null;
    ipCountryCache.set(ip, { country, expires: Date.now() + CACHE_TTL_MS });
    return country;
  } catch {
    return null;
  }
}

/** Two-letter ISO country of the requesting IP, or null if unknown. */
export async function getRequestCountry() {
  const h = await headers();
  const fromHeader =
    h.get('cf-ipcountry') ||
    h.get('x-vercel-ip-country') ||
    h.get('x-country-code');
  if (fromHeader && /^[A-Za-z]{2}$/.test(fromHeader)) return fromHeader.toUpperCase();

  const ip =
    (h.get('x-forwarded-for') || '').split(',')[0].trim() ||
    h.get('x-real-ip') ||
    '';
  if (isPrivateIp(ip)) return null;
  return lookupIpCountry(ip);
}

/** 'IN' for visitors from India, 'NA' (USA + Canada) for everyone else. */
export async function getCitationRegion() {
  const country = await getRequestCountry();
  return country === 'IN' ? 'IN' : 'NA';
}

/** Prisma `where` for active directories visible in the visitor's region. */
export async function getRegionDirectoryWhere() {
  const region = await getCitationRegion();
  return {
    NOT: { isActive: false },
    country: { in: REGION_COUNTRIES[region] },
  };
}
