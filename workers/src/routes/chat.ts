import { Hono } from 'hono'
import type { Context } from 'hono'
import type { Env, Tenant, Variables } from '../lib/types'
import { detectSpecies } from '../lib/rag'
import { buildChatPrompt } from '../lib/chat-prompt'
import { clamp } from '../lib/utils'
import { quickAnalyzeSession } from '../lib/analyze-session'
import { logUsage } from '../lib/usage-log'
import { mintSessionToken, validateSessionToken } from '../lib/photo-auth'
import { photoUploadsEnabled } from '../lib/feature-flags'
import { validateUploadKind } from '../lib/file-type'
import {
  DEFAULT_MAIN_CHAT_MODEL,
  getMainChatModelName,
  getMainChatReasoningEffort,
  getPhotoRecognizerModelName,
  openChatStreamWithFallback,
  runGatewayChatText,
  runGatewayImageObject,
  type PrimedChatStream,
} from '../lib/ai'
import {
  buildPhotoMetadataSchema,
  buildPhotoMetadataContextSection,
  buildPhotoMetadataSystemSection,
  isCompleteMetadata,
  sanitizeVisionField,
  type PhotoMetadata,
} from '../lib/vision'
import { dbError, badRequest, notFound, unauthorized, forbidden } from '../lib/errors'
import { logWarn, logError } from '../lib/logger'
import { overlayTenant } from '../lib/draft'
import { resolveSession, tenantCookiePrefix } from '../lib/auth'
import { EVAL_USAGE_MARKER, readEvalOverrides, resolveReasoningEffort } from '../lib/eval-overrides'
import { captureSessionLocation, readSessionLocation, requestLocationHint, sessionLocationContext } from '../lib/session-context'

/**
 * Draft preview: the admin preview iframe sends X-Preview-Draft so the operator
 * can chat with their UNPUBLISHED config. This is the ONE place a draft touches
 * the chat path, and it's gated hard: we ONLY overlay when the request also
 * carries a valid admin session cookie for THIS tenant. A public embed has no
 * such cookie, so the header is ignored and it always serves live/published.
 * Returns the live tenant unchanged unless both conditions hold.
 */
async function maybeDraftOverlay(c: ChatContext, tenant: Tenant): Promise<Tenant> {
  if (c.req.header('X-Preview-Draft') !== '1') return tenant
  try {
    const verified = await resolveSession(c.req.raw, tenantCookiePrefix(tenant.slug), c.env)
    if (verified && verified.tenantId === tenant.id) return overlayTenant(tenant)
  } catch { /* fall through to live */ }
  return tenant
}

// ── Constants ─────────────────────────────────────────────────────────────────

const HISTORY_LIMIT = 20
// Hard cap on user turns per session. A persistent caller cannot drive a session
// beyond this, preventing runaway AI-Gateway quota consumption.
const MAX_SESSION_TURNS = 50

const MAX_MESSAGE_LEN = 8_000
const MAX_CONTENT_LEN = 32_000
const MAX_SESSION_ID_LEN = 128
const MAX_TEXT_FIELD_LEN = 1_000
const MAX_TAGS = 10
const MAX_TAG_LEN = 64

// Image triage v1 caps. Mirrors the operational defaults in the design doc
// appendix. Server enforces by validating Content-Length on the presign call.
const PHOTO_CAP_PER_SESSION_IMAGE = 3
const PHOTO_CAP_PER_SESSION_VIDEO = 1
const PHOTO_BYTES_CAP_IMAGE = 2 * 1024 * 1024     // 2MB after canvas re-encode
const PHOTO_BYTES_CAP_VIDEO = 4 * 1024 * 1024     // 4MB raw, ≤6s clip

// ── Validation helpers ────────────────────────────────────────────────────────

function validSessionId(id: string): boolean {
  return id.length > 0 && id.length <= MAX_SESSION_ID_LEN && /^[\w-]+$/.test(id)
}

function normalizeTags(raw: string | string[] | null | undefined): string | null {
  if (!raw) return null
  const arr = Array.isArray(raw) ? raw : raw.split(',')
  const tags = arr
    .map(t => t.trim().slice(0, MAX_TAG_LEN))
    .filter(Boolean)
    .slice(0, MAX_TAGS)
  return tags.length ? tags.join(', ') : null
}

function citizenPhotoKey(tenantId: string, sessionId: string, photoId: string, ext: 'jpg' | 'mp4'): string {
  // P1-18: keyed on tenant_id, NOT tenant.slug. Slug is a display alias and
  // can change; tenant_id is the immutable identity. Keying R2 objects on
  // slug means a future slug rename (or accidental slug reuse) silently
  // exposes the renamed tenant's old objects to whoever takes the slug
  // next. tenant_id has no such reuse window.
  return `citizen/${tenantId}/${sessionId}/${photoId}.${ext}`
}

// RAG helpers are now in ../lib/rag.ts

/**
 * Build a "Recent Photos" block for the system prompt so the model treats
 * earlier in-session photo analyses as established truth instead of asking
 * the citizen to re-describe what's already in the image. Without this,
 * subsequent text turns (e.g. "what city are you in?") drop back into
 * vision-blind mode and the bot asks "is it an adult or a fledgling?" —
 * which it could have answered from the photo itself. Returns '' when no
 * extracted-metadata photos exist for the session.
 */
