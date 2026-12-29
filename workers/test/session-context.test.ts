import { describe, expect, it } from 'vitest'
import {
  captureSessionLocation,
  readSessionLocation,
  requestLocationHint,
  sessionLocationContext,
} from '../src/lib/session-context'

function requestWithCf(cf: Record<string, unknown>): Request {
  const request = new Request('https://wildcare.wildcaresolutions.org/api/sessions')
  Object.defineProperty(request, 'cf', { value: cf })
  return request
}

class ContextDb {
  writes: Array<{ sql: string; binds: unknown[] }> = []
  storedHint: string | null = null

  prepare(sql: string) {
    let binds: unknown[] = []
    const statement = {
      bind(...args: unknown[]) { binds = args; return statement },
      run: async () => {
        this.writes.push({ sql, binds })
        if (sql.includes('INSERT INTO citizen_session_context')) this.storedHint = binds[2] as string
        return { success: true, meta: { changes: 1 } }
      },
      first: async <T,>(): Promise<T | null> => {
        if (sql.includes('SELECT location_hint FROM citizen_session_context')) {
          return (this.storedHint ? { location_hint: this.storedHint } : null) as T | null
        }
        return null
      },
    }
    return statement
  }
}

describe('session location context', () => {
  it('captures Cloudflare city/region/country as an approximate hint', () => {
    const request = requestWithCf({ city: 'Berkeley', region: 'California', country: 'US' })
    expect(requestLocationHint(request)).toBe('Berkeley, California, US')
  })

  it('handles missing metadata and strips control characters', () => {
    expect(requestLocationHint(new Request('https://example.org'))).toBeNull()
    const request = requestWithCf({ city: '  San\nRafael  ', region: null, country: 'US' })
    expect(requestLocationHint(request)).toBe('San Rafael, US')
  })

  it('stores and reloads hints without adding messages to the session', async () => {
    const db = new ContextDb()
    await captureSessionLocation(db as unknown as D1Database, 'session-1', 'tenant-1', 'Berkeley, California, US')
    expect(db.storedHint).toBe('Berkeley, California, US')
    expect(db.writes[0].sql).toContain('ON CONFLICT(session_id) DO UPDATE')
    await expect(readSessionLocation(db as unknown as D1Database, 'session-1', 'tenant-1')).resolves.toBe('Berkeley, California, US')
  })

  it('marks network location as unverified and subordinate to caller statements', () => {
    const context = sessionLocationContext('Berkeley, California, US')
    expect(context).toContain('Berkeley, California, US')
    expect(context).toMatch(/NOT confirmation/i)
    expect(context).toContain("The caller's own explicit location always wins")
    expect(context).toContain('After giving immediate safety guidance')
    expect(sessionLocationContext(null)).toBe('')
  })
})
