import { describe, it, expect, vi } from 'vitest';
import { fetchProviderUsage } from '../provider-usage';

const window = { start: new Date('2026-12-22T00:00:00.000Z'), end: new Date('2026-12-23T00:00:00.000Z') };

const answer = (body: unknown, status = 200) =>
  vi.fn<typeof fetch>(async () => new Response(JSON.stringify(body), { status }));

const read = (fetchImpl: typeof fetch) =>
  fetchProviderUsage({ token: 'tok', baseUrl: 'https://api.sprites.dev', fetchImpl }, window);

const bucket = (sprite_ref: string, cpu_time_sec: number, reserved_memory_byte_sec: number) => ({
  sprite_ref,
  cpu_time_sec,
  reserved_memory_byte_sec,
});

describe('fetchProviderUsage', () => {
  it('asks for the window per machine with the bearer token', async () => {
    const fetchImpl = answer({ partial: false, usage: [] });

    await read(fetchImpl);

    const [url, init] = fetchImpl.mock.calls[0]!;
    const asked = new URL(String(url));
    expect(asked.origin + asked.pathname).toBe('https://api.sprites.dev/v1/usage');
    expect(Object.fromEntries(asked.searchParams)).toEqual({
      start: '2026-12-22T00:00:00.000Z',
      end: '2026-12-23T00:00:00.000Z',
      group_by: 'sprite',
    });
    expect(init?.headers).toMatchObject({ Authorization: 'Bearer tok' });
  });

  it('names machines without their reference prefix and adds up repeated ones', async () => {
    const fetchImpl = answer({
      partial: true,
      usage: [bucket('default/a', 1, 10), bucket('b', 2, 20), bucket('default/a', 3, 30)],
    });

    expect(await read(fetchImpl)).toEqual({
      outcome: 'ok',
      partial: true,
      machines: [
        { machine: 'a', cpuSeconds: 4, memoryByteSeconds: 40 },
        { machine: 'b', cpuSeconds: 2, memoryByteSeconds: 20 },
      ],
    });
  });

  it.each([401, 403])('reports a %i as refused', async (status) => {
    expect(await read(answer({ error: 'nope' }, status))).toEqual({ outcome: 'refused', status });
  });

  it.each([422, 429, 503])('reports a %i as unavailable', async (status) => {
    expect(await read(answer({ error: 'nope' }, status))).toEqual({ outcome: 'unavailable', status });
  });

  it('reports a body it does not recognise as unavailable, never as zero usage', async () => {
    expect(await read(answer({ partial: false, usage: [{ cpu_time_sec: 1 }] }))).toEqual({
      outcome: 'unavailable',
      status: 200,
    });
  });

  it('reports an incomplete record with nothing in it as unavailable, and a complete one as no usage', async () => {
    expect(await read(answer({ partial: true, usage: [] }))).toEqual({ outcome: 'unavailable', status: 200 });
    expect(await read(answer({ partial: false, usage: [] }))).toEqual({ outcome: 'ok', partial: false, machines: [] });
  });

  it('reports a network failure as unavailable', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => {
      throw new Error('socket closed');
    });
    expect(await read(fetchImpl)).toEqual({ outcome: 'unavailable', status: null });
  });
});