async function buildRecentPhotoContext(
  db: D1Database, sessionId: string, tenantId: string,
): Promise<string> {
  type Row = {
    species_guess: string | null
    urgency_score: string | null
    distress_tags: string | null
    condition_tag: string | null
    age_class: string | null
    metadata_status: string | null
    uploaded_at: number
  }
  let rows: Row[] = []
  try {
    const { results } = await db.prepare(
      `SELECT species_guess, urgency_score, distress_tags, condition_tag, age_class, metadata_status, uploaded_at
       FROM photos
       WHERE session_id = ? AND tenant_id = ? AND deleted_at IS NULL AND metadata_status = 'extracted'
       ORDER BY uploaded_at ASC LIMIT 5`,
    ).bind(sessionId, tenantId).all() as { results: Row[] }
    rows = results
  } catch (e) {
    logWarn('chat/photo-context-load-failed', { error: e })
    return ''
  }
  if (!rows.length) return ''

  // Vision-model-supplied strings get sanitized before interpolating into the
  // chat prompt — see lib/vision.ts:sanitizeVisionField for the rationale
  // (ralph-1 H1 / ralph-2 C2). The fresh-turn path (vision.ts:buildPhoto
  // MetadataContextSection) uses the same helper so the replay and fresh
  // paths can't diverge.
  const lines = rows.map((r, i) => {
    const tags = (() => {
      try { return r.distress_tags ? (JSON.parse(r.distress_tags) as string[]).join(', ') : '' }
      catch { return r.distress_tags ?? '' }
    })()
    const parts = [`Photo ${i + 1}:`]
    const species = sanitizeVisionField(r.species_guess)
    if (species) parts.push(`  - Species: ${species}`)
    const ageClass = sanitizeVisionField(r.age_class, 20)
    if (ageClass && ageClass !== 'unknown') parts.push(`  - Age class: ${ageClass}`)
    if (r.urgency_score) parts.push(`  - Urgency: ${r.urgency_score}`)
    const tagsClean = sanitizeVisionField(tags, 200)
    if (tagsClean) parts.push(`  - Distress signs visible: ${tagsClean}`)
    const condTag = sanitizeVisionField(r.condition_tag, 60)
    if (condTag) parts.push(`  - Condition match: ${condTag}`)
    return parts.join('\n')
  })
  return [
    '## Recent Photos (already analyzed in this session)',
    '',
    'The citizen uploaded these earlier in the conversation. Treat the metadata',
    'below as established truth — do NOT ask them to re-describe what species',
    'it is, what distress signs are visible, or whether it looks injured. You',
    'already saw the photo. Only ask follow-up questions about details NOT',
    'captured here (e.g. age class, exact location, time first noticed).',
    '',
    ...lines,
  ].join('\n')
}

type ChatContext = Context<{ Bindings: Env; Variables: Variables }>

type ChatHistory = Array<{ role: 'user' | 'assistant'; content: string }>

type RunMainChatOptions = {
  sessionId: string
  tenantId: string
  visibleUserMessage: string
  modelUserMessage?: string
  ragQuery?: string
  privateContext?: string
  userMessageId?: string
  linkPhotoId?: string
  /** Request start, including photo recognition and other pre-chat work. */
  startedAt?: number
}

function pacificNowString(): string {
  return new Date().toLocaleString('en-US', {
    timeZone: 'America/Los_Angeles',
    dateStyle: 'full',
    timeStyle: 'short',
  })
}

async function loadChatHistory(
  db: D1Database,
  sessionId: string,
  tenantId: string,
): Promise<ChatHistory> {
  try {
    const { results } = await db.prepare(
      `SELECT role, content FROM (
         SELECT role, content, timestamp FROM messages
         WHERE session_id = ? AND tenant_id = ? AND message_type = 'chat' AND role IN ('user','assistant')
         ORDER BY timestamp DESC LIMIT ?
       ) ORDER BY timestamp ASC`,
    ).bind(sessionId, tenantId, HISTORY_LIMIT).all() as { results: Array<{ role: string; content: string }> }
    return results.map(r => ({ role: r.role as 'user' | 'assistant', content: r.content }))
  } catch (e) {
    logError('chat/load-history-failed', { error: e })
    return []
  }
}

async function buildMainSystemPrompt(opts: {
  env: Env
  tenant: Tenant
  tenantId: string
  sessionId: string
  ragQuery: string
  turnNumber: number
  privateContext?: string
}): Promise<string> {
  const { env, tenant, tenantId, sessionId, ragQuery, turnNumber, privateContext } = opts
  const photoContext = await buildRecentPhotoContext(env.DB, sessionId, tenantId)
  const privateSections = [photoContext, privateContext].filter(Boolean).join('\n\n')
  const { systemPrompt } = await buildChatPrompt(env, tenant, ragQuery, {
    turnNumber,
    privateContext: privateSections || undefined,
  })
  return systemPrompt
}

function deviceTypeFromUserAgent(ua: string): string {
  if (!/Mobile|Android|iPhone|iPad/i.test(ua)) return 'desktop'
  return /iPad|Tablet/i.test(ua) ? 'tablet' : 'mobile'
}

/** Mark the persisted user turn when no assistant row should be fabricated. */
async function recordTurnFailure(
  db: D1Database,
  sessionId: string,
  tenantId: string,
  userMessageId: string,
  errorType: string,
  totalTime: number,
): Promise<void> {
  try {
    await db.prepare(
      `UPDATE messages SET error_type = ?, total_time = ?
       WHERE session_id = ? AND tenant_id = ? AND message_id = ? AND role = 'user'`,
    ).bind(errorType.slice(0, 64), Math.max(0, Math.round(totalTime)), sessionId, tenantId, userMessageId).run()
  } catch (e) {
    logError('chat/record-turn-failure-failed', { error: e })
  }
}

async function analyzeAfterTurn(
  db: D1Database,
  tenantId: string,
  sessionId: string,
  ua: string,
): Promise<void> {
  try {
    await quickAnalyzeSession(db, tenantId, sessionId, deviceTypeFromUserAgent(ua))
  } catch (e) {
    logError('chat/analyze-session-failed', { error: e })
  }
}

