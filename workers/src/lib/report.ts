import type { Env } from './types'
import { sendEmail } from './email'
import { logWarn, logError } from './logger'
import { runGatewayChatText } from './ai'
import { redactPIITextOnly } from './pii-redact'
import { getPlatformName } from './platform'

/**
 * Build the recipient list for a tenant's daily report.
 *
 * Reports go ONLY to the dedicated `tenants.report_recipients` field — a
 * comma-separated list of addresses (typically a shared inbox like
 * ai@discoverwildcare.org). Dashboard-invited admins (`tenant_users.email`)
 * are intentionally excluded: admins are operators, not the report's
 * intended audience, and previously got a copy by default which produced
 * unwanted noise across multi-admin tenants.
 *
 * Deduped, lowercased, validated.
 */
async function collectReportRecipients(env: Env, tenantId: string): Promise<string[]> {
  const set = new Set<string>()

  const tenant = await env.DB.prepare(
    'SELECT report_recipients FROM tenants WHERE id = ?',
  ).bind(tenantId).first<{ report_recipients: string | null }>()
  if (tenant?.report_recipients) {
    for (const e of tenant.report_recipients.split(',')) {
      const trimmed = e.trim().toLowerCase()
      if (trimmed) set.add(trimmed)
    }
  }

  return [...set].filter(e => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e))
}

// ── Report generation ─────────────────────────────────────────────────────────

const ANALYSIS_PROMPT = `Analyze this wildlife rescue chat session and return ONLY a JSON object (no markdown, no explanation):

{
  "urgency": "none|moderate|urgent|critical",
  "urgency_reason": "string or null",
  "animal": "species or null",
  "situation": "one sentence summary",
  "outcome": "bringing_in|resolved|redirected|abandoned|unknown",
  "in_service_area": true
}

Session:
`

const REPORT_ANALYSIS_MAX_TOKENS = 2048

type UrgencyBucket = 'critical' | 'urgent' | 'moderate' | 'none'
type OutcomeBucket = 'bringing_in' | 'resolved' | 'redirected' | 'abandoned' | 'unknown'

function normalizeUrgency(value: unknown): UrgencyBucket | null {
  if (typeof value !== 'string') return null
  const v = value.trim().toLowerCase()
  if (v === 'critical' || v === 'urgent' || v === 'moderate' || v === 'none') return v
  if (v === 'info' || v === 'low') return 'none'
  return null
}

function normalizeOutcome(value: unknown): OutcomeBucket {
  if (typeof value !== 'string') return 'unknown'
  const v = value.trim().toLowerCase()
  if (v === 'bringing_in' || v === 'resolved' || v === 'redirected' || v === 'abandoned' || v === 'unknown') return v
  return 'unknown'
}

function extractFinishReason(raw: unknown): string | undefined {
  const r = raw as { choices?: Array<{ finish_reason?: string }> } | null
  return r?.choices?.[0]?.finish_reason
}

export async function analyzeSession(
  env: Env,
  messages: Array<{ role: string; content: string }>,
): Promise<Record<string, unknown>> {
  const sessionText = messages.map(m => `${m.role.toUpperCase()}: ${m.content}`).join('\n\n')
  try {
    // claude-haiku-5-5 is a thinking model whose internal reasoning tokens count
    // against max_tokens (and AI Gateway /compat does not disable thinking via
    // reasoning_effort). Keep maxOutputTokens generous so thinking + JSON never
    // truncates with finish_reason="length" (300 tokens starved nearly every
    // real session into empty/truncated output).
    const result = await runGatewayChatText({
      env,
      model: 'anthropic/claude-haiku-5-5',
      messages: [{ role: 'user', content: ANALYSIS_PROMPT + sessionText }],
      maxOutputTokens: REPORT_ANALYSIS_MAX_TOKENS,
    })
    const text = result.text ?? ''
    const finishReason = extractFinishReason(result.raw)
    const match = text.match(/\{[\s\S]*\}/)
    if (!match) {
      logWarn('report/analyze-session-no-json', { finishReason, textPreview: text.slice(0, 200) })
      return { error: 'parse failed' }
    }
    try {
      return JSON.parse(match[0])
    } catch (parseErr) {
      logWarn('report/analyze-session-parse-failed', { finishReason, error: parseErr })
      return { error: 'parse failed' }
    }
  } catch (e) {
    logError('report/analyze-session-error', { error: e })
    return { error: String(e) }
  }
}

