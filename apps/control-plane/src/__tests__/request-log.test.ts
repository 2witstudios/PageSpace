import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApp } from '../app'

describe('the log', () => {
  afterEach(() => { vi.restoreAllMocks() })

  it('should shorten addresses, keep what else a line says, and leave the routing alone', async () => {
    const lines: string[] = []
    vi.spyOn(process.stdout, 'write').mockImplementation((line) => { lines.push(String(line)); return true })
    const app = createApp({ logger: true })

    const found = await app.inject({ method: 'GET', url: '/api/health' })
    await app.inject({ method: 'GET', url: '/nowhere?note=abc123' })
    const cause = new Error('no route to /s/abc123')
    app.log.error({ err: Object.assign(new Error('GET /a?note=abc123 failed', { cause }), { step: 'start' }) }, 'at /s/abc123')
    vi.restoreAllMocks()

    const log = lines.join('')
    expect(found.statusCode).toBe(200)
    expect(log).toContain('"url":"/api/health"')
    expect(log).toContain('/nowhere')
    expect(log).toContain('no route to /s/[token]')
    expect(log).toContain('"step":"start"')
    expect(log).not.toContain('abc123')
  })
})