async function runMainChat(
  c: ChatContext,
  opts: RunMainChatOptions,
): Promise<Response> {
  const startedAt = opts.startedAt ?? Date.now()
  const clientIp = c.req.header('CF-Connecting-IP') ?? null
  const tenant = c.get('tenant')!
  const requestLocation = requestLocationHint(c.req.raw)
  const locationHint = requestLocation
    ? await captureSessionLocation(c.env.DB, opts.sessionId, opts.tenantId, requestLocation)
    : await readSessionLocation(c.env.DB, opts.sessionId, opts.tenantId)
  const history = await loadChatHistory(c.env.DB, opts.sessionId, opts.tenantId)
  const userTurnsSoFar = history.filter((h) => h.role === 'user').length
  const turnNumber = userTurnsSoFar + 1
  const systemPrompt = await buildMainSystemPrompt({
    env: c.env,
    tenant,
    tenantId: opts.tenantId,
    sessionId: opts.sessionId,
    ragQuery: opts.ragQuery ?? opts.visibleUserMessage,
    turnNumber,
    privateContext: [sessionLocationContext(locationHint), opts.privateContext].filter(Boolean).join('\n\n') || undefined,
  })

  const userMsgId = opts.userMessageId ?? `msg-${crypto.randomUUID()}`
  try {
    await c.env.DB.prepare(
      `INSERT INTO messages (session_id, message_id, role, content, timestamp, message_type, client_ip, tenant_id)
       VALUES (?, ?, 'user', ?, ?, 'chat', ?, ?) ON CONFLICT (message_id) DO NOTHING`,
    ).bind(opts.sessionId, userMsgId, opts.visibleUserMessage, Date.now(), clientIp, opts.tenantId).run()
    if (opts.linkPhotoId) {
      await c.env.DB.prepare(`UPDATE photos SET message_id = ? WHERE id = ?`)
        .bind(userMsgId, opts.linkPhotoId).run()
    }
  } catch (e) {
    logError('chat/persist-user-message-failed', { error: e })
    return new Response('Failed to record message', { status: 500 })
  }

  const messageWithTime = `[Current time: ${pacificNowString()}]\n\n${opts.modelUserMessage ?? opts.visibleUserMessage}`
  const evalOverrides = readEvalOverrides(c.env, c.req.raw.headers)
  const modelName = evalOverrides?.model ?? getMainChatModelName(c.env)
  const reasoningEffort = resolveReasoningEffort(evalOverrides, getMainChatReasoningEffort(c.env))
  // Never silently fail over during local model benchmarks (X-Eval-Model) so a
  // failing candidate model isn't graded on the fallback model's answers.
  const fallbackModel = evalOverrides?.model ? undefined : DEFAULT_MAIN_CHAT_MODEL

  // Open + prime the SSE stream against the gateway before committing HTTP 200
  // headers. If the primary model fails at HTTP time, emits an inline SSE error,
  // or closes empty, openChatStreamWithFallback transparently fails over to
  // DEFAULT_MAIN_CHAT_MODEL. If all attempts fail, we return a clean 502 so the
  // widget shows its error + direct-phone fallback message.
  let capturedUsage: unknown = null
  let activeModel = ''
  let streamError: string | null = null
  const terminalErrors = new Map<string, string>()
  let primed: PrimedChatStream
  let timeToFirstToken: number
  try {
    primed = await openChatStreamWithFallback({
      env: c.env,
      model: modelName,
      fallbackModel,
      system: systemPrompt,
      messages: [...history, { role: 'user', content: messageWithTime }],
      reasoningEffort,
      onUsage: (u: unknown) => { capturedUsage = u },
      onResetUsage: () => { capturedUsage = null },
      onStreamError: ({ model, errorType }) => {
        terminalErrors.set(model, errorType)
        if (activeModel === model) streamError = errorType
      },
    })
    timeToFirstToken = Math.max(0, Date.now() - startedAt)
  } catch (e) {
    logError('chat/ai-gateway-stream-open-failed', { model: modelName, fallbackModel, error: e })
    const totalTime = Math.max(0, Date.now() - startedAt)
    await recordTurnFailure(c.env.DB, opts.sessionId, opts.tenantId, userMsgId, 'ai_stream_open_failed', totalTime)
    await analyzeAfterTurn(c.env.DB, opts.tenantId, opts.sessionId, c.req.header('User-Agent') || '')
    return new Response('Assistant temporarily unavailable', { status: 502 })
  }

  activeModel = primed.model
  streamError = terminalErrors.get(activeModel) ?? null
  const activeReasoningEffort = primed.reasoningEffort
  const encoder = new TextEncoder()
  const sessionId = opts.sessionId
  const tenantId = opts.tenantId
  const ua = c.req.header('User-Agent') || ''

  // Decouple upstream draining + D1 persistence from client disconnects:
  // register the pump with waitUntil BEFORE returning the Response. If the
  // visitor closes the tab mid-stream, outStream.cancel() stops enqueuing to
  // the HTTP body while the pump finishes reading, saves the assistant reply,
  // runs triage analysis, and logs token usage.
  const streamState: {
    controller: ReadableStreamDefaultController<Uint8Array> | null
    clientClosed: boolean
  } = { controller: null, clientClosed: false }
  const outStream = new ReadableStream<Uint8Array>({
    start(controller) {
      streamState.controller = controller
    },
    cancel() {
      streamState.clientClosed = true
      streamState.controller = null
    },
  })

  const safeEnqueue = (chunk: Uint8Array) => {
    if (streamState.clientClosed || !streamState.controller) return
    try {
      streamState.controller.enqueue(chunk)
    } catch {
      streamState.clientClosed = true
      streamState.controller = null
    }
  }

  const pump = (async () => {
    let fullText = primed.firstChunk
    const reader = primed.reader
    try {
      safeEnqueue(encoder.encode(primed.firstChunk))
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        fullText += value
        safeEnqueue(encoder.encode(value))
      }
    } catch (e) {
      streamError = streamError ?? 'ai_stream_read_failed'
      logError('chat/ai-gateway-stream-read-failed', { model: activeModel, error: e })
    } finally {
      try { reader.releaseLock() } catch { /* already released */ }
      if (evalOverrides?.reportUsage) {
        safeEnqueue(encoder.encode(EVAL_USAGE_MARKER + JSON.stringify({
          model: activeModel,
          reasoning_effort: activeReasoningEffort ?? 'default',
          usage: capturedUsage,
        })))
      }
      if (!streamState.clientClosed && streamState.controller) {
        try { streamState.controller.close() } catch { /* already closed */ }
      }
    }

    const totalTime = Math.max(0, Date.now() - startedAt)
    if (!fullText && !streamError) streamError = 'ai_empty_response'

    if (fullText) {
      const msgId = `msg-${crypto.randomUUID()}`
      try {
        await c.env.DB.prepare(
          `INSERT INTO messages (
             session_id, message_id, role, content, timestamp, message_type,
             time_to_first_token, total_time, error_type, client_ip, tenant_id
           ) VALUES (?, ?, 'assistant', ?, ?, 'chat', ?, ?, ?, ?, ?)
           ON CONFLICT (message_id) DO NOTHING`,
        ).bind(
          sessionId,
          msgId,
          fullText.slice(0, MAX_CONTENT_LEN),
          Date.now(),
          timeToFirstToken,
          totalTime,
          streamError,
          clientIp,
          tenantId,
        ).run()
      } catch (e) {
        logError('chat/persist-assistant-message-failed', { error: e })
      }
      if (capturedUsage) {
        await logUsage(c.env, tenantId, activeModel, capturedUsage).catch(e =>
          logError('chat/log-usage-failed', { error: e }))
      }
    } else {
      await recordTurnFailure(c.env.DB, sessionId, tenantId, userMsgId, streamError ?? 'ai_empty_response', totalTime)
    }
    await analyzeAfterTurn(c.env.DB, tenantId, sessionId, ua)
  })()

  c.executionCtx.waitUntil(pump)

  return new Response(outStream, {
    headers: { 'Content-Type': 'text/plain; charset=utf-8' },
  })
}

