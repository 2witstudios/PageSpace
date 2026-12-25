// @vitest-environment jsdom
import { act } from 'react';
import { SWRConfig } from 'swr';
import { afterEach, beforeEach, describe, test, vi } from 'vitest';
import { assert } from 'riteway/vitest';
import { mount, unmountAll } from '@/imago/ui/test-support/dom';

const fetchJSON = vi.hoisted(() => vi.fn());
const post = vi.hoisted(() => vi.fn());
vi.mock('@/lib/auth/auth-fetch', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/lib/auth/auth-fetch')>()), fetchJSON, post }));
vi.mock('@/hooks/dev-preview/useDevPreviewCapability', () => ({ useDevPreviewCapability: () => true }));

const imagoPage = vi.hoisted(() => ({ id: 'imago-page' as string | null }));
vi.mock('@/imago/ui/chat/use-chat-data/use-chat-data', async (real) => ({
  ...(await real<typeof import('@/imago/ui/chat/use-chat-data/use-chat-data')>()),
  useImagoPageId: () => imagoPage.id,
}));

const { default: PanePicker } = await import('./PanePicker');

const CLOSED = "This organization doesn't allow cloud sandboxes, so this preview is closed.";

async function openPicker(closedMessage: string | null) {
  fetchJSON.mockResolvedValue({ preview: { holder: { kind: 'workspace', id: 'ws1' }, canManage: true, closedMessage, canOpen: false, openPath: null, state: { status: 'none', message: '' } } });
  const root = mount(
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0, shouldRetryOnError: false }}>
      <PanePicker agents={[]} canRunSandbox sessionId="ws1" probePortsOnOpen onPickAgent={() => {}} onPickShell={() => {}} onPickPort={() => {}} />
    </SWRConfig>,
  );
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
  return { closed: root.querySelector('[data-testid="ports-closed"]')?.textContent ?? null, probes: post.mock.calls.length };
}

beforeEach(() => {
  post.mockReset();
  post.mockResolvedValue({ spriteInstanceId: 'inst-live', currentPort: null, ports: [] });
});
afterEach(unmountAll);

describe('PanePicker ports', () => {
  test('previews that are open are probed when the picker opens', async () => {
    assert({ given: 'a session whose previews are open', should: 'ask which ports are listening', actual: await openPicker(null), expected: { closed: null, probes: 1 } });
  });

  test('previews that are closed say why and are never probed', async () => {
    assert({ given: 'a session whose previews are closed', should: 'show the reason and probe nothing', actual: await openPicker(CLOSED), expected: { closed: CLOSED, probes: 0 } });
  });
});

describe('PanePicker assistant', () => {
  const imagoRows = (agents: { id: string; title: string }[]) => {
    const root = mount(
      <SWRConfig value={{ provider: () => new Map() }}>
        <PanePicker agents={agents} canRunSandbox canPickAssistant onPickAgent={() => {}} onPickShell={() => {}} />
      </SWRConfig>,
    );
    return [...root.querySelectorAll('button')].filter((button) => button.textContent === 'Imago').map((button) => button.dataset.testid);
  };

  test('a list without Imago’s own page offers the assistant as Imago', () => {
    assert({ given: 'a team drive’s agents', should: 'offer Imago once, as the assistant', actual: imagoRows([{ id: 'a1', title: 'Researcher' }]), expected: ['pick-global-assistant'] });
  });

  test('a list holding Imago’s own page offers Imago once', () => {
    assert({ given: 'the Home drive’s agents', should: 'offer only the page', actual: imagoRows([{ id: 'imago-page', title: 'Imago' }]), expected: ['pick-agent-imago-page'] });
  });
});
