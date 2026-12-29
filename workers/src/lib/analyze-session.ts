/**
 * quickAnalyzeSession — regex-based triage analyzer that runs after each
 * chat message append (and during backfill for imported sessions).
 *
 * Kept in lib/ so that lib/backfill.ts and routes/chat.ts can both import it
 * without introducing a lib→routes cross-layer dependency.
 */
import { parseOrgConfig } from './tenant-loader'
import { matchTriage, type TenantTriageRule } from './match-triage'
import type { SpeciesConfig } from './compile-instruction'
import { EMAIL_RE, PHONE_RE } from './pii-redact'

/** Species where hands-on capture advice is a danger to the caller, not
 *  help. When a generic triage rule's hint suggests containment for one of
 *  these, the operator-facing hint must say "field response", not "guide
 *  the caller through containment". (Prod case: "Can I bring a sick coyote
 *  to you" matched the bleeding/immobile rule and the dashboard told the
 *  front desk to guide the caller through capture.) */
const RABIES_VECTORS = new Set(['coyote', 'bat', 'skunk', 'raccoon', 'fox'])

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** If the caller's text names a species this tenant has marked 'skip', the
 *  only correct operator hint is the redirect — never containment. */
function skipSpeciesHint(
  userContent: string,
  speciesConfig: Record<string, SpeciesConfig>,
  redirectInfo?: string,
): string | null {
  for (const [key, cfg] of Object.entries(speciesConfig)) {
    if (!cfg || cfg.mode !== 'skip') continue
    const phrase = key.trim().toLowerCase().replace(/[\s/_&-]+/g, ' ').trim()
    if (!phrase) continue
    if (new RegExp(`\\b${escapeRegExp(phrase)}\\b`).test(userContent)) {
      const redirect = cfg.redirect?.trim() || redirectInfo?.trim() || 'contact your local wildlife agency or animal control'
      return `We do NOT handle ${key}. Redirect: ${redirect}`
    }
  }
  return null
}

type ContactExtraction = {
  contactInfo: string | null
  hasContactInfo: boolean
}

/** Extract only caller-supplied contact details, never bot examples/phone fallback text. */
export function extractUserContact(rawUserContent: string): ContactExtraction {
  const phones = [...rawUserContent.matchAll(PHONE_RE)]
    .map(match => match[0].trim())
    .filter((value, index, all) => all.indexOf(value) === index)
    .slice(0, 5)
  const emails = [...rawUserContent.matchAll(EMAIL_RE)]
    .map(match => match[0])
    .filter((value, index, all) => all.findIndex(other => other.toLowerCase() === value.toLowerCase()) === index)
    .slice(0, 5)
  const nameMatch = rawUserContent.match(/\bmy name is\s+([a-z][a-z'’-]*(?:\s+[a-z][a-z'’-]*)?)/i)
  const requestsCallback = /call me|contact me|please call|my (?:name|number|email|phone) is|reach me/i.test(rawUserContent)
  const hasContactInfo = phones.length > 0 || emails.length > 0 || Boolean(nameMatch) || requestsCallback

  return {
    hasContactInfo,
    contactInfo: hasContactInfo ? JSON.stringify({
      phone: phones.length ? phones.join(', ') : null,
      email: emails.length ? emails.join(', ') : null,
      name: nameMatch?.[1] || null,
    }) : null,
  }
}