// ── Hono sub-app ──────────────────────────────────────────────────────────────

const chat = new Hono<{ Bindings: Env; Variables: Variables }>()

// ── Sessions ──────────────────────────────────────────────────────────────────

chat.post('/api/sessions', async (c) => {
  const id = crypto.randomUUID()
  const tenant = c.get('tenant')
  const locationHint = requestLocationHint(c.req.raw)
  if (tenant && locationHint) {
    try {
      await captureSessionLocation(c.env.DB, id, tenant.id, locationHint)
    } catch (e) {
      logWarn('sessions/location-capture-failed', { error: e })
    }
  }

  // When photo uploads are enabled for this tenant, mint a session token. The
  // client passes it as Authorization: Bearer <token> on photo endpoints. If
  // the flag is off OR no tenant context, skip the mint (silent — keeps the
  // POST /api/sessions response shape backward-compatible for legacy callers
  // who don't know to read session_token).
  let session_token: string | undefined
  if (tenant && photoUploadsEnabled(tenant)) {
    try {
      session_token = await mintSessionToken(c.env, id, tenant.id)
    } catch (e) {
      logWarn('sessions/session-token-mint-failed', { error: e })
    }
  }

  return c.json({ id, session_token })
})

// Re-mint photo auth for an EXISTING session after a widget reload. Creating a
// fresh session and borrowing its token cannot work: validation is keyed on
// both session_id and tenant_id.
chat.post('/api/sessions/:id/photo-token', async (c) => {
  const sessionId = c.req.param('id')
  if (!validSessionId(sessionId)) return badRequest(c, 'Invalid session ID')
  const tenant = c.get('tenant')
  if (!tenant) return badRequest(c, 'Tenant required')
  if (!photoUploadsEnabled(tenant)) return forbidden(c, 'Photo uploads not enabled for this tenant')
  try {
    const sessionToken = await mintSessionToken(c.env, sessionId, tenant.id)
    return c.json({ session_token: sessionToken })
  } catch (e) {
    logError('sessions/photo-token-mint-failed', { error: e })
    return c.json({ error: 'Failed to mint photo token' }, 500)
  }
})

chat.get('/api/sessions/:id', async (c) => {
  const sessionId = c.req.param('id')
  if (!validSessionId(sessionId)) return badRequest(c, 'Invalid session ID')

  const tenant = c.get('tenant')
  const tenantId = tenant!.id

  try {
    const [{ results: messages }, photoCountRow] = await Promise.all([
      c.env.DB.prepare(
        `SELECT message_id, role, content, timestamp, created_at
         FROM messages WHERE session_id = ? AND tenant_id = ? AND message_type = 'chat' ORDER BY timestamp ASC`,
      ).bind(sessionId, tenantId).all(),
      // photo_count is the count the client uses to rehydrate its cap counter
      // on widget reopen mid-session. Reservations + completed uploads count;
      // deleted ones don't.
      c.env.DB.prepare(
        `SELECT
           COALESCE(SUM(CASE WHEN kind = 'image' THEN 1 ELSE 0 END), 0) AS images,
           COALESCE(SUM(CASE WHEN kind = 'video' THEN 1 ELSE 0 END), 0) AS videos
         FROM photos
         WHERE session_id = ? AND tenant_id = ? AND deleted_at IS NULL`,
      ).bind(sessionId, tenantId).first<{ images: number; videos: number }>(),
    ])

    return c.json({
      id: sessionId,
      messages,
      photo_count: {
        images: Number(photoCountRow?.images ?? 0),
        videos: Number(photoCountRow?.videos ?? 0),
        cap_images: PHOTO_CAP_PER_SESSION_IMAGE,
        cap_videos: PHOTO_CAP_PER_SESSION_VIDEO,
      },
    })
  } catch (e) {
    return dbError(c, 'sessions/get', 'DB error', e)
  }
})

// ── Photo upload (image triage v1) ────────────────────────────────────────────

