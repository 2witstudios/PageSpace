import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import type { SurfaceChoice, SurfaceDecision } from '@pagespace/lib/billing/spend-surface';
import type { ConversationSpend } from '@/hooks/useConversationSpend';

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock('sonner', () => ({ toast }));

const spendState = vi.hoisted(() => ({
  spend: null as ConversationSpend | null,
  isPending: false,
  error: undefined as unknown,
  refresh: vi.fn(async () => undefined),
  choose: vi.fn(async () => undefined),
}));
vi.mock('@/hooks/useConversationSpend', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/hooks/useConversationSpend')>();
  return {
    ...actual,
    useConversationSpend: () => ({ spend: spendState.spend, canChoose: spendState.spend?.canChoose !== false, isPending: spendState.isPending, error: spendState.error, isLoading: false, refresh: spendState.refresh, choose: spendState.choose }),
  };
});
vi.mock('@/hooks/useDriveWallet', () => ({
  useDriveWallet: () => ({ wallet: { myCap: { dailyRemainingCents: 0, monthlyRemainingCents: 400 } } }),
}));
vi.mock('@/components/billing/CreditBalance', () => ({ CreditBalance: () => <div data-testid="personal-credit-chip" /> }));
vi.mock('@/components/billing/BuyCreditsButton', () => ({ BuyCreditsButton: () => <button type="button">Buy credits</button> }));

import { SpendSourcePopover } from '../SpendSourcePopover';
import { SpendRefusalCardView, SpendRefusalCard } from '../SpendRefusalCard';
import { ComposerSpendStrip } from '../ComposerSpendStrip';
import { SpendFallbackNotice } from '@/components/messages/SpendFallbackNotice';
import { SpendSurfaceProvider } from '../SpendSurface';
import { AiBalanceWidget } from '@/components/billing/AiBalanceWidget';
import { useSpendContextStore } from '@/stores/useSpendContextStore';
import { ChatErrorBanner } from '@/components/ai/shared/chat/ChatErrorBanner';
import { AutomationSkippedBadge, AutomationSpendLine } from '../AutomationSpendState';
import { TooltipProvider } from '@/components/ui/tooltip';

const product: SurfaceChoice = { source: 'drive_wallet', walletId: 'w-product', label: 'Product wallet', driveName: 'Product', orgName: 'Northwind Labs', remainingCents: 192, remainingCredits: '192' };
const seat: SurfaceChoice = { source: 'seat_allowance', walletId: 'w-pool', label: 'Northwind Labs seat', driveName: 'Product', orgName: 'Northwind Labs', remainingCents: 54, remainingCredits: '54' };
const own: SurfaceChoice = { source: 'own_credits', walletId: 'w-me', label: 'Your credits', driveName: null, orgName: null, remainingCents: 148200, remainingCredits: '1,482' };
const spends = (choice: SurfaceChoice): SurfaceDecision => ({ kind: 'spend', source: choice.source, walletId: choice.walletId, fallbackApplied: false, fallbackFrom: null });
const conversation = (options: SurfaceChoice[], resolved: SurfaceDecision): ConversationSpend => ({ conversationId: 'c1', driveId: 'd-product', chosenWalletId: null, options, resolved });

beforeEach(() => {
  spendState.spend = null;
  spendState.isPending = false;
  spendState.error = undefined;
  spendState.refresh.mockClear();
  spendState.choose.mockClear();
  toast.success.mockClear();
  toast.error.mockClear();
  useSpendContextStore.setState({ entries: [], active: null });
});