export async function quickAnalyzeSession(db: D1Database, tenantId: string, sessionId: string, deviceType = 'unknown') {
  const { results: msgs } = await db.prepare(
    `SELECT role, content FROM messages WHERE session_id = ? AND tenant_id = ? AND message_type = 'chat' ORDER BY timestamp ASC`,
  ).bind(sessionId, tenantId).all()

  const rawUserContent = msgs
    .filter(m => m.role === 'user')
    .map(m => (m.content as string || ''))
    .join('\n')
  const userContent = rawUserContent.toLowerCase()
  const contact = extractUserContact(rawUserContent)
  const hasContactInfo = contact.hasContactInfo
  const contactInfo = contact.contactInfo

  // A failed assistant turn still needs follow-up when the caller supplied
  // contact details. Otherwise retain the old two-message minimum so a bare
  // user-only "hello" doesn't create a low-value analysis row.
  if (msgs.length < 2 && !hasContactInfo) return

  // Detect urgency — tenant rules override defaults, defaults fill in gaps
  const tenantRow = await db.prepare('SELECT org_config FROM tenants WHERE id = ?').bind(tenantId).first<{ org_config: string | null }>()
  const orgCfg = parseOrgConfig(tenantRow?.org_config)
  const tenantRules = orgCfg.triage_config as TenantTriageRule[] | undefined

  const triage = matchTriage(userContent, tenantRules)
  const urgency = triage.urgency

  // Detect animal type
  let animal: string | null = null
  const animalPatterns: Array<[RegExp, string]> = [
    [/raccoon|coon/i, 'raccoon'], [/bat\b/i, 'bat'], [/hawk|owl|eagle|raptor|falcon/i, 'raptor'],
    [/squirrel/i, 'squirrel'], [/opossum|possum/i, 'opossum'], [/deer|fawn/i, 'deer'],
    [/hummingbird/i, 'hummingbird'], [/snake|rattlesnake/i, 'snake'], [/coyote/i, 'coyote'],
    [/pelican/i, 'pelican'], [/goose|duck/i, 'waterfowl'], [/gull|seagull/i, 'gull'],
    [/skunk/i, 'skunk'], [/fox\b/i, 'fox'], [/turkey/i, 'turkey'], [/cormorant/i, 'cormorant'],
    [/bird|robin|sparrow|finch|jay|crow|dove|pigeon/i, 'songbird'],
    [/heron|egret/i, 'heron/egret'],
  ]
  for (const [pattern, name] of animalPatterns) {
    if (pattern.test(userContent)) { animal = name; break }
  }

  // Species-aware triage-hint corrections. The generic rules above are
  // species-blind; the detected animal + the tenant's species_config refine
  // the hint the front desk sees.
  let triageHint: string | null = triage.hint
  if (triageHint) {
    const speciesConfig = (orgCfg.species_config || {}) as Record<string, SpeciesConfig>
    const skipHint = skipSpeciesHint(userContent, speciesConfig, orgCfg.redirect_info)
    if (skipHint) {
      triageHint = skipHint
    } else if (
      animal && RABIES_VECTORS.has(animal) &&
      /containment|capture|catchable|catch|contain|handle/i.test(triageHint)
    ) {
      triageHint = 'Rabies-vector species — never advise capture or handling. Refer to animal control / field-response agency for capture and assessment.'
    }
  }

  // Simple outcome detection
  let outcome = 'unknown'
  const lastAssistant = msgs.filter(m => m.role === 'assistant').pop()
  const lastContent = (lastAssistant?.content as string || '').toLowerCase()
  if (/call us|bring.*to|come to|intake/i.test(lastContent)) outcome = 'bringing_in'
  else if (/leave.*alone|monitor|watch|mom.*return|reunif/i.test(lastContent)) outcome = 'resolved'
  else if (/outside.*service|not.*our.*area|redirect|peninsula|sacramento/i.test(lastContent)) outcome = 'redirected'

  // Check feedback
  const hasFeedback = await db.prepare(
    'SELECT rating FROM feedback WHERE session_id = ? AND tenant_id = ? LIMIT 1',
  ).bind(sessionId, tenantId).first()

  // Determine if this needs action.
  //
  // Per WildCare ops: front-desk only follows up on conversations where the
  // caller left contact info (name/phone/email or explicit callback request).
  // Urgency labels are still computed (and visible in the report) but they
  // don't gate "needs follow-up" — without contact info there's no one to
  // follow up with.
  //
  // A negative feedback rating still flags for follow-up so we can review
  // bad bot answers even when the caller didn't share contact info.
  const needsAction = (hasContactInfo || (hasFeedback && hasFeedback.rating === 0)) ? 1 : 0

  // Abandoned-urgent: the session looked urgent (or critical) but ended
  // mid-triage — the bot's final message asked a question the citizen
  // never answered, and no contact info was left for follow-up. This is
  // the one-message-drop-off pattern: the animal's outcome is unknown.
  // Note outcome alone is a weak signal here ("bring to us" in the bot's
  // question-bearing reply labels it bringing_in even when the caller
  // vanished), so the unanswered-question check drives the flag. Tracked
  // separately from needs_action (which stays gated on contact info per
  // WildCare ops policy) so the daily report can quantify drop-off and
  // drive prompt improvements (see the urgent-case "one complete message"
  // rule in agents/rescue-bot-instruction.md).
  const abandonedUrgent = (urgency === 'urgent' || urgency === 'critical')
    && !hasContactInfo
    && msgs[msgs.length - 1]?.role === 'assistant'
    && lastContent.includes('?') ? 1 : 0

  // Generate a brief situation summary
  const firstUserMsg = msgs.find(m => m.role === 'user')?.content as string || ''
  const situation = firstUserMsg.slice(0, 200)

  // Detect service area (simple: check if redirected)
  const inServiceArea = outcome === 'redirected' ? 0 : 1

  // Delete + insert (no unique constraint migration dependency)
  await db.prepare(
    'DELETE FROM session_analysis WHERE session_id = ? AND tenant_id = ?',
  ).bind(sessionId, tenantId).run()

  await db.prepare(`
    INSERT INTO session_analysis (session_id, tenant_id, urgency, outcome, animal, situation, in_service_area, needs_action, contact_info, device_type, triage_hint, abandoned_urgent, analyzed_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
  `).bind(sessionId, tenantId, urgency, outcome, animal, situation, inServiceArea, needsAction, contactInfo, deviceType, triageHint, abandonedUrgent).run()
}