/**
 * Worker-proxied citizen photo upload.
 *
 * Per /plan-eng-review 1A pivot: R2 S3-compatible API tokens for presigning
 * are not publicly available via the Cloudflare API (dashboard-only). For a
 * per-tenant feature behind a flag, Worker-proxied uploads are the pragmatic
 * choice — bytes flow through the Worker for the photo case (≤2MB) but the
 * security model collapses to a single Bearer auth check.
 *
 * Auth: existing /api/sessions/* Origin allowlist (handled by index.ts
 *       middleware) PLUS Authorization: Bearer <session_token>.
 *
 * Body: multipart/form-data with a single 'photo' field. kind defaults to
 *       'image'; pass kind=video in form for video uploads.
 *
 * Validation: feature flag, per-session cap, content-length cap, kind allowlist.
 *
 * Side effects: writes the photo row with uploaded_at = now (no separate
 * reservation phase needed since the Worker controls the byte flow), writes
 * the bytes to R2 via the binding.
 */
chat.post('/api/sessions/:id/photo', async (c) => {
  const sessionId = c.req.param('id')
  if (!validSessionId(sessionId)) return badRequest(c, 'Invalid session ID')

  const tenant = c.get('tenant')
  if (!tenant) return badRequest(c, 'Tenant required')
  const tenantId = tenant.id

  if (!photoUploadsEnabled(tenant)) {
    return forbidden(c, 'Photo uploads not enabled for this tenant')
  }
  if (!(await validateSessionToken(c.env, c.req.raw, sessionId, tenantId))) {
    return unauthorized(c, 'Invalid session token')
  }

  let formData: FormData
  try {
    formData = await c.req.formData()
  } catch {
    return badRequest(c, 'Expected multipart/form-data with photo field')
  }

  const fileEntry = formData.get('photo')
  const kindRaw = formData.get('kind')
  // FormDataEntryValue is `File | string`. We need a Blob-like with .size,
  // .type, and .stream(). string entries fail the typeof check.
  if (!fileEntry || typeof fileEntry === 'string') {
    return badRequest(c, 'photo field must be a file')
  }
  const file = fileEntry as Blob & { type?: string; name?: string }
  const kind: 'image' | 'video' = kindRaw === 'video' ? 'video' : 'image'

  // Size check first — cheap, and refusing oversized uploads here avoids
  // burning bandwidth on the magic-byte read for bad inputs.
  const cap = kind === 'video' ? PHOTO_BYTES_CAP_VIDEO : PHOTO_BYTES_CAP_IMAGE
  if (file.size > cap) {
    return c.json({ error: `${kind} exceeds ${cap}-byte cap`, cap }, 413)
  }

  // Magic-byte content sniffing (audit P1-22). The client-supplied
  // file.type was previously trusted, which let an attacker upload a zip
  // (or anything) with type=image/jpeg — the worker stored it to R2 with
  // a wrong Content-Type, then operator browsers later sniffed real bytes
  // and either errored or hit content-type confusion. validateUploadKind
  // reads the first 12 bytes, matches against canonical signatures
  // (JPEG/PNG/GIF/WebP/HEIC for image, MP4/WebM for video), and refuses
  // any input whose detected kind doesn't match the caller's `kind` arg.
  // The TRUSTED MIME from sniff result is what we hand to R2 — the
  // client's file.type is discarded for storage purposes.
  const sniff = await validateUploadKind(file, kind)
  if (!sniff.ok) {
    return badRequest(c, `photo content rejected: ${sniff.reason}`)
  }
  const contentType = sniff.type!.mime

  // Cap-check including any in-flight uploads (rare with Worker-proxied path
  // but cheap to keep the same TOCTOU-resistant query as the original design).
  const countRow = await c.env.DB.prepare(
    `SELECT COALESCE(SUM(CASE WHEN kind = ? THEN 1 ELSE 0 END), 0) AS n
     FROM photos
     WHERE session_id = ? AND tenant_id = ? AND deleted_at IS NULL`,
  ).bind(kind, sessionId, tenantId).first<{ n: number }>()
  const used = Number(countRow?.n ?? 0)
  const sessionCap = kind === 'video' ? PHOTO_CAP_PER_SESSION_VIDEO : PHOTO_CAP_PER_SESSION_IMAGE
  if (used >= sessionCap) {
    return c.json({ error: `Per-session ${kind} cap reached`, cap: sessionCap, used }, 429)
  }

  const photoId = crypto.randomUUID()
  const ext = kind === 'video' ? 'mp4' : 'jpg'
  const key = citizenPhotoKey(tenant.id, sessionId, photoId, ext)
  const now = Date.now()

  // Stream bytes to R2. Worker isolate budget = 128MB; image cap is 2MB,
  // video cap is 4MB — comfortable headroom even at peak concurrency.
  try {
    await c.env.MEDIA_BUCKET.put(key, file.stream(), {
      httpMetadata: { contentType },
    })
  } catch (e) {
    logError('photo-upload/r2-put-failed', { error: e })
    return c.json({ error: 'Failed to store photo' }, 500)
  }

  try {
    await c.env.DB.prepare(
      `INSERT INTO photos (
         id, session_id, tenant_id, r2_key, kind, reserved_at, uploaded_at, metadata_status
       ) VALUES (?, ?, ?, ?, ?, ?, ?, 'processing')`,
    ).bind(photoId, sessionId, tenantId, key, kind, now, now).run()
  } catch (e) {
    logError('photo-upload/db-insert-failed', { error: e })
    // Roll back R2 — orphaned bytes aren't a security issue but waste storage.
    c.executionCtx.waitUntil(c.env.MEDIA_BUCKET.delete(key).catch(() => {}))
    return c.json({ error: 'Failed to record photo' }, 500)
  }

  return c.json({ photo_id: photoId, kind, content_type: contentType })
})

/**
 * Citizen-requested photo deletion. Auth: session_token Bearer + Origin allowlist.
 * Idempotent (returns 204 even if already deleted).
 */