describe('JOURNEYS-2: an unresolved source preview is state the sender sees', () => {
  const context = { conversationId: 'c1', driveId: 'd-product', isGlobal: false };

  it('a failed preview names the pause and offers the retry; the retry re-reads', () => {
    spendState.error = new Error('503');
    render(<ComposerSpendStrip {...context} hasMessages={false} sendPausedBySpend />);
    expect(screen.getByTestId('composer-spend-strip-error').textContent).toContain('sending is paused');
    fireEvent.click(screen.getByTestId('composer-spend-retry'));
    expect(spendState.refresh).toHaveBeenCalled();
  });

  it('a still-resolving preview says so instead of silently hiding the disclosure', () => {
    spendState.isPending = true;
    render(<ComposerSpendStrip {...context} hasMessages={false} />);
    expect(screen.getByTestId('composer-spend-strip-pending').textContent).toContain('Resolving who pays');
  });

  it('no drive context (one source): nothing to disclose, no strip', () => {
    spendState.error = new Error('503');
    render(<ComposerSpendStrip conversationId="c1" driveId={null} isGlobal={false} hasMessages={false} />);
    expect(screen.queryByTestId('composer-spend-strip-error')).toBeNull();
  });
});

describe('SpendSourcePopover: the header chip', () => {
  it('UI-8 (partial) the chip is one short token: the kind icon and a count, no wallet name, and bounded so the header never widens at lg', () => {
    render(
      <SpendSourcePopover
        chip={{ source: 'drive_wallet', text: '192 credits', tone: 'normal', ariaLabel: 'Spending from Product wallet: 192 credits' }}
        options={[product, seat, own]}
        selectedWalletId="w-product"
        driveName="Product"
        open={false}
        onOpenChange={() => {}}
        onChoose={async () => {}}
      />,
    );
    const chip = screen.getByTestId('spend-source-chip');
    expect(chip.textContent).toBe('192 credits');
    expect(chip.textContent).not.toContain('Product');
    // Below sm the count is hidden and the chip is the icon alone: still one token, still reachable (SPEND-2 on phones).
    expect(chip.className).toContain('inline-flex');
    expect(chip.className).not.toMatch(/(^|\s)hidden(\s|$)/);
    expect(screen.getByTestId('spend-source-chip-text').className).toMatch(/\bhidden\b.*\bsm:inline\b/);
    expect(chip.className).toMatch(/max-w-\[8\.5rem\]/);
    expect(chip.className).toContain('shrink-0');
    expect(chip.className).toContain('whitespace-nowrap');
    expect(chip.getAttribute('aria-label')).toBe('Spending from Product wallet: 192 credits');
  });

  it('SPEND-3 (partial) picking another source in the popover switches this conversation and closes it', async () => {
    const onChoose = vi.fn(async () => {});
    const onOpenChange = vi.fn();
    render(
      <SpendSourcePopover
        chip={{ source: 'drive_wallet', text: '192 credits', tone: 'normal', ariaLabel: 'x' }}
        options={[product, seat, own]}
        selectedWalletId="w-product"
        driveName="Product"
        open
        onOpenChange={onOpenChange}
        onChoose={onChoose}
      />,
    );
    expect(screen.getByRole('radio', { name: /Product wallet/ }).getAttribute('aria-checked')).toBe('true');
    expect(screen.getByText('Funded by Northwind Labs')).toBeTruthy();
    expect(screen.getByText('54 credits left')).toBeTruthy();
    fireEvent.click(screen.getByRole('radio', { name: /Northwind Labs seat/ }));
    await waitFor(() => expect(onChoose).toHaveBeenCalledWith('w-pool'));
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
  });

  it('SPEND-3 (partial) a refused switch shows the API code\'s copy and keeps the popover open', async () => {
    const { ApiRequestError } = await import('@/lib/auth/auth-fetch');
    const onChoose = vi.fn(async () => { throw new ApiRequestError('nope', 400, { error: 'nope', code: 'wallet_not_available' }); });
    const onOpenChange = vi.fn();
    render(
      <SpendSourcePopover chip={{ source: 'drive_wallet', text: '192 credits', tone: 'normal', ariaLabel: 'x' }} options={[product, own]} selectedWalletId="w-product" driveName={null} open onOpenChange={onOpenChange} onChoose={onChoose} />,
    );
    fireEvent.click(screen.getByRole('radio', { name: /Your credits/ }));
    await waitFor(() => expect(toast.error).toHaveBeenCalled());
    expect(onOpenChange).not.toHaveBeenCalledWith(false);
  });
});

