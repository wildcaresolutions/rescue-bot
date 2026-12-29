#!/usr/bin/env node
/**
 * Update WildCare's courtyard/volunteer facts without replacing any other
 * tenant configuration. Dry-run by default; an actual write requires:
 *
 *   npx tsx workers/scripts/update-wildcare-front-desk.mjs --env=test --apply
 *
 * TEST_D1_DATABASE_ID is required for --env=test. Production uses the known
 * wildcare-db id, but still requires the explicit --env=production --apply.
 */
import { readFileSync, existsSync } from 'fs'
import { join, dirname } from 'path'
import { fileURLToPath } from 'url'
import { compileInstruction } from '../src/lib/compile-instruction.ts'

const __dirname = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = join(__dirname, '..', '..')
const PROD_DB_ID = '9e55c689-3f28-4dda-9b0b-07ec99fe3c41'
const TENANT_ID = 'wc-0001-wildcare-0001'
const YOUTH_APPLICATION_URL = 'https://docs.google.com/forms/d/e/1FAIpQLSfeUEaOqbZO9QWKXfi7sBDx9mKmhNsIgvJST9A9B17pRgOlrw/viewform'
const VISIT_URL = 'https://discoverwildcare.org/plan-a-visit/'
const VOLUNTEER_URL = 'https://discoverwildcare.org/volunteer/'
const YOUTH_URL = 'https://discoverwildcare.org/student-volunteers/'