chat.delete('/api/sessions/:id/photo/:photoId', async (c) => {
  const sessionId = c.req.param('id')
  const photoId = c.req.param('photoId')
  if (!validSessionId(sessionId)) return badRequest(c, 'Invalid session ID')
  if (!validSessionId(photoId)) return badRequest(c, 'Invalid photo ID')

  const tenant = c.get('tenant')
  if (!tenant) return badRequest(c, 'Tenant required')
  const tenantId = tenant.id

  if (!(await validateSessionToken(c.env, c.req.raw, sessionId, tenantId))) {
    return unauthorized(c, 'Invalid session token')
  }

  const row = await c.env.DB.prepare(
    `SELECT r2_key, thumbnail_key, deleted_at FROM photos
     WHERE id = ? AND session_id = ? AND tenant_id = ?`,
  )
    .bind(photoId, sessionId, tenantId)
    .first<{ r2_key: string; thumbnail_key: string | null; deleted_at: number | null }>()

  if (!row) return notFound(c, 'photo')
  if (row.deleted_at !== null) return new Response(null, { status: 204 })

  try {
    await Promise.all([
      c.env.MEDIA_BUCKET.delete(row.r2_key),
      row.thumbnail_key ? c.env.MEDIA_BUCKET.delete(row.thumbnail_key) : Promise.resolve(),
    ])
  } catch (e) {
    logError('photo-delete/r2-delete-failed', { error: e })
    return c.json({ error: 'Failed to delete photo' }, 500)
  }

  const now = Date.now()
  await c.env.DB.batch([
    c.env.DB.prepare(`UPDATE photos SET deleted_at = ? WHERE id = ?`).bind(now, photoId),
    c.env.DB.prepare(
      `INSERT INTO photo_deletions (id, photo_id, tenant_id, deleted_by, reason, ts)
       VALUES (?, ?, ?, 'citizen', 'citizen-request', ?)`,
    ).bind(crypto.randomUUID(), photoId, tenantId, now),
  ])

  return new Response(null, { status: 204 })
})

// ── Chat ──────────────────────────────────────────────────────────────────────

chat.post('/api/sessions/:id', async (c) => {
  const requestStartedAt = Date.now()
  const sessionId = c.req.param('id')
  if (!validSessionId(sessionId)) return badRequest(c, 'Invalid session ID')

  const tenant = c.get('tenant')
  const tenantId = tenant!.id

  // M-9: Per-session message cap — checked before any expensive work (RAG/LLM).
  // Counts user-role chat messages so each round-trip (user turn) is counted once.
  // message_type = 'chat' keeps this consistent with loadChatHistory and
  // quickAnalyzeSession, which both filter on the same predicate.
  const turnRow = await c.env.DB.prepare(
    "SELECT COUNT(*) as count FROM messages WHERE session_id = ? AND tenant_id = ? AND role = 'user' AND message_type = 'chat'"
  ).bind(sessionId, tenantId).first<{ count: number }>()
  if ((turnRow?.count ?? 0) >= MAX_SESSION_TURNS) {
    return c.json({
      error: 'Session limit reached',
      message: 'This session has reached its message limit. Please start a new conversation.',
    }, 429)
  }

  // Admin draft preview: serve this turn from the operator's draft when (and
  // only when) the request is a verified admin preview. Same tenant id, so
  // persistence/RAG are unaffected — only the compiled prompt changes.
  const effectiveTenant = await maybeDraftOverlay(c, tenant!)
  c.set('tenant', effectiveTenant)

  let body: { message?: string; photo_id?: string }
  try {
    body = await c.req.json()
  } catch {
    return badRequest(c, 'Invalid JSON body')
  }

  const userMessage = typeof body?.message === 'string' ? body.message.trim() : ''
  const photoId = typeof body?.photo_id === 'string' ? body.photo_id.trim() : ''

  // Photo branch: when a photo_id is attached, route to the vision flow.
  // Vision flow has its own auth (session_token Bearer) + flag gate + R2 read
  // path + tool-call metadata persistence. Otherwise it shares everything
  // (history, RAG, system prompt, persistence) with the text-only path.
  if (photoId) {
    return handlePhotoMessage(c, sessionId, tenantId, photoId, userMessage, requestStartedAt)
  }

  if (!userMessage) return badRequest(c, 'message required')
  if (userMessage.length > MAX_MESSAGE_LEN) {
    return badRequest(c, `Message too long (max ${MAX_MESSAGE_LEN} characters)`)
  }

  return runMainChat(c, {
    sessionId,
    tenantId,
    visibleUserMessage: userMessage,
    ragQuery: userMessage,
    startedAt: requestStartedAt,
  })
})

// ── Photo branch (image triage v1, Day 3) ─────────────────────────────────────

type PhotoRecognitionResult = {
  metadata: PhotoMetadata | null
  usage: unknown | null
  model: string
}

async function recognizePhoto(opts: {
  env: Env
  bytes: Uint8Array
  mediaType: string
  userMessage: string
}): Promise<PhotoRecognitionResult> {
  const model = getPhotoRecognizerModelName(opts.env)
  const system = buildPhotoMetadataSystemSection({
    hasImage: true,
    hasVideo: false,
  })
  const messageText = opts.userMessage
    ? `Citizen caption: ${opts.userMessage}\n\nExtract metadata from the uploaded media.`
    : 'Extract metadata from the uploaded media.'
  const result = await runGatewayImageObject({
    env: opts.env,
    model,
    system,
    text: messageText,
    bytes: opts.bytes,
    mediaType: opts.mediaType,
    schema: buildPhotoMetadataSchema(),
    schemaName: 'photo_metadata',
    schemaDescription: 'Structured triage metadata extracted from the uploaded wildlife photo.',
  })

  return {
    metadata: isCompleteMetadata(result.object) ? result.object as PhotoMetadata : null,
    usage: result.usage,
    model,
  }
}