describe('AiBalanceWidget: which chip the header shows', () => {
  it('UI-8 (partial) the personal chip stays where the conversation in view has one source (SPEND-2 (partial), D20.8)', () => {
    useSpendContextStore.setState({ active: { conversationId: 'c1', driveId: 'd-product', isGlobal: false } });
    spendState.spend = conversation([own], spends(own));
    render(<AiBalanceWidget />);
    expect(screen.getByTestId('personal-credit-chip')).toBeTruthy();
    expect(screen.queryByTestId('spend-source-chip')).toBeNull();
  });

  it('UI-8 (partial) with more than one source the spending-from chip replaces it', () => {
    useSpendContextStore.setState({ active: { conversationId: 'c1', driveId: 'd-product', isGlobal: false } });
    spendState.spend = conversation([product, seat, own], spends(product));
    render(<AiBalanceWidget />);
    expect(screen.getByTestId('spend-source-chip').textContent).toBe('192 credits');
    expect(screen.queryByTestId('personal-credit-chip')).toBeNull();
  });

  it('UI-8 (partial) a paused drive wallet reads "Paused" on the chip', () => {
    useSpendContextStore.setState({ active: { conversationId: 'c1', driveId: 'd-product', isGlobal: false } });
    spendState.spend = conversation([product, seat, own], { kind: 'refuse', source: 'drive_wallet', reason: 'source_paused', options: [] });
    render(<AiBalanceWidget />);
    expect(screen.getByTestId('spend-source-chip').textContent).toBe('Paused');
  });
});

describe('SpendRefusalCard: the refusal card', () => {
  it('SPEND-4 (partial) names the empty source and who controls it, charges nothing, offers only the other sources, and has no ask for budget (D-OW-39)', () => {
    render(
      <SpendRefusalCardView
        refusal={{ source: 'drive_wallet', reason: 'source_empty', options: ['seat_allowance', 'own_credits'] }}
        choices={[product, seat, own]}
        myCap={null}
        now={new Date('2026-09-14T00:00:00Z')}
        onChoose={async () => {}}
      />,
    );
    expect(screen.getByText('Product wallet is empty for September')).toBeTruthy();
    expect(screen.getByText(/Nothing was charged\. The Northwind Labs Owner and Admins control this budget\./)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Northwind Labs seat · 54 credits' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Your credits' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Product wallet/ })).toBeNull();
    expect(screen.queryByText(/ask for budget/i)).toBeNull();
  });

  it('SPEND-4 (partial) choosing another source switches the conversation and never sends the message', async () => {
    const onChoose = vi.fn(async () => {});
    render(
      <SpendRefusalCardView refusal={{ source: 'drive_wallet', reason: 'source_paused', options: ['own_credits'] }} choices={[product, own]} myCap={null} onChoose={onChoose} />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Your credits' }));
    await waitFor(() => expect(onChoose).toHaveBeenCalledWith('w-me'));
    expect(toast.success).toHaveBeenCalledWith('This conversation now spends from Your credits. Send your message again.');
  });

  it('SPEND-4 (partial) the card never offers the source that was just refused, even when the payload lists it', () => {
    render(
      <SpendRefusalCardView refusal={{ source: 'drive_wallet', reason: 'source_empty', options: ['drive_wallet', 'own_credits'] }} choices={[product, own]} myCap={null} onChoose={async () => {}} />,
    );
    expect(screen.queryByRole('button', { name: /Product wallet/ })).toBeNull();
    expect(screen.getByRole('button', { name: 'Your credits' })).toBeTruthy();
  });

  it('WAL-7 (partial) a reached cap names the window that ran out (source_cap_reached)', () => {
    spendState.spend = conversation([product, seat, own], { kind: 'refuse', source: 'drive_wallet', reason: 'source_cap_reached', options: [] });
    render(
      <SpendSurfaceProvider conversationId="c1" driveId="d-product" isGlobal={false}>
        <SpendRefusalCard refusal={{ source: 'drive_wallet', reason: 'source_cap_reached', options: ['seat_allowance', 'own_credits'] }} />
      </SpendSurfaceProvider>,
    );
    expect(screen.getByText("You've reached your daily cap on Product wallet")).toBeTruthy();
  });

  it('SPEND-4 (partial) chosen_wallet_unavailable and guest_drive_wallet_off render their own copy', () => {
    const { rerender } = render(
      <SpendRefusalCardView refusal={{ source: null, reason: 'chosen_wallet_unavailable', options: ['own_credits'] }} choices={[product, own]} myCap={null} onChoose={async () => {}} />,
    );
    expect(screen.getByText('The source chosen for this conversation is no longer available')).toBeTruthy();
    rerender(<SpendRefusalCardView refusal={{ source: 'drive_wallet', reason: 'guest_drive_wallet_off', options: ['own_credits'] }} choices={[product, own]} myCap={null} onChoose={async () => {}} />);
    expect(screen.getByText("Guests can't spend from Product wallet")).toBeTruthy();
  });
});

