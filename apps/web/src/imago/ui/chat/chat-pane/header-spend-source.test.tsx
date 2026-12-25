// @vitest-environment jsdom
import '@/test/imago-setup';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { useSpendContextStore } from '@/stores/useSpendContextStore';
import { useRetainedChatSelection } from '@/imago/retained-adapters/session-selection';
const api = vi.hoisted(() => ({ choose: vi.fn(), read: vi.fn(), unresolved: false, single: false, refused: false, missingDraft: false, canChoose: true, previewDriveId: null as string | null, preview: vi.fn() }));
const options = [{ source: 'drive_wallet' as const, walletId: 'wallet', label: 'Product wallet', driveName: 'Product', orgName: 'Northwind', remainingCents: 900, remainingCredits: '900' }, { source: 'own_credits' as const, walletId: 'own', label: 'Your credits', driveName: null, orgName: null, remainingCents: 100, remainingCredits: '100' }];
const shown = () => (api.single ? options.slice(0, 1) : options);
const decision = () => (api.refused ? { kind: 'refuse', source: 'drive_wallet', reason: 'source_empty', options: [{ source: 'own_credits', walletId: 'own' }] } : { kind: 'spend', source: 'drive_wallet', walletId: 'wallet', fallbackApplied: false, fallbackFrom: null });
vi.mock('@/hooks/useConversationSpend', () => ({ useConversationSpend: (conversationId: string | null, scope: unknown) => { api.read(conversationId, scope); return { spend: api.unresolved ? null : { conversationId, chosenWalletId: null, options: shown(), resolved: decision() }, canChoose: api.canChoose, choose: api.choose, isPending: api.unresolved, isMissingDraft: api.missingDraft, previewDriveId: api.previewDriveId }; }, useDriveSpend: (driveId: string | null) => { api.preview(driveId); return { spend: driveId ? { options, resolved: { kind: 'spend', source: 'drive_wallet', walletId: 'wallet' } } : null }; } }));
vi.mock('@/imago/retained-adapters/retained-provider', () => ({ RetainedSurface: ({ children }: { children: React.ReactNode }) => children }));
import { HeaderSpendSource } from './header-spend-source';
beforeEach(() => {
  api.read.mockClear();
  api.choose.mockReset();
  api.unresolved = false;
  api.single = false;
  api.refused = false;
  api.missingDraft = false;
  api.previewDriveId = null;
  api.canChoose = true;
  useSpendContextStore.setState({ entries: [], active: null });
  useRetainedChatSelection.getState().select(null);
});
it('names the actual wallet in a compact icon and credit-count header chip', () => {
  useSpendContextStore.getState().register('focused', { conversationId: 'c-other', driveId: 'd-other', isGlobal: false });
  render(<HeaderSpendSource agentId="agent-route" conversationId="c-route" />);
  const chip = screen.getByTestId('spend-source-chip');
  expect(chip.getAttribute('aria-label')).toBe('Spending from Product wallet: 900 credits');
  expect(chip.textContent).toBe('900 credits');
  expect(api.read).toHaveBeenCalledWith('c-other', { driveId: 'd-other', isGlobal: false });
});

it('withholds an invalidated conversation source instead of substituting a drive preview', () => {
  api.unresolved = true;
  useSpendContextStore.getState().register('focused', { conversationId: 'c-other', driveId: 'd-other', isGlobal: false });
  render(<HeaderSpendSource agentId="agent-route" conversationId="c-route" />);
  expect(screen.queryByTestId('spend-source-chip')).toBeNull();
});

it('names nothing for the focused chat while its drive is not known, not even the place\'s own source', () => {
  useSpendContextStore.getState().register('focused', { conversationId: 'c-assistant', driveId: null, isGlobal: true, isResolving: true });
  render(<HeaderSpendSource agentId="agent-route" conversationId="c-route" />);
  expect(api.read).toHaveBeenLastCalledWith(null, { driveId: null, isGlobal: false });
  expect(screen.queryByTestId('spend-source-chip')).toBeNull();
  act(() => { useSpendContextStore.getState().register('focused', { conversationId: 'c-assistant', driveId: 'd-one', isGlobal: true }); });
  expect(screen.getByTestId('spend-source-chip')).toBeTruthy();
});

it('says nothing in the head about a single healthy source', () => {
  api.single = true;
  useSpendContextStore.getState().register('focused', { conversationId: 'c-other', driveId: 'd-other', isGlobal: false });
  render(<HeaderSpendSource agentId="agent-route" conversationId="c-route" />);
  expect(screen.queryByTestId('spend-source-chip')).toBeNull();
});

