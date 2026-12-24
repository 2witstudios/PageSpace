// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, test, vi } from 'vitest';
import { assert } from 'riteway/vitest';
import { ImagoSWRProvider } from '@/imago/api/swr-provider';
import { mount, unmountAll } from '@/imago/ui/test-support/dom';
import { runPersonChange, runSessionEnd } from '@/lib/auth/session-end';
import { useHotkeyStore } from '@/imago/retained/stores/useHotkeyStore';

const fake = vi.hoisted(() => ({ fetchWithAuth: vi.fn() }));
vi.mock('@/lib/auth/auth-fetch', () => fake);

const { useHotkeyPreferences } = await import('./useHotkeyPreferences');

const answers = (binding: string) =>
  fake.fetchWithAuth.mockImplementation(async () => Response.json({ preferences: [{ hotkeyId: 'search', binding }] }));
const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 20)));
const bound = () => useHotkeyStore.getState().userBindings.get('search');

function Shell() {
  const { preferences } = useHotkeyPreferences();
  return <p>{preferences.map((preference) => preference.binding).join()}</p>;
}

afterEach(() => {
  unmountAll();
  useHotkeyStore.getState().reset();
});

test('shortcuts loaded under the Imago cache, when the person or the session changes', async () => {
  answers('Ctrl+Shift+K');
  const root = mount(<ImagoSWRProvider><Shell /></ImagoSWRProvider>);
  await settle();
  const loaded = bound();
  act(runPersonChange);
  await settle();
  const sameAnswer = bound();
  answers('Ctrl+Shift+J');
  act(runPersonChange);
  await settle();
  const newAnswer = bound();
  act(() => runSessionEnd(null));
  await settle();
  assert({
    given: 'a person change answered with the same bindings, one with other bindings, then the end of the session',
    should: 'read them again each time, and hold none after the end, in the store or in the cache',
    actual: { loaded, sameAnswer, newAnswer, afterEnd: bound(), shown: root.textContent },
    expected: { loaded: 'Ctrl+Shift+K', sameAnswer: 'Ctrl+Shift+K', newAnswer: 'Ctrl+Shift+J', afterEnd: undefined, shown: '' },
  });
});
