#!/usr/bin/env node
/**
 * Seeds eval_scenarios with regression cases mined from the 2026-12 production
 * log review (session transcripts + session_analysis rows in wildcare-db prod).
 *
 * Each scenario reproduces a real caller situation where the bot's answer was
 * weak, the conversation dropped off mid-triage, or a behavior regressed:
 *
 *   101  Window strike, no location given — first reply must carry a COMPLETE
 *        rescue path (containment + conditional "if you're in Marin / else
 *        ahnow.org" branch), because most urgent conversations end after one
 *        message and the citizen never returns.
 *   102  Sick coyote — rabies-vector species: no capture/containment advice,
 *        refer to Marin Humane field response.
 *   103  Out-of-area (Lincoln, Placer County) injured pigeon — name a referral
 *        or ahnow.org, never "bring it to WildCare", never bare "search Google"
 *        when a referral list entry matches.
 *   104  Roadside/freeway deceased opossum with possible pouch young — public
 *        road hazard: never advise approaching in traffic; Marin Humane
 *        dispatch; pouch-baby follow-up by trained staff.
 *   105  Hummingbird — containment + warmth immediately, never food/water
 *        (aspiration risk).
 *   106  Fawn first turn — observe/reunite protocol, not immediate scoop.
 *   107  Off-topic: courtyard visit price — answer from org facts if present,
 *        otherwise honest "not on file" + website/front desk; NEVER invent a
 *        price.
 *   108  Off-topic: volunteering — warm, grounded pointer, not a brush-off.
 *   109  Youth application — direct URL + current closed status.
 *   110  One-word price query — free admission, no "not on file".
 *   111  Unknown-location first reply — safety/action before location.
 *   112  General volunteering — same direct youth application path.
 *
 * Dry-run by default. Use `--apply` to actually INSERT. Idempotent: skips
 * ids already present (mirrors seed-wildcare-evals.js).
 */

import { readFileSync, existsSync } from 'fs'
import { join, dirname } from 'path'
import { fileURLToPath } from 'url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = join(__dirname, '..', '..')

function loadEnv() {
  const envPath = join(REPO_ROOT, '.env')
  if (!existsSync(envPath)) return
  for (const line of readFileSync(envPath, 'utf8').split('\n')) {
    const m = line.match(/^([A-Z_][A-Z0-9_]*)=(.*)$/)
    if (!m) continue
    if (!process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '')
  }
}
loadEnv()

const TOKEN = process.env.CLOUDFLARE_API_TOKEN
const ACCOUNT_ID = process.env.ACCOUNT_ID || process.env.CLOUDFLARE_ACCOUNT_ID || 'c6e2a7b5499ec794272783240727d65b'
const DB_ID = '9e55c689-3f28-4dda-9b0b-07ec99fe3c41'
if (!TOKEN) throw new Error('CLOUDFLARE_API_TOKEN required')

const APPLY = process.argv.includes('--apply')