it('flags a refused source when there is another to choose', () => {
  api.refused = true;
  useSpendContextStore.getState().register('focused', { conversationId: 'c-other', driveId: 'd-other', isGlobal: false });
  render(<HeaderSpendSource agentId="agent-route" conversationId="c-route" />);
  expect(screen.getByTestId('spend-source-chip').getAttribute('aria-label')).toMatch(/^Spending from Product wallet: /);
});

it('leaves a single-source refusal to the composer strip', () => {
  api.single = true;
  api.refused = true;
  useSpendContextStore.getState().register('focused', { conversationId: 'c-other', driveId: 'd-other', isGlobal: false });
  render(<HeaderSpendSource agentId="agent-route" conversationId="c-route" />);
  expect(screen.queryByTestId('spend-source-chip')).toBeNull();
});

it('keeps the spending picker on the original conversation when focus moves, then releases it after a choice', async () => {
  useSpendContextStore.getState().register('first', { conversationId: 'c-first', driveId: 'd-first', isGlobal: false });
  render(<HeaderSpendSource agentId="agent-route" conversationId="c-route" />);
  fireEvent.click(screen.getByTestId('spend-source-chip'));

  act(() => {
    useSpendContextStore.getState().register('second', { conversationId: 'c-second', driveId: 'd-second', isGlobal: false });
  });
  expect(api.read).toHaveBeenLastCalledWith('c-first', { driveId: 'd-first', isGlobal: false });
  fireEvent.click(screen.getByRole('radio', { name: /Your credits/ }));
  expect(api.choose).toHaveBeenCalledWith('own');
  await waitFor(() => expect(screen.queryByRole('radiogroup')).toBeNull());
  expect(api.read).toHaveBeenLastCalledWith('c-second', { driveId: 'd-second', isGlobal: false });
});

it('closes an open spending picker when its conversation disappears', async () => {
  useSpendContextStore.getState().register('first', { conversationId: 'c-first', driveId: 'd-first', isGlobal: false });
  useSpendContextStore.getState().register('closing', { conversationId: 'c-closing', driveId: 'd-closing', isGlobal: false });
  render(<HeaderSpendSource agentId="agent-route" conversationId="c-route" />);
  fireEvent.click(screen.getByTestId('spend-source-chip'));
  expect(screen.getByRole('radiogroup')).toBeVisible();

  act(() => useSpendContextStore.getState().unregister('closing'));
  await waitFor(() => expect(screen.queryByRole('radiogroup')).toBeNull());
  expect(api.read).toHaveBeenLastCalledWith('c-first', { driveId: 'd-first', isGlobal: false });
  expect(api.choose).not.toHaveBeenCalled();
});

it('previews the drive a draft will spend in, when that is not the one in view', () => {
  api.missingDraft = true;
  api.unresolved = true;
  api.previewDriveId = 'home';
  useRetainedChatSelection.getState().select({
    sessionId: 'session', conversationId: 'draft', agentId: null, driveId: 'd-draft', isReadOnly: false,
  });
  render(<HeaderSpendSource agentId="agent-route" conversationId="c-route" />);
  expect(api.preview).toHaveBeenLastCalledWith('home');
});

it('previews spending for a retained draft without offering a write for a conversation that does not exist', () => {
  api.missingDraft = true;
  api.unresolved = true;
  useRetainedChatSelection.getState().select({
    sessionId: 'session', conversationId: 'draft', agentId: null, driveId: 'd-draft', isReadOnly: false,
  });
  render(<HeaderSpendSource agentId="agent-route" conversationId="c-route" />);
  expect(api.read).toHaveBeenLastCalledWith('draft', { driveId: 'd-draft', isGlobal: true });
  fireEvent.click(screen.getByTestId('spend-source-chip'));
  expect(screen.getByText(/Open a conversation to switch its source/)).toBeVisible();
  expect(screen.getAllByRole('radio').every((choice) => choice.hasAttribute('disabled'))).toBe(true);
  expect(api.choose).not.toHaveBeenCalled();
});

it('shows a member of a shared conversation their own source, read only', () => {
  api.canChoose = false;
  useSpendContextStore.getState().register('focused', { conversationId: 'c-shared', driveId: 'd-product', isGlobal: false });
  render(<HeaderSpendSource agentId="agent-route" conversationId="c-shared" />);
  fireEvent.click(screen.getByTestId('spend-source-chip'));
  expect(screen.getByText(/messages in this shared conversation spend from/)).toBeTruthy();
  for (const row of screen.getAllByRole('radio')) expect(row.hasAttribute('disabled')).toBe(true);
});
