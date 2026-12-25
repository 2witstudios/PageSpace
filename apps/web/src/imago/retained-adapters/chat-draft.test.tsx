// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { mount, unmountAll } from '@/imago/ui/test-support/dom';
import { createInitialState } from '@/imago/ui/store/state';
import { getUiState, setUiState } from '@/imago/ui/store/store';
import { dispatch, transactions } from '@/imago/ui/store/transactions';
import { forgetPageOutdated, notePageOutdated } from '@/lib/ai/shared/page-outdated';
import { useAuthStore } from '@/stores/useAuthStore';
import { IsolatedChatComposer, useKeepDraftOverReload, useRetainedChatDraft } from './chat-draft';

const signIn = (id: string) => useAuthStore.setState({ user: { id, name: id, email: `${id}@example.com` } });

let writeIsolated: (text: string) => void = () => undefined;
function Composer({ agentId = 'a1' }: { agentId?: string }) {
  const [text, setText] = useRetainedChatDraft();
  useKeepDraftOverReload(agentId);
  writeIsolated = setText;
  return <output>{text}</output>;
}
const type = (text: string) => act(() => { dispatch(transactions.setChatDraft, text); });
const refuse = () => act(() => { notePageOutdated(410); });
/** A new page: memory is gone, this browser's storage is not. */
const reload = () => { unmountAll(); setUiState(createInitialState()); forgetPageOutdated(); };

beforeEach(() => { localStorage.clear(); setUiState(createInitialState()); forgetPageOutdated(); signIn('u1'); });
afterEach(unmountAll);

it('keeps the text over the reload an outdated page asks for, and gives it back once', () => {
  mount(<Composer />); type('Before'); refuse(); type('Before, and after');
  reload();
  expect(mount(<Composer />).textContent).toBe('Before, and after');
  reload();
  expect(mount(<Composer />).textContent).toBe('');
});

it('stores nothing while the page is current, or once the text is cleared', () => {
  mount(<Composer />); type('Private');
  expect(JSON.stringify({ ...localStorage })).not.toContain('Private');
  refuse(); type('');
  reload();
  expect(mount(<Composer />).textContent).toBe('');
});

it('adds to what is already typed instead of replacing it', () => {
  mount(<Composer />); type('Kept'); refuse();
  reload(); type('New');
  mount(<Composer />);
  expect(getUiState().resources.chatDraft).toBe('New\n\nKept');
});

it('never shows one person the text of another', () => {
  mount(<Composer />); type('Of u1'); refuse();
  reload(); signIn('u2');
  expect(mount(<Composer />).textContent).toBe('');
  unmountAll(); signIn('u1');
  expect(mount(<Composer />).textContent).toBe('Of u1');
});

it('gives an agent page its own text back, not another page’s', () => {
  mount(<IsolatedChatComposer><Composer agentId="a1" /></IsolatedChatComposer>);
  act(() => writeIsolated('For a1')); refuse();
  reload();
  expect(mount(<IsolatedChatComposer><Composer agentId="a2" /></IsolatedChatComposer>).textContent).toBe('');
  expect(mount(<IsolatedChatComposer><Composer agentId="a1" /></IsolatedChatComposer>).textContent).toBe('For a1');
});