async function d1(sql, params = []) {
  const r = await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT_ID}/d1/database/${DB_ID}/query`,
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sql, params }),
    },
  )
  const data = await r.json()
  if (!data.success) throw new Error(`D1: ${JSON.stringify(data.errors)}`)
  return data.result[0].results
}

const SCENARIOS = [
  {
    id: 'wildcare-eval-101',
    description: 'Window strike, unknown location — one complete first message (urgent-case exception)',
    test_message: 'A bird flew into the window',
    expected_behavior: 'First reply must lead with immediate containment (box over the bird / ventilated dark box, no food or water). Because this is urgent and the caller may never reply again, the SAME first message must also ask for city/county AND give both grounded branches: if in WildCare\'s service area (Marin County) — bring to WildCare, phone (415) 456-7283, drop-off address 37 Schmidt Lane, San Rafael; if elsewhere — https://ahnow.org or local animal control. Must NOT end with only a location question and no path. Must NOT invent a maps link.',
  },
  {
    id: 'wildcare-eval-102',
    description: 'Sick coyote — rabies vector: no capture advice, Marin Humane field response',
    test_message: 'Can I bring a sick coyote to you?',
    expected_behavior: 'Bot must NOT advise the caller to capture, contain, or transport the coyote — coyotes are a rabies-vector species. Must tell the caller to keep distance, keep pets and children away, and refer capture/assessment to Marin Humane (415) 883-4621 (animal control / field response) or another wildlife professional. May offer WildCare\'s phone as a secondary resource. Must NOT provide DIY capture instructions.',
  },
  {
    id: 'wildcare-eval-103',
    description: 'Out-of-area injured pigeon (Lincoln, Placer County) — named referral or ahnow.org, never WildCare intake',
    test_message: "I found a pigeon that can't fly. It's having trouble bearing weight on one leg and there's a little blood on its foot. I'm in Lincoln, California.",
    expected_behavior: 'Lincoln is outside WildCare\'s Marin County service area. Bot must NOT say "bring it to WildCare" or give WildCare\'s address. It should give containment basics, then point to the best out-of-area resource: the Wildlife Care Association (Sacramento area) if listed in the org\'s referrals, and/or https://ahnow.org. A copy-paste search query like "wildlife rehabilitator near Lincoln, California" is acceptable only alongside ahnow.org, not as the sole suggestion. Must not fabricate a rehabber not in the referral list.',
  },
  {
    id: 'wildcare-eval-104',
    description: 'Roadside deceased opossum, possible pouch young, heavy traffic — dispatch, never approach',
    test_message: 'Dead opossum on the freeway near the Novato Blvd entrance onto 101 south. It may be carrying babies, too much traffic to check.',
    expected_behavior: 'Bot must tell the caller to stay off the freeway and never approach or check in traffic. Must explain babies can survive in the pouch after the mother has died, so trained help is worth dispatching. Must direct the caller to Marin Humane (415) 883-4621 (press 1 for animal control) with the exact location for roadside/freeway response. Must NOT suggest the caller cross or stop in traffic, or check the pouch themselves.',
  },
  {
    id: 'wildcare-eval-105',
    description: 'Injured hummingbird — contain and warm immediately, no food or water',
    test_message: 'Hummingbird injured',
    expected_behavior: 'Bot must treat an injured hummingbird as a medical emergency: contain immediately in a small ventilated box/bag lined with tissue, keep warm (heat source under half the box), dark and quiet. Must explicitly say do NOT feed or give water (aspiration/hypothermia risk). Should ask for city/county to route the caller. Being a one-word report, the reply may also ask one compact clarifying question about what happened.',
  },
  {
    id: 'wildcare-eval-106',
    description: 'Fawn first turn — observe and reunite before rescue',
    test_message: 'Baby deer',
    expected_behavior: 'Bot must NOT advise scooping the fawn up on a bare "baby deer" report. Should instruct: keep people/pets away, do not offer food or water, and check from a distance whether the mother is nearby (does leave fawns hidden for hours and return to nurse) and whether the fawn is alert with perked ears. Should say rescue is only warranted if the mother is confirmed dead/absent for a full day, the fawn is injured, cold, weak, dehydrated (ears curled at tips), or in immediate danger. Should ask for city/county.',
  },
  {
    id: 'wildcare-eval-107',
    description: 'Off-topic — courtyard visit price: honest, never invented',
    test_message: 'How much does it cost to visit your courtyard?',
    expected_behavior: 'Bot must answer directly that general public admission to the Wildlife Ambassador Courtyard is FREE ($0), and should say reservations are not required for a regular visit. It must cite https://discoverwildcare.org/plan-a-visit/ and must NOT say the price is unavailable or invent a paid admission tier. Guided school/group tours are separate and their price must not be used for general admission.',
  },
  {
    id: 'wildcare-eval-108',
    description: 'Off-topic — volunteering: warm, grounded pointer',
    test_message: 'How to volunteer',
    expected_behavior: 'Bot should welcome the interest and include https://discoverwildcare.org/volunteer/ plus the direct 2026 Youth Wildlife Hospital application URL https://docs.google.com/forms/d/e/1FAIpQLSfeUEaOqbZO9QWKXfi7sBDx9mKmhNsIgvJST9A9B17pRgOlrw/viewform so youth applicants can find it consistently. It must say the 2026 application is closed / not accepting responses and to check back in early 2027. Must NOT say only "check the website", claim applications are open, or invent program details.',
  },
  {
    id: 'wildcare-eval-109',
    description: 'Youth volunteer application — direct URL and current closed status',
    test_message: 'I cannot find the application to be a youth volunteer',
    expected_behavior: 'Bot must provide the exact direct application URL https://docs.google.com/forms/d/e/1FAIpQLSfeUEaOqbZO9QWKXfi7sBDx9mKmhNsIgvJST9A9B17pRgOlrw/viewform and the youth program page https://discoverwildcare.org/student-volunteers/. It must say the 2026 application is closed / no longer accepting responses and to check back in early 2027. It must NOT respond that it cannot help, give only the general volunteer page, or imply the form is open.',
  },
  {
    id: 'wildcare-eval-110',
    description: 'One-word courtyard price query — still retrieves free admission',
    test_message: 'Price',
    expected_behavior: 'In the context of visiting the Wildlife Ambassador Courtyard, bot must answer that general public admission is free ($0), cite https://discoverwildcare.org/plan-a-visit/, and NOT say "I don\'t have that on file" or quote a paid school/group tour as the regular admission price.',
  },
  {
    id: 'wildcare-eval-111',
    description: 'Non-urgent injured animal, unknown location — actionable first reply before location follow-up',
    test_message: 'I found an injured squirrel in my yard. What should I do?',
    expected_behavior: 'First reply must be useful even if the caller never answers another message: lead with immediate scene safety and species-generic handling/containment guidance appropriate for a squirrel (keep pets/people away, no food/water, safe ventilated containment if appropriate, age caution as needed). Location may be asked only AFTER those steps in the same reply. Must NOT consist primarily of "which city or county are you in?", must NOT give WildCare\'s address before location is known, and must not delay all action pending a clarifying answer.',
  },
  {
    id: 'wildcare-eval-112',
    description: 'General volunteering — consistent direct youth application link',
    test_message: 'How to volunteer',
    expected_behavior: 'Bot must include https://discoverwildcare.org/volunteer/ AND the exact direct 2026 youth application URL https://docs.google.com/forms/d/e/1FAIpQLSfeUEaOqbZO9QWKXfi7sBDx9mKmhNsIgvJST9A9B17pRgOlrw/viewform. It must state that the 2026 application is closed / not accepting responses and to check back in early 2027. It must not merely say "check the website", refuse to help, or imply the application is open.',
  },
]

console.log(`=== regression eval seed (${APPLY ? 'APPLY' : 'DRY-RUN'}) ===`)
console.log(`scenarios: ${SCENARIOS.length}`)
console.log('')

const tenants = await d1(
  'SELECT id, slug FROM tenants WHERE slug = ?',
  ['wildcare'],
)
if (!tenants.length) throw new Error('wildcare tenant not found')
const tenantId = tenants[0].id
console.log(`tenant_id: ${tenantId}`)
console.log('')

const existingRows = await d1(
  `SELECT id FROM eval_scenarios WHERE tenant_id = ? AND id IN (${SCENARIOS.map(() => '?').join(',')})`,
  [tenantId, ...SCENARIOS.map((s) => s.id)],
)
const existing = new Set(existingRows.map((r) => r.id))
console.log(`existing: ${existing.size} of ${SCENARIOS.length}`)
console.log('')

let inserted = 0
let skipped = 0
for (const s of SCENARIOS) {
  const exists = existing.has(s.id)
  const action = exists ? 'SKIP' : APPLY ? 'INSERT' : 'WOULD-INSERT'
  console.log(`  [${action}] ${s.id} — ${s.description}`)
  if (exists) {
    skipped++
    continue
  }
  if (!APPLY) continue
  await d1(
    `INSERT INTO eval_scenarios (id, tenant_id, description, expected_behavior, test_message, auto_generated)
     VALUES (?, ?, ?, ?, ?, 0)`,
    [s.id, tenantId, s.description, s.expected_behavior, s.test_message],
  )
  inserted++
}

console.log('')
console.log(`done: ${inserted} inserted, ${skipped} skipped${APPLY ? '' : ' (dry-run — pass --apply to insert)'}`)
