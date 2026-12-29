import { logWarn } from './logger'

type CfLocation = {
  city?: unknown
  region?: unknown
  country?: unknown
}

function cleanLocationPart(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const cleaned = value.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim()
  return cleaned ? cleaned.slice(0, 80) : null
}

/**
 * Cloudflare's network-location metadata is only an approximate hint. It is
 * deliberately kept separate from the caller's explicitly stated location.
 */
export function requestLocationHint(request: Request): string | null {
  const cf = (request as Request & { cf?: CfLocation }).cf
  if (!cf) return null
  const city = cleanLocationPart(cf.city)
  const region = cleanLocationPart(cf.region)
  const country = cleanLocationPart(cf.country)
  const parts = [city, region, country].filter((part): part is string => Boolean(part))
  const unique = parts.filter((part, index) => parts.indexOf(part) === index)
  return unique.length ? unique.join(', ').slice(0, 200) : null
}

export async function captureSessionLocation(
  db: D1Database,
  sessionId: string,
  tenantId: string,
  locationHint: string,
): Promise<string> {
  const hint = locationHint.slice(0, 200)
  const now = Date.now()
  try {
    await db.prepare(
      `INSERT INTO citizen_session_context
         (session_id, tenant_id, location_hint, location_source, created_at, updated_at)
       VALUES (?, ?, ?, 'cloudflare', ?, ?)
       ON CONFLICT(session_id) DO UPDATE SET
         location_hint = excluded.location_hint,
         location_source = excluded.location_source,
         updated_at = excluded.updated_at`,
    ).bind(sessionId, tenantId, hint, now, now).run()
  } catch (e) {
    // Location is an enhancement; a storage failure must never block triage.
    logWarn('chat/session-location-capture-failed', { error: e })
  }
  return hint
}

export async function readSessionLocation(
  db: D1Database,
  sessionId: string,
  tenantId: string,
): Promise<string | null> {
  try {
    const row = await db.prepare(
      `SELECT location_hint FROM citizen_session_context
       WHERE session_id = ? AND tenant_id = ?`,
    ).bind(sessionId, tenantId).first<{ location_hint: string | null }>()
    return row?.location_hint ?? null
  } catch (e) {
    logWarn('chat/session-location-read-failed', { error: e })
    return null
  }
}

export function sessionLocationContext(locationHint: string | null): string {
  if (!locationHint) return ''
  return [
    '## Approximate network-location hint (unverified)',
    '',
    `Cloudflare reports the visitor's approximate network location as: ${locationHint}.`,
    'This is NOT confirmation of where the caller or animal is. Never state it as fact, and never use it alone for service-area, referral, drop-off, hours, or address decisions. The caller\'s own explicit location always wins.',
    'After giving immediate safety guidance, you may use the hint to make a necessary confirmation more specific (for example, "Are you in or near <hint>?"). Do not skip universal safety steps because this hint exists.',
  ].join('\n')
}