describe('ComposerSpendStrip: the strip before the first message', () => {
  it('SPEND-2 (partial) names the source before the first message; its surface registers the conversation for the header chip', () => {
    spendState.spend = conversation([product, seat, own], spends(product));
    render(
      <SpendSurfaceProvider conversationId="c1" driveId="d-product" isGlobal={false}>
        <ComposerSpendStrip conversationId="c1" driveId="d-product" isGlobal={false} hasMessages={false} />
      </SpendSurfaceProvider>,
    );
    expect(screen.getByTestId('composer-spend-strip').textContent).toContain('Spending from Product wallet · 192 credits left');
    expect(useSpendContextStore.getState().active).toEqual({ conversationId: 'c1', driveId: 'd-product', isGlobal: false });
  });

  it('SPEND-4 (partial) when the chosen source is refused, the strip names it and what is wrong, and asks for a choice', () => {
    spendState.spend = conversation([product, seat, own], { kind: 'refuse', source: 'drive_wallet', reason: 'source_cap_reached', options: [] });
    render(<ComposerSpendStrip conversationId="c1" driveId="d-product" isGlobal={false} hasMessages={false} />);
    const strip = screen.getByTestId('composer-spend-strip');
    expect(strip.textContent).toContain('Product wallet: you reached your cap here · choose another source');
    expect(strip.textContent).not.toContain('Spending from');
    expect(screen.getByRole('button', { name: 'Choose' })).toBeTruthy();
  });

  it('SPEND-2 (partial) the strip is gone once the conversation has messages', () => {
    spendState.spend = conversation([product, seat, own], spends(product));
    render(<ComposerSpendStrip conversationId="c1" driveId="d-product" isGlobal={false} hasMessages />);
    expect(screen.queryByTestId('composer-spend-strip')).toBeNull();
  });
});

