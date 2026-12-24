import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApp } from '../app'

describe('the request log', () => {
  afterEach(() => { vi.restoreAllMocks() })

  it('should shorten addresses and leave the routing alone', async () => {
    const lines: string[] = []
    const app = createApp({ logger: true })
    // Fastify logs through pino, which writes to its own stream.
    const stream = Object.getOwnPropertySymbols(app.log)
      .map((key) => (app.log as unknown as Record<symbol, unknown>)[key])
      .find((value): value is { write: (line: string) => boolean } => typeof (value as { write?: unknown } | null)?.write === 'function')
    if (!stream) throw new Error('no log stream')
    vi.spyOn(stream, 'write').mockImplementation((line) => { lines.push(line); return true })

    const found = await app.inject({ method: 'GET', url: '/api/health' })
    await app.inject({ method: 'GET', url: '/nowhere?note=abc123' })

    const log = lines.join('')
    expect(found.statusCode).toBe(200)
    expect(log).toContain('"url":"/api/health"')
    expect(log).toContain('/nowhere')
    expect(log).not.toContain('abc123')
  })
})
