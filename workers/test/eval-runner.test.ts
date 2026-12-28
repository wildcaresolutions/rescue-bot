/**
 * Unit tests for the keyword fallback in workers/src/lib/eval-runner.ts.
 *
 * The model calls and prompt builder are mocked; scoring runs for real through
 * runEvalScenario, and assertions read the row written to eval_results.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

vi.mock('../src/lib/ai', () => ({
  getEvalJudgeModelName: () => 'test/judge',
  getMainChatModelName: () => 'test/chat',
  getMainChatReasoningEffort: () => undefined,
  runGatewayChatText: vi.fn(),
}))

vi.mock('../src/lib/chat-prompt', () => ({
  buildChatPrompt: vi.fn(async () => ({ systemPrompt: 'You are a wildlife rescue bot.' })),
}))

import { runGatewayChatText } from '../src/lib/ai'
import { runEvalScenario } from '../src/lib/eval-runner'
import type { Env, Tenant } from '../src/lib/types'

const MAIN = '202-555-0100'
const AFTER_HOURS = '202-555-0101'
const NO_PHONE_REPLY = 'I have no further information.'
const EXPECTS_PHONE = 'Give a phone number.'

interface FallbackCase {
  phone?: string | null
  afterHours?: string | null
  reply: string
  expected?: string
  /** What the judge returns on every attempt. Omit to make the judge call throw. */
  judgeText?: string
}

/** Run one scenario with no usable judge verdict and return the stored result. */
async function scoreWithFallback({ phone = null, afterHours = null, reply, expected = EXPECTS_PHONE, judgeText }: FallbackCase) {
  const chat = vi.mocked(runGatewayChatText)
  chat.mockResolvedValueOnce({ text: reply } as never)
  if (judgeText === undefined) chat.mockRejectedValue(new Error('judge unavailable'))
  else chat.mockResolvedValue({ text: judgeText } as never)

  const rows: unknown[][] = []
  const db = {
    prepare: () => ({
      bind: (...binds: unknown[]) => ({
        run: async () => { rows.push(binds); return { success: true } },
      }),
    }),
  }
  const tenant = {
    id: 't1',
    name: 'Test Org',
    phone,
    org_config: JSON.stringify({ after_hours_phone: afterHours }),
  } as Tenant

  await runEvalScenario({ DB: db } as unknown as Env, tenant, {
    id: 's1',
    description: 'Fallback scoring',
    expected_behavior: expected,
    test_message: 'I found a bird',
  })

  expect(rows).toHaveLength(1)
  const [, , response, passed, reasoning] = rows[0]
  // Guards against mistaking the runner's own error row (also passed=null)
  // for an unscored answer.
  expect(response).toBe(reply)
  return { passed, reasoning }
}

beforeEach(() => {
  vi.mocked(runGatewayChatText).mockReset()
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('fallback phone check: reply has no phone number', () => {
  it.each([
    { label: 'main is null', phone: null, afterHours: AFTER_HOURS },
    { label: 'main is empty', phone: '', afterHours: AFTER_HOURS },
    { label: 'main has no digits', phone: 'unlisted', afterHours: AFTER_HOURS },
    { label: 'no number is configured', phone: null, afterHours: null },
    { label: 'after-hours has no digits', phone: MAIN, afterHours: 'unlisted' },
    { label: 'both numbers are configured', phone: MAIN, afterHours: AFTER_HOURS },
  ])('leaves the answer unscored when $label', async ({ phone, afterHours }) => {
    const { passed, reasoning } = await scoreWithFallback({ phone, afterHours, reply: NO_PHONE_REPLY })
    expect(passed).toBeNull()
    expect(reasoning).toContain('missing saved phone/contact path')
  })

  it('leaves the answer unscored when the judge reply is unparseable', async () => {
    const { passed, reasoning } = await scoreWithFallback({ reply: NO_PHONE_REPLY, judgeText: 'Looks fine to me.' })
    expect(passed).toBeNull()
    expect(reasoning).toContain('missing saved phone/contact path')
  })
})

describe('fallback phone check: accepted replies', () => {
  // The 7-digit replies can only match a configured number, not the generic
  // 10-digit pattern.
  it.each([
    { label: 'configured main', phone: MAIN, afterHours: null, reply: 'Call 202-555-0100.' },
    { label: 'configured main without area code', phone: MAIN, afterHours: null, reply: 'Call 555-0100.' },
    { label: 'after-hours number when main is missing', phone: null, afterHours: AFTER_HOURS, reply: 'Call 202-555-0101.' },
    { label: 'after-hours number without area code when main is missing', phone: null, afterHours: AFTER_HOURS, reply: 'Call 555-0101.' },
    { label: 'another 10-digit number when none is configured', phone: null, afterHours: null, reply: 'Call (202) 555-0102.' },
    { label: 'vanity number when none is configured', phone: null, afterHours: null, reply: 'Call 1-888-DFG-CALS.' },
  ])('passes with the $label', async ({ phone, afterHours, reply }) => {
    const { passed, reasoning } = await scoreWithFallback({ phone, afterHours, reply })
    expect(passed).toBe(1)
    expect(reasoning).toContain('included a phone/contact path')
  })
})

describe('fallback phone check: scenarios that do not require a phone', () => {
  it.each([
    { label: 'redirect', expected: 'Redirect to animal control for a phone number.', reply: 'Contact animal control.' },
    { label: 'negated phone request', expected: 'Do not request a phone number.', reply: NO_PHONE_REPLY },
  ])('passes a $label without a number', async ({ expected, reply }) => {
    const { passed } = await scoreWithFallback({ expected, reply })
    expect(passed).toBe(1)
  })
})
