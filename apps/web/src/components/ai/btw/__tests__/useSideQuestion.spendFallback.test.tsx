import { beforeEach, describe, it, expect, vi } from 'vitest';
import { renderHook, act, waitFor, render, screen, fireEvent } from '@testing-library/react';
import * as classicHook from '../useSideQuestion';
import * as classicCard from '../SideQuestionCard';
import * as imagoHook from '@/imago/retained/components/ai/btw/useSideQuestion';
import * as imagoCard from '@/imago/retained/components/ai/btw/SideQuestionCard';

const fetchMock = vi.hoisted(() => vi.fn());
vi.mock('@/lib/auth/auth-fetch', () => ({ fetchWithAuth: fetchMock }));
vi.mock('@/lib/ai/shared', () => ({ useStreamingRegistration: vi.fn() }));
vi.mock('@/imago/retained/lib/ai/shared', () => ({ useStreamingRegistration: vi.fn() }));
const spending = vi.hoisted(() => ({ choose: vi.fn(async () => {}), spend: null as unknown }));
vi.mock('@/hooks/useConversationSpend', () => ({ useConversationSpend: () => ({ ...spending, canChoose: true }) }));
vi.mock('@/imago/retained/hooks/useConversationSpend', () => ({ useConversationSpend: () => ({ ...spending, canChoose: true }) }));
vi.mock('@/hooks/useDriveWallet', () => ({ useDriveWallet: () => ({ wallet: null }) }));
vi.mock('@/imago/retained/hooks/useDriveWallet', () => ({ useDriveWallet: () => ({ wallet: null }) }));

const answer = (headers: Record<string, string>) => {
  let sent = false;
  return {
    ok: true,
    headers: new Headers(headers),
    body: {
      getReader: () => ({
        read: async () => (sent ? { done: true, value: undefined } : ((sent = true), { done: false, value: new TextEncoder().encode('Because.') })),
      }),
    },
  };
};

const COPIES = [
  ['classic', classicHook.useSideQuestion, classicCard.SideQuestionCard],
  ['Imago', imagoHook.useSideQuestion, imagoCard.SideQuestionCard],
] as const;

beforeEach(() => {
  vi.clearAllMocks();
  spending.spend = null;
});

describe.each(COPIES)('a side question that fell back to another source, in %s', (_name, useSideQuestion, SideQuestionCard) => {
  it('SPEND-4 (partial) UI-8 (partial) the /btw side question (a non-chat surface) reads the X-Spend-Fallback-* headers and shows the notice on the card', async () => {
    fetchMock.mockResolvedValue(answer({ 'X-Spend-Fallback-From': 'drive_wallet', 'X-Spend-Fallback-To': 'own_credits', 'X-Spend-Fallback-Wallet': 'w-me' }));
    const { result } = renderHook(() => useSideQuestion('conv-1'));
    await act(async () => {
      await result.current.ask('Why?');
    });
    await waitFor(() => expect(result.current.state?.loading).toBe(false));
    expect(result.current.state?.spendFallback).toEqual({ from: 'drive_wallet', to: 'own_credits', walletId: 'w-me' });

    const state = result.current.state;
    if (!state) throw new Error('no state');
    render(<SideQuestionCard state={state} onDismiss={() => {}} />);
    expect(screen.getByText("Used your own credits because the drive wallet couldn't cover this.")).toBeTruthy();
  });

  it('SPEND-4 (partial) an answer that spent the chosen source carries no notice', async () => {
    fetchMock.mockResolvedValue(answer({}));
    const { result } = renderHook(() => useSideQuestion('conv-1'));
    await act(async () => {
      await result.current.ask('Why?');
    });
    await waitFor(() => expect(result.current.state?.loading).toBe(false));
    expect(result.current.state?.spendFallback).toBeNull();
  });
});

describe.each(COPIES)('a side question the server refused, in %s', (_name, useSideQuestion, SideQuestionCard) => {
  const askAndShow = async (status: number, body: unknown) => {
    fetchMock.mockResolvedValue(new Response(typeof body === 'string' ? body : JSON.stringify(body), { status }));
    const { result } = renderHook(() => useSideQuestion('conv-1'));
    await act(async () => { await result.current.ask('Why?'); });
    const state = result.current.state;
    if (!state) throw new Error('no state');
    expect(state.loading).toBe(false);
    render(<SideQuestionCard state={state} onDismiss={() => {}} />);
  };

  it('says that the drive wallet is empty and offers the other sources', async () => {
    const choice = { source: 'own_credits', walletId: 'w-me', label: 'Your credits', orgName: null, remainingCredits: 10 };
    spending.spend = { driveId: 'd1', options: [{ ...choice, source: 'drive_wallet', walletId: 'w-drive', label: 'Drive wallet' }, choice] };
    await askAndShow(402, { error: 'spend_source_refused', message: 'no', source: 'drive_wallet', refusalReason: 'source_empty', options: ['own_credits'] });
    expect(screen.getByTestId('spend-refusal-card').textContent).toMatch(/empty|run out|out of credits/i);
    expect(screen.queryByText('Side question failed')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Your credits' }));
    await waitFor(() => expect(spending.choose).toHaveBeenCalledWith('w-me'));
  });

  it.each([
    ['refused', async () => new Response('{}', { status: 402 }), 1],
    ['cut off before it got through', async () => { throw new TypeError('offline'); }, 1],
    ['answered', async () => answer({}), 0],
  ] as const)('gives a question that was %s back to be asked again: %#', async (_label, respond, times) => {
    fetchMock.mockImplementation(respond);
    const giveBack = vi.fn();
    const { result } = renderHook(() => useSideQuestion('conv-1'));
    await act(async () => { await result.current.ask('Why?', undefined, giveBack); });
    expect(giveBack).toHaveBeenCalledTimes(times);
  });

  it('gives nothing back once the card was dismissed or the chat was left', async () => {
    let refuse = (_: Response) => {};
    fetchMock.mockImplementation(() => new Promise<Response>((resolve) => { refuse = resolve; }));
    const giveBack = vi.fn();
    const { result } = renderHook(() => useSideQuestion('conv-1'));
    let asked = Promise.resolve();
    act(() => { asked = result.current.ask('Why?', undefined, giveBack); });
    act(() => result.current.dismiss());
    await act(async () => { refuse(new Response('{}', { status: 402 })); await asked; });
    expect(giveBack).not.toHaveBeenCalled();
  });

  it('says that the person has reached their daily limit', async () => {
    await askAndShow(429, { error: 'daily_cap_exceeded', message: "You've reached your daily AI usage limit. Try again tomorrow." });
    expect(screen.getByRole('status').textContent).toContain("You've reached your daily AI usage limit. Try again tomorrow.");
  });

  it.each([[500, { error: 'secret detail' }], [502, '<html>bad gateway</html>']])('says only that it failed for a %i it cannot explain', async (status, body) => {
    await askAndShow(status, body);
    expect(screen.getByText('Side question failed')).toBeTruthy();
  });
});
