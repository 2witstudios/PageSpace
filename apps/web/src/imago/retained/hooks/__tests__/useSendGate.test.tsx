// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import { SWRConfig } from 'swr';
import type { ReactNode } from 'react';

const api = vi.hoisted(() => ({ fetchWithAuth: vi.fn(), put: vi.fn() }));
const handlers = vi.hoisted(() => new Map<string, () => void>());
vi.mock('@/lib/auth/auth-fetch', () => api);
vi.mock('@/imago/retained/stores/useSocketStore', () => ({
  useSocketStore: (select: (state: { socket: unknown }) => unknown) => select({
    socket: { on: (event: string, handler: () => void) => { handlers.set(event, handler); }, off: () => undefined },
  }),
}));
import { SPEND_PREFERENCES_EVENT, useConversationSpend } from '../useConversationSpend';
import { useSendGate } from '../useSendGate';

const paused = { kind: 'refuse', source: 'drive_wallet', reason: 'source_paused', options: [] };
const own = { kind: 'spend', source: 'own_credits', walletId: 'w-own', fallbackApplied: false, fallbackFrom: null };
const spend = (resolved: unknown) => ({ conversationId: 'c1', driveId: 'd1', chosenWalletId: null, options: [], resolved });
const wrapper = ({ children }: { children: ReactNode }) => <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>{children}</SWRConfig>;
const useGate = () => {
  const preview = useConversationSpend('c1', { driveId: 'd1', isGlobal: false });
  return { preview, gate: useSendGate('c1', preview) };
};
let reads: ((resolved: unknown) => void)[];

beforeEach(() => {
  handlers.clear();
  reads = [];
  api.put.mockReset();
  api.fetchWithAuth.mockReset().mockImplementation(() => new Promise<Response>(resolve => { reads.push(resolved => resolve(Response.json(spend(resolved)))); }));
});

/** A paused source on screen, then a new read started by a preference event. */
async function readAgain() {
  const { result } = renderHook(useGate, { wrapper });
  await waitFor(() => expect(reads).toHaveLength(1));
  expect(result.current.gate).toEqual({ sendDisabled: true, isFindingPayer: true, sendWaits: false, payer: null, sendRefused: false });
  await act(async () => reads[0](paused));
  await waitFor(() => expect(result.current.gate).toMatchObject({ sendDisabled: false, sendWaits: false, sendRefused: true }));
  return result;
}
const event = () => act(async () => handlers.get(SPEND_PREFERENCES_EVENT)?.());

describe('useSendGate', () => {
  it('stops finding when the first read fails', async () => {
    api.fetchWithAuth.mockResolvedValue(new Response('{}', { status: 503 }));
    const { result } = renderHook(useGate, { wrapper });
    expect(result.current.gate.isFindingPayer).toBe(true);
    await waitFor(() => expect(result.current.gate).toMatchObject({ sendDisabled: true, isFindingPayer: false, sendWaits: false }));
  });

  it('counts a source the person just chose as shown, so a send during the re-check it causes is not dropped', async () => {
    const result = await readAgain();
    api.put.mockResolvedValue(spend(own));
    await act(async () => { await result.current.preview.choose('w-own'); });
    await event();
    await waitFor(() => expect(result.current.gate.sendWaits).toBe(true));
    const waiting = result.current.gate.payer;
    await act(async () => reads[1](own));
    await waitFor(() => expect(result.current.gate.sendWaits).toBe(false));
    expect(result.current.gate.payer).toBe(waiting);
  });

  it('counts the choice when the re-check had already started before the choice was answered', async () => {
    const result = await readAgain();
    const old = result.current.gate.payer;
    let answer!: (value: unknown) => void;
    api.put.mockReturnValue(new Promise(resolve => { answer = resolve; }));
    let choice!: Promise<void>;
    act(() => { choice = result.current.preview.choose('w-own'); });
    await event();
    await waitFor(() => expect(result.current.gate).toMatchObject({ sendWaits: true, payer: old }));
    await act(async () => { answer(spend(own)); await choice; });
    expect(result.current.gate.payer).not.toBe(old);
    expect(result.current.gate.payer).toContain('w-own');
  });

  it('names a new payer after a change made elsewhere, which drops a waiting send', async () => {
    const result = await readAgain();
    await event();
    await waitFor(() => expect(result.current.gate.sendWaits).toBe(true));
    const waiting = result.current.gate.payer;
    await act(async () => reads[1](own));
    await waitFor(() => expect(result.current.gate.sendWaits).toBe(false));
    expect(result.current.gate.payer).not.toBe(waiting);
  });
});
