// @vitest-environment jsdom
/**
 * The domain row's DNS records and ownership instruction, and the unpaid-organization pause.
 *
 * A certificate waiting on Fly's `_fly-ownership` TXT is the one cert state that
 * never resolves on its own — somebody has to be told what to publish. That
 * instruction used to reach a human only as a 30-second toast behind the manual
 * "Check SSL" button, so a customer who never pressed it saw a domain sitting at
 * "provisioning" with nothing to act on.
 *
 * The server half (the list route carrying the instruction rather than
 * discarding it) is covered in the route's own suite. What is asserted HERE is
 * the half that suite cannot see: that the row actually renders it, and that it
 * disappears again the moment the instruction does.
 */
import '@/imago/retained/test/setup';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { SWRConfig } from 'swr';

vi.mock('@/imago/retained-adapters/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/imago/retained-adapters/navigation')>()),
  useParams: () => ({ driveId: 'drive-1' }),
  useRouter: () => ({ push: vi.fn() }),
}));

vi.mock('sonner', () => ({
  toast: { error: vi.fn(), success: vi.fn(), warning: vi.fn(), info: vi.fn() },
}));

const mockFetchWithAuth = vi.fn();
vi.mock('@/lib/auth/auth-fetch', () => ({
  fetchWithAuth: (...a: unknown[]) => mockFetchWithAuth(...a),
  del: vi.fn(),
  patch: vi.fn(),
  post: vi.fn(),
}));

const drive = {
  id: 'drive-1',
  name: 'Acme',
  isOwned: true,
  role: 'OWNER',
  notFoundPageId: null,
  publishDefaultOgImageUrl: '',
  publishFaviconUrl: '',
};

vi.mock('@/hooks/useDrive', () => ({
  useDriveStore: (selector: (s: unknown) => unknown) =>
    selector({
      drives: [drive],
      isLoading: false,
      fetchDrives: vi.fn(),
      updateDrive: vi.fn(),
    }),
}));

vi.mock('@/imago/retained/hooks/useAuth', () => ({ useAuth: () => ({ user: { id: 'u1', role: 'user' } }) }));

const org = vi.hoisted(() => ({ lapsed: false }));
vi.mock('@/hooks/useOrgLapsed', () => ({ useOrgLapsed: () => org.lapsed, LAPSED_LOOSEN_NOTE: 'The organization has not paid.' }));

vi.mock('@/imago/retained/components/common/PagePickerPopover', () => ({
  PagePickerPopover: () => <div data-testid="page-picker" />,
}));

import DomainsSettingsPage from './page';

const INSTRUCTION =
  'Add a TXT record with Host _fly-ownership.docs (full name _fly-ownership.docs.acme.com) and the value org-XYZ789 — Fly cannot verify ownership of this domain until it resolves.';

const OWNERSHIP_RECORD = {
  type: 'TXT',
  host: '_fly-ownership.docs',
  name: '_fly-ownership.docs.acme.com',
  values: ['org-XYZ789'],
  problem: 'missing',
  found: [] as string[],
  foundAt: null as string | null,
};

/** One domain, with or without an outstanding ownership record. */
function domainsPayload(ownershipInstruction: string | null, status = 'provisioning') {
  return {
    domains: [
      {
        id: 'd1',
        driveId: 'drive-1',
        hostname: 'docs.acme.com',
        status,
        isPrimary: false,
        createdAt: new Date().toISOString(),
        platformOwned: false,
        publishLandingPageId: null,
        publishNotFoundPageId: null,
        ownershipInstruction,
        ownershipRecord: ownershipInstruction ? OWNERSHIP_RECORD : null,
      },
    ],
    limit: 5,
  };
}

function servePayload(payload: () => ReturnType<typeof domainsPayload>) {
  mockFetchWithAuth.mockImplementation((url: string) =>
    Promise.resolve({
      ok: true,
      json: () => Promise.resolve(url.includes('/subdomain') ? { subdomain: null } : payload()),
    }),
  );
}

function serve(ownershipInstruction: string | null, status = 'provisioning') {
  servePayload(() => domainsPayload(ownershipInstruction, status));
}