export type ReportStats = {
  period_start: string
  period_end: string
  total_sessions: number
  by_urgency: { critical: number; urgent: number; moderate: number; none: number }
  by_outcome: { bringing_in: number; resolved: number; redirected: number; abandoned: number; unknown: number }
  /** Urgent/critical sessions that ended mid-triage: bot's last message was
   *  an unanswered question, no contact info left (one-message drop-off). */
  abandoned_urgent: number
  /** Thumbs-down feedback received in the period (transcript snapshotted
   *  on the feedback row since migration 0038, so review survives the
   *  90-day message retention purge). */
  negative_feedback: number
}

export async function generateReport(env: Env, tenantId: string, dryRun = false, toOverride?: string) {
  const periodEnd = new Date()
  const periodStart = new Date(periodEnd.getTime() - 24 * 60 * 60 * 1_000)

  // Dedupe rule: a session shows up in the report covering the day it
  // STARTED, not every day it had any activity. Without this, a long
  // conversation that spans midnight (8 PM Tue + 10 AM Wed) used to
  // appear in two consecutive daily reports — same convo, twice. Filter
  // on MIN(timestamp) per session so each session is reported exactly
  // once, on the day of its first message.
  const { results: sessions } = await env.DB.prepare(`
    WITH session_starts AS (
      SELECT m.session_id, MIN(m.timestamp) AS first_ts
      FROM messages m
      WHERE m.message_type = 'chat' AND m.tenant_id = ?
        AND m.session_id NOT IN (
          SELECT DISTINCT session_id FROM messages
          WHERE tester_name IS NOT NULL AND tester_name != '' AND tenant_id = ?
        )
      GROUP BY m.session_id
    )
    SELECT session_id FROM session_starts WHERE first_ts >= ?
  `).bind(tenantId, tenantId, periodStart.getTime()).all() as { results: Array<{ session_id: string }> }

  type SessionData = {
    sessionId: string
    messages: Array<{ role: string; content: string }>
    analysis: Record<string, unknown>
  }

  const sessionData: SessionData[] = []
  for (const { session_id } of sessions) {
    const { results: msgs } = await env.DB.prepare(`
      SELECT role, content FROM messages
      WHERE session_id = ? AND tenant_id = ? AND message_type = 'chat' AND role IN ('user','assistant')
      ORDER BY timestamp ASC
    `).bind(session_id, tenantId).all() as { results: Array<{ role: string; content: string }> }
    if (!msgs.length) continue
    let analysis = await analyzeSession(env, msgs)
    if (analysis.error) {
      // Fall back to the regex triage row written during live chat so a
      // transient LLM/gateway failure doesn't produce an all-zero report.
      const fallback = await env.DB.prepare(
        `SELECT urgency, outcome, animal, situation, in_service_area
         FROM session_analysis WHERE session_id = ? AND tenant_id = ? LIMIT 1`,
      ).bind(session_id, tenantId).first<{
        urgency: string | null
        outcome: string | null
        animal: string | null
        situation: string | null
        in_service_area: number | null
      }>()
      if (fallback) {
        analysis = {
          urgency: normalizeUrgency(fallback.urgency) ?? 'none',
          outcome: normalizeOutcome(fallback.outcome),
          animal: fallback.animal,
          situation: fallback.situation,
          in_service_area: fallback.in_service_area === 1,
          fallback: 'session_analysis',
        }
      }
    }
    sessionData.push({ sessionId: session_id, messages: msgs, analysis })
  }

  const countUrgency = (value: UrgencyBucket) =>
    sessionData.filter(s => normalizeUrgency(s.analysis?.urgency) === value).length
  const countOutcome = (value: OutcomeBucket) =>
    sessionData.filter(s => normalizeOutcome(s.analysis?.outcome) === value).length

  // Abandoned-urgent + negative-feedback counts, from the same period's
  // sessions. abandoned_urgent is computed by quickAnalyzeSession (regex,
  // live) — not by the LLM analyzer above — so it's read from
  // session_analysis for the period's session ids. Negative feedback is a
  // straight scan of the period's rating=0 rows.
  let abandonedUrgent = 0
  let negativeFeedback = 0
  if (sessions.length) {
    try {
      const placeholders = sessions.map(() => '?').join(',')
      const abandonedRow = await env.DB.prepare(
        `SELECT COUNT(*) AS n FROM session_analysis
         WHERE tenant_id = ? AND abandoned_urgent = 1 AND session_id IN (${placeholders})`,
      ).bind(tenantId, ...sessions.map(s => s.session_id)).first<{ n: number }>()
      abandonedUrgent = Number(abandonedRow?.n ?? 0)
    } catch (e) {
      logWarn('report/abandoned-urgent-count-failed', { error: e })
    }
  }
  try {
    const negRow = await env.DB.prepare(
      `SELECT COUNT(*) AS n FROM feedback
       WHERE tenant_id = ? AND rating = 0 AND datetime(created_at) >= datetime(?)`,
    ).bind(tenantId, periodStart.toISOString()).first<{ n: number }>()
    negativeFeedback = Number(negRow?.n ?? 0)
  } catch (e) {
    logWarn('report/negative-feedback-count-failed', { error: e })
  }
  let negativeFeedbackRows: Array<{ session_id: string; created_at: string; preview: string; comment: string }> = []
  if (negativeFeedback > 0) {
    try {
      const { results: negRows } = await env.DB.prepare(
        `SELECT session_id, created_at, message_preview, feedback_text
         FROM feedback
         WHERE tenant_id = ? AND rating = 0 AND datetime(created_at) >= datetime(?)
         ORDER BY created_at ASC LIMIT 10`,
      ).bind(tenantId, periodStart.toISOString()).all() as {
        results: Array<{ session_id: string; created_at: string; message_preview: string | null; feedback_text: string | null }>
      }
      negativeFeedbackRows = negRows.map(r => ({
        session_id: r.session_id,
        created_at: r.created_at,
        preview: redactPIITextOnly(r.message_preview || '').slice(0, 160),
        comment: redactPIITextOnly(r.feedback_text || '').slice(0, 160),
      }))
    } catch (e) {
      logWarn('report/negative-feedback-rows-failed', { error: e })
    }
  }

  const stats: ReportStats = {
    period_start: periodStart.toISOString(),
    period_end: periodEnd.toISOString(),
    total_sessions: sessionData.length,
    by_urgency: {
      critical: countUrgency('critical'),
      urgent: countUrgency('urgent'),
      moderate: countUrgency('moderate'),
      none: countUrgency('none'),
    },
    by_outcome: {
      bringing_in: countOutcome('bringing_in'),
      resolved: countOutcome('resolved'),
      redirected: countOutcome('redirected'),
      abandoned: countOutcome('abandoned'),
      unknown: countOutcome('unknown'),
    },
    abandoned_urgent: abandonedUrgent,
    negative_feedback: negativeFeedback,
  }

  let reportId: number | null = null
  if (!dryRun) {
    const sentToList = toOverride
      ? [toOverride]
      : await collectReportRecipients(env, tenantId)
    const sentToStr = sentToList.join(', ')
    const { meta } = await env.DB.prepare(
      `INSERT INTO reports (period_start, period_end, stats, sent_to, tenant_id) VALUES (?, ?, ?, ?, ?)`,
    ).bind(periodStart.toISOString(), periodEnd.toISOString(), JSON.stringify(stats), sentToStr, tenantId).run()
    reportId = meta.last_row_id as number
  }

  // Compose recipient list only from tenants.report_recipients. Dashboard
  // admins are operators, not report recipients, and there is no global
  // report-recipient secret fallback.
  const recipients = await collectReportRecipients(env, tenantId)

  let emailSent = false
  let emailId: string | null = null
  if (!dryRun && recipients.length > 0) {
    const fromEmail = env.REPORT_FROM_EMAIL || 'noreply@wildcaresolutions.org'
    const platformName = getPlatformName(env)
    const subject = `${platformName} Daily Report — ${new Date().toLocaleDateString('en-US', { timeZone: 'America/Los_Angeles' })}`
    const html = buildReportHtml(stats, sessionData, platformName, negativeFeedbackRows)

    const result = await sendEmail(env, {
      from: { name: platformName, email: fromEmail },
      to: recipients,
      subject,
      html,
    })
    emailSent = result.sent
  }

  return {
    success: true,
    report_id: reportId,
    period: { start: periodStart.toISOString(), end: periodEnd.toISOString() },
    stats,
    email_sent: emailSent,
    email_id: emailId,
    ...(dryRun && { sessions: sessionData }),
  }
}