function buildPhotoRagQuery(userMessage: string, metadata: PhotoMetadata | null): string {
  const parts = [userMessage.trim()]
  if (metadata) {
    if (metadata.species && metadata.species !== 'unknown') parts.push(metadata.species)
    if (metadata.age_class && metadata.age_class !== 'unknown') parts.push(metadata.age_class)
    if (metadata.distress_tags.length) parts.push(metadata.distress_tags.join(' '))
    if (metadata.urgency) parts.push(metadata.urgency)
  }
  return parts.filter(Boolean).join(' ')
}

function buildPhotoPrivateContext(photoId: string, metadata: PhotoMetadata | null): string {
  if (metadata) return buildPhotoMetadataContextSection(metadata)
  return `

## Known Photo Facts — unavailable

The user uploaded photo ${photoId}, but the stateless vision recognizer failed to return complete metadata.

Hard rule: you have NOT seen usable visual facts from this photo. Do not write "based on the photo/image", do not identify a species, do not infer age class, and do not mention injuries, blood, posture, or condition from the image. Ask the citizen to briefly describe the animal and visible condition in words, while still giving safe general containment guidance if the situation sounds urgent.`
}

function buildPhotoModelUserMessage(userMessage: string, metadata: PhotoMetadata | null): string {
  if (metadata) {
    return userMessage
      ? `${userMessage}\n\n[The user also uploaded a photo. Use only the private photo facts in the system prompt.]`
      : 'The user uploaded a photo. Use only the private photo facts in the system prompt.'
  }

  const caption = userMessage.trim()
  return caption
    ? `Citizen message accompanying an uploaded photo whose recognizer failed: ${caption}\n\n[No usable visual facts are available. Do not claim to inspect or infer anything from the photo. Ask the citizen to describe the animal and visible condition in words.]`
    : 'The user uploaded a photo, but no usable visual facts are available. Do not claim to inspect or infer anything from the photo. Ask the citizen to describe the animal and visible condition in words.'
}

async function handlePhotoMessage(
  c: ChatContext,
  sessionId: string,
  tenantId: string,
  photoId: string,
  userMessage: string,
  startedAt: number,
): Promise<Response> {
  if (!validSessionId(photoId)) return badRequest(c, 'Invalid photo_id')
  const tenant = c.get('tenant')!

  if (!photoUploadsEnabled(tenant)) {
    return forbidden(c, 'Photo uploads not enabled for this tenant')
  }
  if (!(await validateSessionToken(c.env, c.req.raw, sessionId, tenantId))) {
    return unauthorized(c, 'Invalid session token')
  }
  // userMessage is optional in vision flow — citizen can upload a photo with
  // no text and the bot speaks first ("photo opens the conversation"). Cap
  // length defensively.
  if (userMessage.length > MAX_MESSAGE_LEN) {
    return badRequest(c, `Message too long (max ${MAX_MESSAGE_LEN} characters)`)
  }

  // Look up the photo. Must belong to session + tenant + have an uploaded_at
  // (a reservation row that was never PUT can't be referenced here). If the
  // chat path runs before the head() check on the upload-url endpoint had a
  // chance, we 409 — client retries.
  const photoRow = await c.env.DB.prepare(
    `SELECT r2_key, kind, uploaded_at, deleted_at, message_id
     FROM photos
     WHERE id = ? AND session_id = ? AND tenant_id = ?`,
  )
    .bind(photoId, sessionId, tenantId)
    .first<{
      r2_key: string
      kind: 'image' | 'video'
      uploaded_at: number | null
      deleted_at: number | null
      message_id: string | null
    }>()

  if (!photoRow) return notFound(c, 'photo')
  if (photoRow.deleted_at !== null) return c.json({ error: 'Photo deleted' }, 410)
  if (photoRow.message_id) {
    return c.json({ error: 'Photo has already been attached to a chat turn' }, 409)
  }
  if (photoRow.kind !== 'image') {
    return c.json({ error: 'Video triage is not supported yet. Please upload a still photo.' }, 415)
  }
  if (photoRow.uploaded_at === null) {
    // The R2 PUT didn't complete (or the head() check hasn't been done yet).
    // Verify directly with R2 — the head() resolves the race for us.
    const head = await c.env.MEDIA_BUCKET.head(photoRow.r2_key)
    if (!head) return c.json({ error: 'Photo upload not yet complete' }, 409)
    // Mark the row as uploaded so subsequent calls don't re-do this.
    await c.env.DB.prepare(`UPDATE photos SET uploaded_at = ? WHERE id = ?`)
      .bind(Date.now(), photoId).run()
  }

  // Pull bytes from R2. Workers memory budget allows up to ~128MB per isolate;
  // images are <2MB per the operational caps, so this is safe.
  const obj = await c.env.MEDIA_BUCKET.get(photoRow.r2_key)
  if (!obj) {
    return c.json({ error: 'Photo body not found in storage' }, 404)
  }
  const bytes = new Uint8Array(await obj.arrayBuffer())
  const mediaType = obj.httpMetadata?.contentType ?? 'image/jpeg'

  const userMsgId = `msg-${crypto.randomUUID()}`
  let metadata: PhotoMetadata | null = null
  try {
    const recognition = await recognizePhoto({
      env: c.env,
      bytes,
      mediaType,
      userMessage,
    })
    metadata = recognition.metadata
    c.executionCtx.waitUntil(
      recognition.usage
        ? logUsage(c.env, tenantId, recognition.model, recognition.usage)
          .catch(e => logError('chat/photo-log-vision-usage-failed', { error: e }))
        : Promise.resolve(),
    )
  } catch (e) {
    logError('chat/photo-metadata-extraction-failed', { error: e })
  }

  if (metadata) {
    try {
      await c.env.DB.prepare(
        `UPDATE photos
         SET metadata_status = 'extracted',
             species_guess = ?,
             urgency_score = ?,
             distress_tags = ?,
             condition_tag = ?,
             age_class = ?
         WHERE id = ?`,
      )
        .bind(
          metadata.species,
          metadata.urgency,
          JSON.stringify(metadata.distress_tags),
          metadata.condition_tag ?? null,
          metadata.age_class ?? null,
          photoId,
        )
        .run()
    } catch (e) {
      logError('chat/photo-persist-metadata-failed', { error: e })
    }
  } else {
    await c.env.DB.prepare(`UPDATE photos SET metadata_status = 'metadata_failed' WHERE id = ?`)
      .bind(photoId).run()
      .catch((e) => logError('chat/photo-mark-metadata-failed', { error: e }))
  }

  return runMainChat(c, {
    sessionId,
    tenantId,
    visibleUserMessage: userMessage || `[photo: ${photoId}]`,
    modelUserMessage: buildPhotoModelUserMessage(userMessage, metadata),
    ragQuery: buildPhotoRagQuery(userMessage, metadata),
    privateContext: buildPhotoPrivateContext(photoId, metadata),
    userMessageId: userMsgId,
    linkPhotoId: photoId,
    startedAt,
  })
}