/**
 * A FRESH SWR cache per render, not the module-global one.
 *
 * Without this the second test rendered the first test's cached response: SWR
 * keys on the URL, both tests request the same URL, and the stale value is
 * served before the new fetch resolves. That made the "nothing owed" assertion
 * fail against an instruction the test never supplied — a suite lying because of
 * shared state rather than because of the code under test.
 */
const renderPage = () =>
  render(
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
      <DomainsSettingsPage />
    </SWRConfig>,
  );

describe('DomainsSettingsPage — a stuck certificate names the record it is waiting on', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('given a provisioning domain blocked on ownership, should show the record and value in the row', async () => {
    serve(INSTRUCTION);

    renderPage();

    // The whole point: visible without pressing "Check SSL" first.
    expect((await screen.findAllByText(/_fly-ownership\.docs\.acme\.com/)).length).toBeGreaterThan(0);
  });

  // Registrars append the zone to the Host field: pasting the full name there
  // publishes `_fly-ownership.docs.acme.com.acme.com`. The row gives the Host
  // relative to the zone, alongside the CNAME it sits with.
  it('given a domain blocked on ownership, should show the TXT as a Type/Host/Value row with a zone-relative Host', async () => {
    serve(INSTRUCTION);

    renderPage();

    const table = await screen.findByRole('table', { name: 'DNS records' });
    const rows = within(table).getAllByRole('row');
    const txt = rows.find((row) => within(row).queryByText('TXT'));
    expect(txt).toBeDefined();
    const cells = within(txt as HTMLElement).getAllByRole('cell');
    expect(cells[0].textContent).toBe('TXT');
    expect(cells[1].textContent).toMatch(/^_fly-ownership\.docs/);
    // The full name stays visible: the zone-relative Host is a heuristic that
    // is wrong for suffixes like .co.uk, and the full name never is.
    expect(cells[1].textContent).toContain('full name: _fly-ownership.docs.acme.com');
    expect(cells[2].textContent).toMatch(/^org-XYZ789/);
    // Not colour alone: the blocking row says so to a screen reader too.
    expect(cells[2].textContent).toContain('(required for SSL)');
    expect(rows.some((row) => within(row).queryByText('CNAME'))).toBe(true);
  });

  it('given a misplaced record, should not tell the user to add one', async () => {
    mockFetchWithAuth.mockImplementation((url: string) => {
      const payload = domainsPayload('Found the ownership TXT record at _fly-ownership.docs.acme.com.acme.com');
      payload.domains[0].ownershipRecord = {
        ...OWNERSHIP_RECORD,
        problem: 'misplaced',
        foundAt: '_fly-ownership.docs.acme.com.acme.com',
      } as typeof OWNERSHIP_RECORD;
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve(url.includes('/subdomain') ? { subdomain: null } : payload),
      });
    });

    renderPage();

    expect(await screen.findByText(/needs correcting/)).toBeInTheDocument();
    expect(screen.queryByText(/still need to add/)).not.toBeInTheDocument();
  });

  it('given a record with the wrong value, should say the value needs correcting', async () => {
    const payload = domainsPayload(INSTRUCTION);
    payload.domains[0].ownershipRecord = { ...OWNERSHIP_RECORD, problem: 'mismatched', found: ['org-OLD'] };
    servePayload(() => payload);

    renderPage();

    expect(await screen.findByText(/whose value needs correcting/)).toBeInTheDocument();
  });

  it('given a certificate that failed, should keep the records closed and, once opened, name the button on the row', async () => {
    serve(null, 'cert_failed');

    renderPage();

    const toggle = await screen.findByRole('button', { name: 'Show DNS' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(toggle);
    expect(screen.getByText(/click Retry SSL/i)).toBeInTheDocument();
    expect(screen.queryByText(/Verify DNS/)).not.toBeInTheDocument();
    expect(screen.getByText('Retry SSL')).toBeInTheDocument();
  });

  it('given a domain that goes live, should fold its records away without a reload', async () => {
    let status = 'pending';
    servePayload(() => domainsPayload(null, status));
    renderPage();
    expect(await screen.findByRole('table', { name: 'DNS records' })).toBeInTheDocument();

    status = 'active';
    fireEvent.click(screen.getByText('Verify DNS'));

    await waitFor(() => expect(screen.queryByRole('table', { name: 'DNS records' })).not.toBeInTheDocument());
  });

  it('given a domain waiting on DNS, should show the full name of each record', async () => {
    serve(null, 'pending');
    renderPage();
    expect(await screen.findByText('full name: docs.acme.com')).toBeInTheDocument();
  });

  it('given a domain that is not active yet, should show the DNS records without a click', async () => {
    serve(null, 'pending');

    renderPage();

    expect(await screen.findByRole('table', { name: 'DNS records' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Hide DNS' })).toBeInTheDocument();
  });

  it('given an active domain, should keep the DNS records behind the toggle', async () => {
    serve(null, 'active');

    renderPage();

    expect(await screen.findByRole('button', { name: 'Show DNS' })).toBeInTheDocument();
    expect(screen.queryByRole('table', { name: 'DNS records' })).not.toBeInTheDocument();
  });

  // The case that would rot: the instruction is recomputed per request, never
  // stored, so a customer who has just fixed their zone must stop seeing it on
  // the very next load rather than being told to re-publish a record they have.
  it('given the same domain with nothing owed, should show no instruction at all', async () => {
    serve(null);

    // Wait for the row itself, so this is not asserting on an unrendered page.
    renderPage();
    expect(await screen.findByText('docs.acme.com')).toBeInTheDocument();

    expect(screen.queryByText(/_fly-ownership/)).not.toBeInTheDocument();
    expect(screen.queryByText(/waiting on a DNS record/i)).not.toBeInTheDocument();
  });

  it('given the ownership record, should copy its value', async () => {
    const writeText = vi.fn(() => Promise.resolve());
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    serve(INSTRUCTION);
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Copy TXT record value' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('org-XYZ789'));
  });
});

describe('DomainsSettingsPage — the 404 page a domain chose', () => {
  it.each([true, false])('given it is waiting is %s, should say that it has to be chosen again', async (waiting) => {
    servePayload(() => {
      const payload = domainsPayload(null, 'active');
      return { ...payload, domains: payload.domains.map((domain) => ({ ...domain, ...(waiting && { notFoundPageWaiting: true }) })) };
    });
    renderPage();
    await screen.findByText('docs.acme.com');
    expect(screen.queryByText(/Choose it again or publish it/) !== null).toBe(waiting);
  });
});

describe('DomainsSettingsPage — a chosen 404 page in the trash', () => {
  it('should say so, and not that it can be published', async () => {
    servePayload(() => {
      const payload = domainsPayload(null, 'active');
      return { ...payload, domains: payload.domains.map((domain) => ({ ...domain, notFoundPageWaiting: true, notFoundPageInTrash: true })) };
    });
    renderPage();
    expect(await screen.findByText(/This page is in the trash/)).toBeInTheDocument();
    expect(screen.queryByText(/Choose it again or publish it/)).not.toBeInTheDocument();
  });
});

describe('DomainsSettingsPage — an organization that has not paid', () => {
  const typeDomain = async () => fireEvent.change(await screen.findByLabelText('Custom domain'), { target: { value: 'new.acme.com' } });
  const add = () => screen.getByRole('button', { name: /Add domain/ });

  it.each([[true, true], [false, false]])('given lapsed is %s, should pause adding a domain: %s', async (lapsed, paused) => {
    org.lapsed = lapsed;
    serve(null, 'active');
    renderPage();
    await screen.findByText('docs.acme.com');
    await typeDomain();
    expect(add().hasAttribute('disabled')).toBe(paused);
    expect(screen.queryByTestId('lapsed-loosen-note') !== null).toBe(paused);
    expect(screen.getByRole('button', { name: 'Remove domain docs.acme.com' })).toBeEnabled();
  });

  it('given the plan limit of none an unpaid organization is served, should give the pause as the reason, not the plan', async () => {
    org.lapsed = true;
    servePayload(() => ({ ...domainsPayload(null, 'active'), limit: 0 }));
    renderPage();
    expect(await screen.findByTestId('lapsed-loosen-note')).toBeInTheDocument();
    expect(screen.queryByText(/available on Pro/)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Add domain/ })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Remove domain docs.acme.com' })).toBeEnabled();
  });
});