export function buildReportHtml(
  stats: ReportStats,
  sessions: Array<{ sessionId: string; messages: Array<{ role: string; content: string }>; analysis: Record<string, unknown> }>,
  platformName = 'rescue-bot',
  negativeFeedbackRows: Array<{ session_id: string; created_at: string; preview: string; comment: string }> = [],
) {
  const urgency = stats.by_urgency as Record<string, number>
  const outcome = stats.by_outcome as Record<string, number>
  const analyzedUrgencyTotal =
    (urgency.critical ?? 0) + (urgency.urgent ?? 0) + (urgency.moderate ?? 0) + (urgency.none ?? 0)
  const unanalyzedUrgency = Math.max(0, stats.total_sessions - analyzedUrgencyTotal)
  const unanalyzedRow = unanalyzedUrgency > 0
    ? `\n  <tr><td style="padding:4px 12px 4px 0;color:#666">Unanalyzed</td><td>${unanalyzedUrgency}</td></tr>`
    : ''

  const sessionRows = sessions.map(s => {
    const a = s.analysis
    // PII redaction (audit P3-30): the first user message often contains
    // contact info the citizen volunteered ("my phone is 555-1234, I'm at
    // 123 Main St"). Daily reports go to operator-configured recipients
    // who may not be tenant admins (board members, sister-org liaisons,
    // platform operators reviewing volume), so redact at the boundary.
    // The operator dashboard still shows raw content — that's within-
    // tenant operational access, which we don't redact.
    const rawPreview = s.messages.find(m => m.role === 'user')?.content ?? ''
    const preview = redactPIITextOnly(rawPreview).slice(0, 120)
    const urgencyColor: Record<string, string> = {
      critical: '#d32f2f', urgent: '#f57c00', moderate: '#1976d2', none: '#388e3c',
    }
    const color = urgencyColor[a.urgency as string] ?? '#666'
    return `<tr>
      <td style="padding:6px 8px;border-bottom:1px solid #eee">${escHtml(String(a.animal ?? '—'))}</td>
      <td style="padding:6px 8px;border-bottom:1px solid #eee">${escHtml(preview)}…</td>
      <td style="padding:6px 8px;border-bottom:1px solid #eee;color:${color};font-weight:bold">${escHtml(String(a.urgency ?? '—'))}</td>
      <td style="padding:6px 8px;border-bottom:1px solid #eee">${escHtml(String(a.outcome ?? '—'))}</td>
    </tr>`
  }).join('\n')

  return `<!DOCTYPE html><html><head><meta charset="utf-8"></head>
<body style="font-family:sans-serif;max-width:800px;margin:0 auto;padding:20px;color:#222">
<h1 style="color:#2d7a3c">${escHtml(platformName)} Daily Report</h1>
<p style="color:#666">${stats.period_start} → ${stats.period_end}</p>

<h2>Summary — ${stats.total_sessions} public sessions</h2>
<table style="border-collapse:collapse;margin-bottom:16px">
  <tr><td style="padding:4px 12px 4px 0;color:#d32f2f;font-weight:bold">Critical</td><td>${urgency.critical}</td></tr>
  <tr><td style="padding:4px 12px 4px 0;color:#f57c00;font-weight:bold">Urgent</td><td>${urgency.urgent}</td></tr>
  <tr><td style="padding:4px 12px 4px 0;color:#1976d2">Moderate</td><td>${urgency.moderate}</td></tr>
  <tr><td style="padding:4px 12px 4px 0;color:#388e3c">No urgency</td><td>${urgency.none}</td></tr>${unanalyzedRow}
</table>

<table style="border-collapse:collapse;margin-bottom:24px">
  <tr><td style="padding:4px 12px 4px 0">Bringing animal in</td><td>${outcome.bringing_in}</td></tr>
  <tr><td style="padding:4px 12px 4px 0">Resolved remotely</td><td>${outcome.resolved}</td></tr>
  <tr><td style="padding:4px 12px 4px 0">Redirected elsewhere</td><td>${outcome.redirected}</td></tr>
  <tr><td style="padding:4px 12px 4px 0">Abandoned</td><td>${outcome.abandoned}</td></tr>
  <tr><td style="padding:4px 12px 4px 0">Unknown</td><td>${outcome.unknown}</td></tr>
  <tr><td style="padding:4px 12px 4px 0;color:#f57c00;font-weight:bold">Urgent but ended mid-triage</td><td>${stats.abandoned_urgent ?? 0}</td></tr>
  <tr><td style="padding:4px 12px 4px 0;color:#d32f2f;font-weight:bold">Negative feedback</td><td>${stats.negative_feedback ?? 0}</td></tr>
</table>
${negativeFeedbackRows.length ? `
<h2>Needs review — negative feedback</h2>
<p style="color:#666;font-size:0.9em">The full transcript of each rated conversation is saved with the feedback record in the admin dashboard (Sessions → feedback), so it can be reviewed even after message retention purges the session.</p>
<table style="border-collapse:collapse;width:100%;margin-bottom:24px">
  <thead><tr style="background:#f5f5f5">
    <th style="padding:6px 8px;text-align:left">When</th>
    <th style="padding:6px 8px;text-align:left">Bot message (preview)</th>
    <th style="padding:6px 8px;text-align:left">Caller comment</th>
  </tr></thead>
  <tbody>${negativeFeedbackRows.map(f => `<tr>
    <td style="padding:6px 8px;border-bottom:1px solid #eee;white-space:nowrap">${escHtml(f.created_at)}</td>
    <td style="padding:6px 8px;border-bottom:1px solid #eee">${escHtml(f.preview || '—')}</td>
    <td style="padding:6px 8px;border-bottom:1px solid #eee">${escHtml(f.comment || '(none)')}</td>
  </tr>`).join('\n')}</tbody>
</table>` : ''}

<h2>Sessions</h2>
<table style="border-collapse:collapse;width:100%">
  <thead><tr style="background:#f5f5f5">
    <th style="padding:6px 8px;text-align:left">Animal</th>
    <th style="padding:6px 8px;text-align:left">First message</th>
    <th style="padding:6px 8px;text-align:left">Urgency</th>
    <th style="padding:6px 8px;text-align:left">Outcome</th>
  </tr></thead>
  <tbody>${sessionRows}</tbody>
</table>
</body></html>`
}

function escHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}