describe('the refusal card and automation state', () => {
  it('UI-8 (partial) a refused source in a chat renders the refusal card in the error banner, naming the source and offering the others', () => {
    spendState.spend = conversation([product, seat, own], { kind: 'refuse', reason: 'source_empty', source: 'drive_wallet', options: ['seat_allowance', 'own_credits'] } as unknown as SurfaceDecision);
    render(
      <ChatErrorBanner
        cause={{
          code: 'spend_source_refused',
          httpStatus: 402,
          message: 'Product wallet is empty.',
          retryable: false,
          refusal: { source: 'drive_wallet', reason: 'source_empty', options: ['seat_allowance', 'own_credits'] },
        }}
      />,
    );
    expect(screen.getByText(/Product wallet is empty for/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Northwind Labs seat · 54 credits' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Your credits' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Product wallet/ })).toBeNull();
    // A refusal is not an out-of-credits error: no buy-credits call to action.
    expect(screen.queryByRole('button', { name: 'Buy credits' })).toBeNull();
  });

  it('UI-8 (partial) an automation shows the wallet it spends and as whom, and a skipped run says why', async () => {
    render(
      <TooltipProvider>
        <AutomationSpendLine creatorName="Dana Kim" walletLabel="Product wallet" ownerLeft={false} />
        <AutomationSkippedBadge
          state={{ kind: 'skipped', reason: 'source_empty' }}
          creatorName="Dana Kim"
          context={{ creatorNames: {}, walletLabel: 'Product wallet', orgName: 'Northwind Labs' }}
        />
      </TooltipProvider>,
    );
    const line = screen.getByTestId('automation-spends-as');
    expect(line.textContent).toContain('Created by Dana Kim');
    expect(line.textContent).toContain('As Dana');
    const skipped = screen.getByTestId('automation-skipped');
    expect(skipped.textContent).toBe('Skipped');
    expect(skipped.getAttribute('aria-label')).toMatch(/^Skipped: .*Product wallet/);
  });

  it('UI-8 (partial) an automation whose creator left is flagged and disabled, not shown as spending', () => {
    render(<AutomationSpendLine creatorName="Dana Kim" walletLabel="Product wallet" ownerLeft />);
    expect(screen.getByTestId('automation-owner-left').textContent).toContain('Owner left');
    expect(screen.queryByTestId('automation-spends-as')).toBeNull();
  });
});

describe('SPEND-3 (partial) someone else\'s shared conversation: the sender\'s own source, with no choice to store', () => {
  const inShared = (children: React.ReactNode) => render(
    <SpendSurfaceProvider conversationId="c1" driveId="d-product" isGlobal={false}>{children}</SpendSurfaceProvider>,
  );
  const shared = (resolved: SurfaceDecision): ConversationSpend => ({ ...conversation([product, seat, own], resolved), canChoose: false });

  it('the strip and the notice under a reply name the source without offering a change', () => {
    spendState.spend = shared(spends(product));
    inShared(<><ComposerSpendStrip conversationId="c1" driveId="d-product" isGlobal={false} hasMessages /><SpendFallbackNotice data={{ from: 'drive_wallet', to: 'own_credits' }} /></>);
    expect(screen.getByTestId('composer-spend-strip').textContent).toBe('Spending from Product wallet · 192 credits left');
    expect(screen.getByText(/^Used your own credits/)).toBeTruthy();
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('the refusal card says what happened and offers nothing that would be refused', () => {
    spendState.spend = shared({ kind: 'refuse', source: 'drive_wallet', reason: 'source_empty', options: [] });
    inShared(<SpendRefusalCard refusal={{ source: 'drive_wallet', reason: 'source_empty', options: ['seat_allowance', 'own_credits'] }} />);
    expect(screen.getByText(/^Product wallet is empty for/)).toBeTruthy();
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.queryByText(/another source/)).toBeNull();
  });

  it('with no usable default, neither the card nor the chip asks for a choice that cannot be made', () => {
    useSpendContextStore.getState().register('focused', { conversationId: 'c1', driveId: 'd-product', isGlobal: false });
    spendState.spend = shared({ kind: 'refuse', source: null, reason: 'no_source_chosen', options: [] });
    inShared(<><SpendRefusalCard refusal={{ source: null, reason: 'no_source_chosen', options: ['drive_wallet', 'own_credits'] }} /><AiBalanceWidget /></>);
    expect(screen.getByText('No source is set for your messages here')).toBeTruthy();
    expect(screen.getByTestId('spend-source-chip').textContent).toBe('Not set');
    expect(screen.queryByText(/Choose what to spend from/)).toBeNull();
  });

  it('the header\'s sources are read only, and say why', () => {
    useSpendContextStore.getState().register('focused', { conversationId: 'c1', driveId: 'd-product', isGlobal: false });
    spendState.spend = shared(spends(product));
    render(<AiBalanceWidget />);
    fireEvent.click(screen.getByTestId('spend-source-chip'));
    expect(screen.getByText(/messages in this shared conversation spend from/)).toBeTruthy();
    for (const row of screen.getAllByRole('radio')) expect(row.hasAttribute('disabled')).toBe(true);
  });
});