function loadEnv() {
  const envPath = join(REPO_ROOT, '.env')
  if (!existsSync(envPath)) return
  for (const line of readFileSync(envPath, 'utf8').split('\n')) {
    const match = line.match(/^([A-Z_][A-Z0-9_]*)=(.*)$/)
    if (match && !process.env[match[1]]) process.env[match[1]] = match[2].replace(/^["']|["']$/g, '')
  }
}
loadEnv()

const envArg = process.argv.findIndex(arg => arg === '--env' || arg.startsWith('--env='))
const environment = envArg >= 0
  ? (process.argv[envArg].startsWith('--env=') ? process.argv[envArg].slice('--env='.length) : process.argv[envArg + 1])
  : ''
const apply = process.argv.includes('--apply')
if (!['test', 'production'].includes(environment)) {
  throw new Error('Choose an explicit environment: --env=test or --env=production')
}
const accountId = process.env.CLOUDFLARE_ACCOUNT_ID || process.env.ACCOUNT_ID || 'c6e2a7b5499ec794272783240727d65b'
const databaseId = environment === 'production' ? PROD_DB_ID : process.env.TEST_D1_DATABASE_ID
const token = process.env.CLOUDFLARE_API_TOKEN
if (!databaseId) throw new Error('TEST_D1_DATABASE_ID is required for --env=test')
if (!token) throw new Error('CLOUDFLARE_API_TOKEN required')

async function d1(sql, params = []) {
  const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${accountId}/d1/database/${databaseId}/query`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ sql, params }),
  })
  const data = await response.json()
  if (!response.ok || !data.success) throw new Error(`D1: ${JSON.stringify(data.errors ?? data)}`)
  return data.result?.[0]?.results ?? []
}

const rows = await d1('SELECT * FROM tenants WHERE id = ?', [TENANT_ID])
if (rows.length !== 1 || rows[0].slug !== 'wildcare') throw new Error('Expected the WildCare tenant was not found')
const tenant = rows[0]
const orgConfig = tenant.org_config ? JSON.parse(tenant.org_config) : {}
const botOverrides = tenant.bot_overrides ? JSON.parse(tenant.bot_overrides) : {}
const existingFaq = Array.isArray(orgConfig.faq) ? orgConfig.faq : []
const questions = [
  'How much does it cost to visit the Wildlife Ambassador Courtyard?',
  'How do I volunteer?',
  'Where is the youth volunteer application?',
]
const faqByQuestion = new Map(existingFaq.filter(entry => entry?.question).map(entry => [entry.question, entry]))
faqByQuestion.set(questions[0], {
  question: questions[0],
  answer: `General public admission is free ($0), and reservations are not required for a regular courtyard visit. Plan a visit: ${VISIT_URL}`,
})
faqByQuestion.set(questions[1], {
  question: questions[1],
  answer: `Start at ${VOLUNTEER_URL}. For youth hospital volunteering, the direct 2026 application is ${YOUTH_APPLICATION_URL}. The 2026 application is closed and not accepting responses; check back in early 2027. Program details: ${YOUTH_URL}`,
})
faqByQuestion.set(questions[2], {
  question: questions[2],
  answer: `The direct 2026 Youth Wildlife Hospital Volunteer application is ${YOUTH_APPLICATION_URL}. It is closed and not accepting responses; check back in early 2027. Program details: ${YOUTH_URL}`,
})
const nextOrgConfig = { ...orgConfig, faq: [...faqByQuestion.values()] }

const oldPriceRule = 'Do not quote an admission price — for cost or booking questions, direct the caller to the front desk at (415) 456-7283 or https://discoverwildcare.org/plan-a-visit/'
const nextPriceRule = `General public courtyard admission is FREE ($0); reservations are not required for regular visits. Plan a visit: ${VISIT_URL}`
const oldVolunteerRule = '- Volunteering: we rely on volunteers across the hospital, patient intake, courtyard docent, ambassador care, nature guide, and youth roles. Current opportunities and signup: https://discoverwildcare.org/volunteer/'
const nextVolunteerRule = `- Volunteering: current opportunities and signup: ${VOLUNTEER_URL}. Include this page for general volunteer questions.\n- Youth Wildlife Hospital volunteering: program details ${YOUTH_URL}. Direct 2026 application ${YOUTH_APPLICATION_URL}. Include the direct application URL for general volunteer questions too, so youth applicants can find it consistently. The 2026 application is CLOSED and not accepting responses; check back in early 2027. Always state that status with the link.`

let houseRules = tenant.house_rules || ''
houseRules = houseRules.replace(oldPriceRule, nextPriceRule)
houseRules = houseRules.replace(oldVolunteerRule, nextVolunteerRule)
if (!houseRules.includes(nextPriceRule)) {
  houseRules += `\n\n## Courtyard admission\n${nextPriceRule}\n`
}
if (!houseRules.includes(YOUTH_APPLICATION_URL)) {
  houseRules += `\n\n## Volunteering and youth applications\n${nextVolunteerRule}\n`
}
houseRules = houseRules.trim()

const customInstruction = tenant.custom_instruction_locked === 1
  ? tenant.custom_instruction
  : compileInstruction(tenant, nextOrgConfig, botOverrides).trim()

console.log(`=== WildCare front-desk content (${environment}, ${apply ? 'APPLY' : 'DRY-RUN'}) ===`)
console.log(`FAQ entries before/after: ${existingFaq.length} / ${nextOrgConfig.faq.length}`)
console.log(`house_rules length before/after: ${(tenant.house_rules || '').length} / ${houseRules.length}`)
console.log(`custom_instruction locked: ${tenant.custom_instruction_locked === 1}`)
console.log(`Courtyard answer: ${faqByQuestion.get(questions[0]).answer}`)
console.log(`Youth application: ${YOUTH_APPLICATION_URL} (2026 closed; check early 2027)`)

if (!apply) {
  console.log('No writes performed. Re-run with --apply to update this environment.')
  process.exit(0)
}
if (tenant.draft_config) {
  throw new Error('An unpublished tenant draft exists. Publish or discard it before applying this content update.')
}

await d1(
  `UPDATE tenants
   SET org_config = ?, house_rules = ?, custom_instruction = ?, updated_at = datetime('now')
   WHERE id = ?`,
  [JSON.stringify(nextOrgConfig), houseRules, customInstruction, TENANT_ID],
)
const verify = await d1(
  `SELECT json_array_length(json_extract(org_config, '$.faq')) AS faq_count,
          instr(house_rules, ?) AS has_application,
          instr(house_rules, 'General public courtyard admission is FREE') AS has_free_admission
   FROM tenants WHERE id = ?`,
  [YOUTH_APPLICATION_URL, TENANT_ID],
)
if ((verify[0]?.faq_count ?? 0) < 3 || !verify[0]?.has_application || !verify[0]?.has_free_admission) {
  throw new Error(`Post-update verification failed: ${JSON.stringify(verify[0])}`)
}
console.log('✓ Updated and verified WildCare front-desk content')
