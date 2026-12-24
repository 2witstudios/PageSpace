// @vitest-environment jsdom
import { act } from 'react';
import type { UIMessage } from 'ai';
import { afterEach, beforeEach, describe, test, vi } from 'vitest';
import { assert } from 'riteway/vitest';
import { ImagoSWRProvider } from '@/imago/api/swr-provider';
import { click, mount, unmountAll } from '../../test-support/dom';
import { fakeWeb } from '../../test-support/fake-web';
import { createInitialState } from '../../store/state';
import { getUiState, setUiState } from '../../store/store';
import { dispatch, transactions } from '../../store/transactions';

const thread = vi.hoisted(() => ({ entries: [] as { message: unknown; mode: string }[] }));
vi.mock('@/imago/retained/hooks/useRenderedMessages', () => ({ useRenderedMessages: () => thread.entries }));
vi.mock('../../metal/agent-orb/agent-orb', () => ({ AgentOrb: ({ agentId }: { agentId: string }) => <i data-agent-orb={agentId} /> }));
const device = vi.hoisted(() => ({ phone: false }));
vi.mock('../../frame/viewport/use-viewport-tier', () => ({ usePhone: () => device.phone, useViewportTier: () => (device.phone ? 'phone' : 'desktop') }));
const { FirstBar, KEEP_GOING } = await import('./first-bar');

beforeEach(() => { setUiState(createInitialState()); thread.entries = []; device.phone = false; });
afterEach(unmountAll);

const reply = (...parts: unknown[]) => ({ message: { id: 'm', role: 'assistant', parts } as unknown as UIMessage, mode: 'confirmed' });
const words = reply({ type: 'text', text: 'One job each.' });
const made = reply({ type: 'tool-create_page', state: 'output-available', output: { id: 'a1', title: 'Quotes', type: 'AI_CHAT', driveId: 'd1' } });
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)); });

const show = async (entries: typeof thread.entries, first: object | null = { completed: false, conversationId: 'c1' }, conversationId = 'c1') => {
  thread.entries = entries;
  const web = fakeWeb({
    'GET /api/onboarding': () => Response.json({ needsOnboarding: false, firstConversation: first }),
    'POST /api/onboarding': () => Response.json({ ok: true }),
  });
  const container = mount(<ImagoSWRProvider client={web.client}><FirstBar conversationId={conversationId} agentId="p-imago" /></ImagoSWRProvider>);
  await settle();
  return { container, web };
};
const buttons = (container: HTMLElement) => [...container.querySelectorAll('button')].map((button) => button.textContent);
const button = (container: HTMLElement, name: string) => [...container.querySelectorAll('button')].find((entry) => entry.textContent === name)!;

describe('FirstBar', () => {
  test('where it shows', async () => {
    const elsewhere = await show([], { completed: false, conversationId: 'c1' }, 'c2');
    const finished = await show([], { completed: true, conversationId: 'c1' });
    const off = await show([], null);
    assert({
      given: 'another conversation, a finished first run, and the switch off',
      should: 'show nothing',
      actual: [elsewhere, finished, off].map(({ container }) => container.innerHTML),
      expected: ['', '', ''],
    });
  });

  test('before there is an agent', async () => {
    const { container, web } = await show([words]);
    const offered = buttons(container);
    click(button(container, 'Skip and look around'));
    await settle();
    assert({
      given: 'nothing made yet, then Skip',
      should: 'offer only the way out, and finish the first run once',
      actual: [offered, web.count('POST /api/onboarding'), container.innerHTML],
      expected: [['Skip and look around'], 1, ''],
    });
  });

  test('once there is one', async () => {
    const { container } = await show([made]);
    const orb = container.querySelector('[data-agent-orb]')?.getAttribute('data-agent-orb');
    click(button(container, 'See your agent'));
    assert({
      given: 'an agent made, then See your agent',
      should: 'show it with its own orb, and start the tour on it',
      actual: [orb, container.textContent?.includes('Quotes'), getUiState().resources.tour?.agent],
      expected: ['a1', true, { id: 'a1', driveId: 'd1' }],
    });
  });

  test('while Imago is still replying', async () => {
    const { container } = await show([{ ...made, mode: 'streaming' }]);
    assert({ given: 'the agent made but the reply not over', should: 'not send the person off yet', actual: buttons(container), expected: ['Skip and look around'] });
  });

  test('after the tour', async () => {
    const { container } = await show([made]);
    act(() => {
      dispatch(transactions.startTour, {});
      dispatch(transactions.endTour, true);
    });
    click(button(container, 'Keep going'));
    assert({ given: 'the tour followed to its end, then Keep going', should: 'put the next question in the composer', actual: getUiState().resources.chatDraft, expected: KEEP_GOING });
    assert({ given: 'something in the composer', should: 'not offer to write over it', actual: buttons(container), expected: ['Show me again', 'I’m done here'] });
  });

  test.each([['a computer', false], ['a phone', true]] as const)('the caret after Keep going, on %s', async (where, phone) => {
    device.phone = phone;
    const { container } = await show([made]);
    act(() => {
      dispatch(transactions.startTour, {});
      dispatch(transactions.endTour, true);
    });
    document.body.insertAdjacentHTML('beforeend', '<div id="chat" data-slot="chat"><textarea></textarea></div>');
    const chat = document.querySelector('#chat')!;
    click(button(container, 'Keep going'));
    const focused = document.activeElement === chat.querySelector('textarea');
    chat.remove();
    assert({ given: `Keep going pressed on ${where}`, should: 'move to the composer, except where that would open the keyboard', actual: focused, expected: !phone });
  });

  test('the last lesson', async () => {
    const { container, web } = await show([made, words, words]);
    assert({
      given: 'all three habits taught',
      should: 'finish the first run by itself, once, and go, leaving this the open conversation',
      actual: [web.count('POST /api/onboarding'), container.innerHTML, getUiState().resources.chatConversationId],
      expected: [1, '', 'c1'],
    });
  });
});
