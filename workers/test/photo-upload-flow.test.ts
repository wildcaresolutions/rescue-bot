import { describe, expect, it } from 'vitest'
import { Hono } from 'hono'
import chat from '../src/routes/chat'
import type { Env, Tenant, Variables } from '../src/lib/types'

const TENANT: Tenant = {
  id: 'tenant-1', slug: 'wildcare', name: 'WildCare', phone: null, url: null, email: null,
  location_county: null, location_state: null, location_service_area: null,
  color_primary: '', color_secondary: '', color_accent: '', logo_r2_key: null,
  custom_instruction: null, password_hash: '', widget_theme: null, widget_custom_css: null,
  widget_published_at: null, org_config: null, bot_overrides: null, admin_token_hash: null,
  onboarded: 1, report_recipients: null, daily_reports_enabled: 0, house_rules: null,
  custom_instruction_locked: 0, custom_instruction_locked_at: null,
  custom_instruction_locked_pending_review: null,
  feature_flags: '{"photo_uploads_enabled":true}', draft_config: null, draft_updated_at: null,
  created_at: '', updated_at: '',
}

class PhotoDb {
  tokens = new Map<string, string>()
  photos: Array<{ sessionId: string; tenantId: string; key: string; uploadedAt: number }> = []

  prepare(sql: string) {
    let binds: unknown[] = []
    const statement = {
      bind(...args: unknown[]) { binds = args; return statement },
      run: async () => {
        if (sql.includes('INSERT INTO citizen_session_tokens')) {
          this.tokens.set(`${binds[1]}:${binds[0]}`, String(binds[2]))
        }
        if (sql.includes('INSERT INTO photos')) {
          this.photos.push({
            sessionId: String(binds[1]), tenantId: String(binds[2]), key: String(binds[3]), uploadedAt: Number(binds[6]),
          })
        }
        return { success: true, meta: { changes: 1 } }
      },
      first: async <T,>(): Promise<T | null> => {
        if (sql.includes('SELECT token, expires_at FROM citizen_session_tokens')) {
          const token = this.tokens.get(`${binds[1]}:${binds[0]}`)
          return (token ? { token, expires_at: Date.now() + 60_000 } : null) as T | null
        }
        if (sql.includes('COALESCE(SUM(CASE WHEN kind = ?')) return { n: 0 } as T
        return null
      },
      all: async <T,>() => ({ results: [] as T[] }),
    }
    return statement
  }
}

function makeApp() {
  const app = new Hono<{ Bindings: Env; Variables: Variables }>()
  app.use('*', async (c, next) => { c.set('tenant', TENANT); await next() })
  app.route('/', chat)
  return app
}

function makeEnv(db: PhotoDb, objects: Map<string, Uint8Array>): Env {
  return {
    DB: db as unknown as D1Database,
    SIGNING_SECRET: 'test-secret',
    ENVIRONMENT: 'test',
    DEV_AUTH_BYPASS: '',
    MEDIA_BUCKET: {
      put: async (key: string, body: ReadableStream) => {
        objects.set(key, new Uint8Array(await new Response(body).arrayBuffer()))
        return { key }
      },
      delete: async () => ({}),
    },
  } as unknown as Env
}

function ctx(): ExecutionContext {
  return { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext
}

describe('photo upload write path', () => {
  it('refreshes auth for the same session and writes multipart bytes to R2 + D1', async () => {
    const db = new PhotoDb()
    const objects = new Map<string, Uint8Array>()
    const app = makeApp()
    const env = makeEnv(db, objects)

    const created = await app.request('http://localhost/api/sessions', { method: 'POST', body: '{}' }, env, ctx())
    expect(created.status).toBe(200)
    const session = await created.json() as { id: string; session_token: string }
    expect(session.session_token).toBeTruthy()

    const refreshed = await app.request(`http://localhost/api/sessions/${session.id}/photo-token`, {
      method: 'POST', body: '{}',
    }, env, ctx())
    expect(refreshed.status).toBe(200)
    const refreshedBody = await refreshed.json() as { session_token: string }
    expect(db.tokens.get(`tenant-1:${session.id}`)).toBe(refreshedBody.session_token)

    const form = new FormData()
    form.set('kind', 'image')
    form.set('photo', new File([Uint8Array.from([0xff, 0xd8, 0xff, 0xdb, 0x00])], 'photo.jpg', { type: 'image/jpeg' }))
    const uploaded = await app.request(`http://localhost/api/sessions/${session.id}/photo`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${refreshedBody.session_token}` },
      body: form,
    }, env, ctx())
    expect(uploaded.status).toBe(200)
    const body = await uploaded.json() as { photo_id: string }

    expect(db.photos).toHaveLength(1)
    expect(db.photos[0].sessionId).toBe(session.id)
    expect(db.photos[0].tenantId).toBe('tenant-1')
    expect(db.photos[0].key).toBe(`citizen/tenant-1/${session.id}/${body.photo_id}.jpg`)
    expect(db.photos[0].uploadedAt).toBeGreaterThan(0)
    expect(objects.get(db.photos[0].key)).toEqual(Uint8Array.from([0xff, 0xd8, 0xff, 0xdb, 0x00]))
  })
})