// ── Frontend event ingestion ──────────────────────────────────────────────────

chat.post('/api/messages', async (c) => {
  const tenant = c.get('tenant')
  const tenantId = tenant!.id

  let body: Record<string, unknown>
  try { body = await c.req.json() } catch { return badRequest(c, 'Invalid JSON body') }

  const sessionId = typeof body.sessionId === 'string' ? body.sessionId : ''
  const role = typeof body.role === 'string' ? body.role : ''
  if (!sessionId || !validSessionId(sessionId)) return badRequest(c, 'Valid sessionId required')
  if (role !== 'user' && role !== 'assistant') return badRequest(c, 'role must be user or assistant')

  const messageId = typeof body.messageId === 'string' && body.messageId
    ? body.messageId.slice(0, 128) : `msg-${crypto.randomUUID()}`

  const timing = body.timing && typeof body.timing === 'object' ? body.timing as Record<string, unknown> : {}

  try {
    const result = await c.env.DB.prepare(
      `INSERT INTO messages
         (session_id, message_id, role, content, timestamp, tester_name,
          time_to_first_token, total_time, error_type, message_type, client_ip, tenant_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (message_id) DO NOTHING`,
    ).bind(
      sessionId, messageId, role,
      clamp(body.content as string, MAX_CONTENT_LEN),
      typeof body.timestamp === 'number' ? body.timestamp : Date.now(),
      clamp(body.testerName as string, MAX_TEXT_FIELD_LEN),
      typeof timing.timeToFirstToken === 'number' ? timing.timeToFirstToken : null,
      typeof timing.totalTime === 'number' ? timing.totalTime : null,
      clamp(body.errorType as string, 64),
      clamp(body.messageType as string, 32) ?? 'chat',
      c.req.header('CF-Connecting-IP') ?? null,
      tenantId,
    ).run()
    return c.json({ success: true, inserted: result.meta.changes > 0 })
  } catch (e) {
    return dbError(c, 'feedback/message', 'DB error', e)
  }
})

chat.post('/api/feedback', async (c) => {
  const tenant = c.get('tenant')
  const tenantId = tenant!.id

  let body: Record<string, unknown>
  try { body = await c.req.json() } catch { return badRequest(c, 'Invalid JSON body') }

  const sessionId = typeof body.sessionId === 'string' ? body.sessionId : ''
  if (!sessionId || !validSessionId(sessionId)) return badRequest(c, 'Valid sessionId required')

  const rating = body.rating
  if (rating !== 0 && rating !== 1) return badRequest(c, 'rating must be 0 or 1')

  const testerName = clamp(body.testerName as string, MAX_TEXT_FIELD_LEN)
  const isTester = testerName ? 1 : 0

  // Negative-feedback transcript snapshot (prod incident: every thumbs-down
  // in the last 6 months became unreviewable once the 90-day message
  // retention purged its session — only a 100-char preview survived, so the
  // operator could never see what the bot actually said). Snapshot the
  // session's chat messages INTO the feedback row at rating time, so the
  // evidence lives as long as the feedback row does. Best-effort: a snapshot
  // failure must never block the rating itself.
  let transcriptSnapshot: string | null = null
  if (rating === 0) {
    try {
      const { results } = await c.env.DB.prepare(
        `SELECT role, content FROM messages
         WHERE session_id = ? AND tenant_id = ? AND message_type = 'chat' AND role IN ('user','assistant')
         ORDER BY timestamp ASC LIMIT 50`,
      ).bind(sessionId, tenantId).all() as { results: Array<{ role: string; content: string | null }> }
      if (results.length) {
        transcriptSnapshot = clamp(
          results.map(m => `${m.role.toUpperCase()}: ${m.content ?? ''}`).join('\n\n'),
          16_000,
        )
      }
    } catch (e) {
      logWarn('feedback/transcript-snapshot-failed', { sessionId, tenantId, error: e })
    }
  }

  try {
    await c.env.DB.prepare(
      `INSERT INTO feedback
         (session_id, message_id, rating, feedback_text, tags, timestamp,
          tester_name, message_preview, is_tester, client_ip, tenant_id, transcript_snapshot)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      sessionId,
      clamp(body.messageId as string, 128),
      rating,
      clamp(body.feedback as string, MAX_TEXT_FIELD_LEN),
      normalizeTags(body.tags as string | string[]),
      typeof body.timestamp === 'number' ? body.timestamp : Date.now(),
      testerName,
      clamp(body.messagePreview as string, 200),
      isTester,
      c.req.header('CF-Connecting-IP') ?? null,
      tenantId,
      transcriptSnapshot,
    ).run()
    return c.json({ success: true })
  } catch (e) {
    return dbError(c, 'feedback/feedback', 'DB error', e)
  }
})

export default chat
