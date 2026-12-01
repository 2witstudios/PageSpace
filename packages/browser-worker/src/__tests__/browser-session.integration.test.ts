/**
 * Saved sign-ins against the real thing (slice 4c): real Chromium over its pipe, the real egress proxy, real
 * Ed25519-signed instructions and a real HTTPS site that signs people in with real cookies and localStorage.
 *
 * The plane's two halves are played here exactly as it plays them: a login sealed to the worker's fill key
 * (`sealFill`); a capture the worker seals to the plane's capture key, opened (`openSessionCapture`), kept to the
 * account's sites and re-sealed to ANOTHER worker's fill key (`sealSessionRestore`).
 *
 * Rows: signed in by password in one browser, saved, restored into a brand-new browser — still signed in, nothing
 * typed; only the account's sites are captured (the cookie and storage another site set are never stored); a
 * browser that never signed in has nothing to capture, and a person cannot ask for one; the session's tokens never
 * reach what the agent reads; and one person's saved sign-in never goes into a browser holding another's login.
 */
import { afterAll, beforeAll, describe, it } from 'vitest';
import { createServer as createHttpsServer, type Server } from 'node:https';
import { connect, type AddressInfo } from 'node:net';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assert } from './riteway.js';
import { createTestSigner } from './support/control-signer.js';
import { startBrowserControlWorker, type BrowserControlWorker } from '../browser-control-worker.js';
import { createBrowserDriver } from '../browser-driver-client.js';
import type { ControlActor, ControlCommand } from '../control-instruction.js';
import type { BrowserControlResponse, BrowserOperation } from '../browser-operation.js';
import { sealFill, type FillSealKey, type SealedFill } from '@pagespace/lib/agent-accounts/password/fill-seal';
import { deriveCaptureKey, openSessionCapture, sealSessionRestore, type SessionCapturePayload } from '@pagespace/lib/agent-accounts/password/session-seal';
import { filterStorageStateToSites, fromSessionMaterial, toSessionMaterial } from '@pagespace/lib/agent-accounts/password/session-state';

const FAKE_PUBLIC = '93.184.216.34';
const AGENT: ControlActor = { kind: 'agent', agentId: 'agent-page-1' };
const ALICE_ID = 'user-alice';
const ALICE: ControlActor = { kind: 'human', userId: ALICE_ID };
const USERNAME = 'agent@shop.login.test';
const PASSWORD = 'Pw canary!4be1+&q';
const ACCOUNT = 'acctSavedSession0123456789';
/** The website logins the plane seals into what it hands the browser (the grant's account). */
const LOGIN = 'acctLoginShop0123456789';
const MAIL_LOGIN = 'acctLoginMail0123456789';
const CALENDAR_LOGIN = 'acctLoginCalendar012345';
const PLANE = deriveCaptureKey(new Uint8Array(randomBytes(32)));

const signer = createTestSigner();
/** Session tokens the site handed out, by kind, so a leak of any of them is seen. */
const issued: string[] = [];
let site: Server;
let sitePort = 0;
let certDir: string;
const workers: { readonly worker: BrowserControlWorker; readonly profileRoot: string }[] = [];

const shop = () => `https://shop.login.test:${sitePort}`;
/** Two sibling sites signing in through one parent-domain (`.login.test`) cookie, as a single sign-on does. */
const mail = () => `https://mail.login.test:${sitePort}`;
const calendar = () => `https://calendar.login.test:${sitePort}`;
const AGENT_PAGE = { kind: 'agent', agentPageId: 'agent-page-1' } as const;
const evil = () => `https://evil.login.test:${sitePort}`;
const SITES = () => [`https://shop.login.test:${sitePort}`];
const page = (title: string, body: string) => `<!doctype html><html><head><title>${title}</title></head><body>${body}</body></html>`;

const cookieOf = (header: string | undefined, name: string): string | null => {
  const match = (header ?? '').split(/;\s*/).find((part) => part.startsWith(`${name}=`));
  return match === undefined ? null : match.slice(name.length + 1);
};

const routes = (host: string, method: string, path: string): { status: number; headers?: Record<string, string | string[]>; html?: string } => {
  const url = new URL(path, `https://${host}`);
  if (host === 'evil.login.test' && url.pathname === '/track') {
    // Another site the browser passed through: its cookie and storage must never be saved with the shop's.
    const track = `track_${randomBytes(12).toString('hex')}`;
    issued.push(track);
    return { status: 200, headers: { 'set-cookie': `track=${track}; Path=/; Secure; SameSite=None` }, html: page('Elsewhere', `<p>Elsewhere</p><script>localStorage.setItem('evil', '${track}')</script>`) };
  }
  if (host === 'mail.login.test' || host === 'calendar.login.test') {
    const sub = host.split('.')[0]!;
    if (method === 'POST' && url.pathname === '/session') {
      const sid = `sid_${randomBytes(16).toString('hex')}`;
      const sso = `sso_${randomBytes(16).toString('hex')}`;
      const own = `${sub}sso_${randomBytes(16).toString('hex')}`;
      issued.push(sid, sso, own);
      // A host-only session cookie, the shared single-sign-on cookie (one name for both sites), and this site's own
      // parent-domain cookie — both of those visible to every *.login.test site.
      return {
        status: 200,
        headers: { 'set-cookie': [`sid=${sid}; Path=/; Secure; HttpOnly; SameSite=Lax`, `sso=${sso}; Domain=login.test; Path=/; Secure; HttpOnly; SameSite=Lax`, `${sub}sso=${own}; Domain=login.test; Path=/; Secure; HttpOnly; SameSite=Lax`] },
        html: page('Welcome', '<p>Signed in.</p>'),
      };
    }
    if (url.pathname === '/login') return { status: 200, html: page('Sign in', '<form method="post" action="/session"><label for="u">Email</label><input id="u" name="email" type="email" autocomplete="username"><label for="p">Password</label><input id="p" name="password" type="password"><button type="submit">Sign in</button></form>') };
  }
  if (method === 'POST' && url.pathname === '/session-silent') {
    // A page with no form that sets nothing: the form went away, but nothing signed the browser in.
    return { status: 200, html: page('Thanks', '<p>Thanks for visiting.</p>') };
  }
  if (method === 'POST' && url.pathname === '/session-email') {
    // The password is accepted, but the site then asks for a code it emailed: NOT signed in yet.
    const pending = `pending_${randomBytes(12).toString('hex')}`;
    issued.push(pending);
    return { status: 200, headers: { 'set-cookie': `pending=${pending}; Path=/; Secure; HttpOnly; SameSite=Lax` }, html: page('Check your email', '<form method="post" action="/email-code"><label for="c">Code we emailed you</label><input id="c" name="code" autocomplete="one-time-code" inputmode="numeric"></form>') };
  }
  if (host === 'evil.login.test' && url.pathname === '/idb') {
    // Another site keeping data in IndexedDB: a restore for the shop must leave it alone.
    return {
      status: 200,
      html: page(
        'IndexedDB',
        `<p id="out">…</p><script>const open = indexedDB.open('keep', 1); open.onupgradeneeded = () => open.result.createObjectStore('kv', { keyPath: 'id' }); open.onsuccess = () => { const db = open.result; const get = db.transaction('kv').objectStore('kv').get('k'); get.onsuccess = () => { if (get.result) { document.getElementById('out').textContent = 'kept ' + get.result.value; } else { const tx = db.transaction('kv', 'readwrite'); tx.objectStore('kv').put({ id: 'k', value: 'v1' }); tx.oncomplete = () => { document.getElementById('out').textContent = 'stored now'; }; } }; };</script>`,
      ),
    };
  }
  if (method === 'POST' && url.pathname === '/session') {
    const sid = `sid_${randomBytes(16).toString('hex')}`;
    const csrf = `csrf_${randomBytes(16).toString('hex')}`;
    const jwt = `jwt_${randomBytes(16).toString('hex')}`;
    issued.push(sid, csrf, jwt);
    return {
      status: 200,
      // A host-only HttpOnly session cookie, a script-readable one, and a token kept in localStorage.
      headers: { 'set-cookie': [`sid=${sid}; Path=/; Secure; HttpOnly; SameSite=Lax`, `csrf=${csrf}; Path=/; Secure; SameSite=Lax; Max-Age=86400`] },
      html: page('Welcome', `<p>Signed in.</p><script>localStorage.setItem('jwt', '${jwt}')</script>`),
    };
  }
  switch (url.pathname) {
    case '/login-silent':
      return { status: 200, html: page('Sign in', '<form method="post" action="/session-silent"><label for="u">Email</label><input id="u" name="email" type="email" autocomplete="username"><label for="p">Password</label><input id="p" name="password" type="password"><button type="submit">Sign in</button></form>') };
    case '/login-email':
      return { status: 200, html: page('Sign in', '<form method="post" action="/session-email"><label for="u">Email</label><input id="u" name="email" type="email" autocomplete="username"><label for="p">Password</label><input id="p" name="password" type="password"><button type="submit">Sign in</button></form>') };
    case '/login':
      return { status: 200, html: page('Sign in', '<form method="post" action="/session"><label for="u">Email</label><input id="u" name="email" type="email" autocomplete="username"><label for="p">Password</label><input id="p" name="password" type="password"><button type="submit">Sign in</button></form>') };
    default:
      return { status: 404, html: page('Not found', '') };
  }
};

const startSite = async (): Promise<void> => {
  certDir = await mkdtemp(join(tmpdir(), 'bw-session-cert-'));
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'key.pem', '-out', 'cert.pem', '-subj', '/CN=login.test', '-days', '1', '-addext', 'subjectAltName=DNS:shop.login.test,DNS:evil.login.test,DNS:mail.login.test,DNS:calendar.login.test'], { cwd: certDir, stdio: 'ignore' });
  site = createHttpsServer({ key: await readFile(join(certDir, 'key.pem')), cert: await readFile(join(certDir, 'cert.pem')) }, (req, res) => {
    req.on('data', () => undefined);
    req.on('end', () => {
      const host = (req.headers.host ?? '').split(':')[0]!;
      const url = new URL(req.url ?? '/', `https://${host}`);
      // Signed in iff the browser sends a session cookie this site issued. A careless page: it prints what scripts
      // can read (its script-readable cookie and its stored token) into the page.
      if (url.pathname === '/account' || (host === 'shop.login.test' && url.pathname === '/')) {
        const sid = cookieOf(req.headers.cookie, 'sid');
        const sub = host.split('.')[0]!;
        // A sibling site needs its own parent-domain cookie too: losing it signs the visitor out.
        const own = sub === 'mail' || sub === 'calendar' ? cookieOf(req.headers.cookie, `${sub}sso`) : 'none';
        const signedIn = sid !== null && issued.includes(sid) && own !== null && (own === 'none' || issued.includes(own));
        // The site's home page asks a signed-out visitor to sign in.
        if (!signedIn && url.pathname === '/') {
          res.writeHead(200, { 'content-type': 'text/html' }).end(page('Sign in', '<form method="post" action="/session"><input name="email" type="email" autocomplete="username"><input name="password" type="password"></form>'));
          return;
        }
        const html = page(signedIn ? 'Your account' : 'Sign in', `<p>${signedIn ? `Signed in as ${USERNAME}` : 'Not signed in'}</p><p id="echo"></p><script>document.getElementById('echo').textContent = document.cookie + ' ' + (localStorage.getItem('jwt') || '')</script>`);
        res.writeHead(200, { 'content-type': 'text/html' }).end(html);
        return;
      }
      const route = routes(host, req.method ?? 'GET', req.url ?? '/');
      res.writeHead(route.status, { 'content-type': 'text/html', ...(route.headers ?? {}) }).end(route.html ?? '');
    });
  });
  await new Promise<void>((done) => site.listen(0, '127.0.0.1', () => done()));
  sitePort = (site.address() as AddressInfo).port;
};

/** A fresh browser worker: its own profile, its own Chromium — a brand-new browser context. */
const startWorker = async (sessionId: string) => {
  const profileRoot = await mkdtemp(join(tmpdir(), 'bw-session-'));
  const worker = await startBrowserControlWorker({
    sessionId,
    controlPublicKey: signer.publicKey,
    allowedOrigins: null,
    listen: { host: '127.0.0.1', port: 0 },
    profileRoot,
    launchDriver: (options) => createBrowserDriver({ ...options, ignoreHttpsErrors: true }),
    egress: {
      resolve: async (host) => (host.endsWith('login.test') ? [FAKE_PUBLIC] : []),
      dial: (address, port) => (address === FAKE_PUBLIC ? connect({ host: '127.0.0.1', port: sitePort }) : connect({ host: address, port })),
    },
  });
  workers.push({ worker, profileRoot });
  const post = async (instruction: string) => {
    const response = await fetch(`${worker.url}/control`, { method: 'POST', body: instruction });
    return { status: response.status, body: (await response.json()) as unknown };
  };
  const command = (actor: ControlActor, cmd: ControlCommand) => post(signer.instruct({ sid: sessionId, actor, command: cmd }));
  const op = async (operation: BrowserOperation) => (await command(AGENT, { type: 'operation', operation })).body as BrowserControlResponse;
  const fillKey = async () => (await command(AGENT, { type: 'fill-key' })).body as FillSealKey;
  /** The latest sign-in's id this browser reported (a login or restore result). */
  let lastSignIn: string | null = null;
  const remember = (response: BrowserControlResponse) => {
    if (response.ok && (response.result.kind === 'login' || response.result.kind === 'restore')) lastSignIn = response.result.signInId ?? null;
    return response;
  };
  return {
    lastSignIn: () => lastSignIn,
    command,
    op,
    navigate: (url: string) => op({ kind: 'navigate', url }),
    read: () => op({ kind: 'read' }),
    screenshot: () => op({ kind: 'screenshot' }),
    login: async (forUserId = ALICE_ID, at: { readonly origin: string; readonly sites: readonly string[]; readonly accountId?: string } = { origin: shop(), sites: SITES() }) => {
      const key = await fillKey();
      const sealed = sealFill({ to: key, payload: { origin: at.origin, allowedOrigins: at.sites, username: USERNAME, password: PASSWORD, totp: [], exp: Date.now() + 60_000, forUserId, forAgent: AGENT_PAGE, accountId: at.accountId ?? LOGIN } });
      return remember(await op({ kind: 'login', fillId: key.fillId, sealed: sealed! }));
    },
    capture: (actor: ControlActor = AGENT, signInId: string = lastSignIn ?? 'no_sign_in_0123456789', origin: string = shop(), until?: number) =>
      command(actor, { type: 'capture', accountId: ACCOUNT, origin, signInId, captureKey: PLANE.key, ...(until === undefined ? {} : { until }) }),
    restore: async (payload: SessionCapturePayload, forUserId = payload.forUserId, at: { readonly origin: string; readonly sites: readonly string[]; readonly signedInUntil?: number; readonly accountId?: string } = { origin: shop(), sites: SITES() }) => {
      const key = await fillKey();
      // The plane's half: keep the account's sites, bind, and seal to this worker's one-time key.
      const kept = filterStorageStateToSites({ state: payload.state, allowedOrigins: at.sites }).state;
      const until = at.signedInUntil ?? Date.now() + 60_000;
      const stored = fromSessionMaterial(toSessionMaterial({ state: kept, boundUserId: forUserId, boundAgent: AGENT_PAGE, notAfter: until }));
      const sealed = sealSessionRestore({ to: key, payload: { origin: at.origin, allowedOrigins: at.sites, state: stored, exp: Date.now() + 60_000, forUserId, forAgent: AGENT_PAGE, signedInUntil: until, loginAccountId: at.accountId ?? LOGIN } });
      return remember(await op({ kind: 'restore', fillId: key.fillId, sealed: sealed! }));
    },
    /** Web ending this browser's sign-in with one login (a sign-out, a revoke, an edit): web's own actor. */
    signOut: (loginAccountId: string, actor: ControlActor = { kind: 'web' }) => command(actor, { type: 'sign-out', loginAccountId }),
    restarts: async () => ((await command(ALICE, { type: 'audit' })).body as { browserRestarts: number }).browserRestarts,
  };
};

/** The plane opening what a worker captured. */
const opened = (body: unknown): SessionCapturePayload | null => {
  const sealed = (body as { sealed?: SealedFill }).sealed;
  return sealed === undefined ? null : openSessionCapture({ sealed, accountId: ACCOUNT, key: PLANE });
};

const leaksToken = (value: unknown) => {
  const text = JSON.stringify(value);
  return issued.some((token) => text.includes(token)) || text.includes(PASSWORD);
};
const signedInText = (response: BrowserControlResponse) => (response.ok && response.result.kind === 'read' ? response.result.snapshot.includes(`Signed in as ${USERNAME}`) : null);

beforeAll(async () => {
  await startSite();
});

afterAll(async () => {
  for (const { worker, profileRoot } of workers) {
    await worker.close();
    await rm(profileRoot, { recursive: true, force: true });
  }
  await new Promise((done) => site?.close(done));
  await rm(certDir, { recursive: true, force: true });
});

describe('saved sign-ins (real Chromium)', () => {
  it('signs in once by password, saves it, and a brand-new browser restored from it is still signed in — nothing typed, no token released', async () => {
    const first = await startWorker('bws_session_first');
    await first.navigate(`${shop()}/login`);
    const loggedIn = await first.login();
    const captured = await first.capture();
    const payload = opened(captured.body);
    if (payload === null) throw new Error(`capture did not open: ${JSON.stringify(captured)}`);

    const second = await startWorker('bws_session_second');
    const before = await second.navigate(`${shop()}/account`);
    const beforeRead = await second.read();
    const restored = await second.restore(payload);
    await second.navigate(`${shop()}/account`);
    const afterRead = await second.read();
    const shot = await second.screenshot();
    assert({
      given: 'a password login in one browser, captured, and restored into another',
      should: 'leave the new browser signed in, keep every token out of what the agent sees, and take no picture of a page showing one',
      actual: {
        loggedIn: loggedIn.ok,
        capturedFor: [payload.forUserId, payload.allowedOrigins],
        beforeSignedIn: [before.ok, signedInText(beforeRead)],
        restored: restored.ok && restored.result.kind === 'restore' ? new URL(restored.result.page.url).host : restored,
        afterSignedIn: signedInText(afterRead),
        shot: shot.ok ? 'taken' : shot.refusal.reason,
        leaks: [captured, restored, afterRead, shot].map(leaksToken),
      },
      expected: {
        loggedIn: true,
        capturedFor: [ALICE_ID, SITES()],
        beforeSignedIn: [true, false],
        restored: `shop.login.test:${sitePort}`,
        afterSignedIn: true,
        shot: 'observation-suppressed',
        leaks: [false, false, false, false],
      },
    });
  });

  it('captures only the account’s sites: the cookie and storage another site set are never in the capture', async () => {
    const worker = await startWorker('bws_session_sites');
    await worker.navigate(`${evil()}/track`);
    await worker.navigate(`${shop()}/login`);
    await worker.login();
    const payload = opened((await worker.capture()).body);
    const evilTokens = issued.filter((token) => token.startsWith('track_'));
    assert({
      given: 'a browser that visited evil.login.test (cookie + localStorage) before signing in to shop.login.test',
      should: 'capture the shop’s cookies and storage only',
      actual: {
        cookieHosts: [...new Set(payload?.state.cookies.map((cookie) => cookie.domain))],
        cookieNames: payload?.state.cookies.map((cookie) => cookie.name).sort(),
        origins: payload?.state.origins.map((entry) => entry.origin),
        anyEvilToken: evilTokens.some((token) => JSON.stringify(payload).includes(token)),
      },
      expected: { cookieHosts: ['shop.login.test'], cookieNames: ['csrf', 'sid'], origins: [shop()], anyEvilToken: false },
    });
  });

  it('has nothing to capture in a browser that never signed in, and never captures for a person', async () => {
    const worker = await startWorker('bws_session_none');
    await worker.navigate(`${shop()}/account`);
    const none = await worker.capture();
    const byPerson = await worker.capture(ALICE);
    // A person's capture never reaches the worker's dispatch: the instruction itself is refused (actor-not-permitted).
    assert({ given: 'no login in this browser, then a person asking', should: 'answer 404 not-signed-in, then refuse the instruction', actual: [none.status, none.body, byPerson.status], expected: [404, { error: 'not-signed-in' }, 401] });
  });

  it('never restores one person’s saved sign-in into a browser holding another person’s login', async () => {
    const source = await startWorker('bws_session_bob_source');
    await source.navigate(`${shop()}/login`);
    await source.login('user-bob');
    const bobs = opened((await source.capture()).body);
    if (bobs === null) throw new Error('capture failed');
    const alices = await startWorker('bws_session_alice');
    await alices.navigate(`${shop()}/login`);
    await alices.login(ALICE_ID);
    const restored = await alices.restore(bobs);
    assert({ given: 'Bob’s saved sign-in and a browser holding Alice’s login', should: 'refuse and restore nothing', actual: restored.ok ? 'restored' : restored.refusal.reason, expected: 'credential-unavailable' });
  });

  it('never saves a login the site has not finished: a password followed by an emailed-code challenge is submitted, not signed in', async () => {
    const worker = await startWorker('bws_session_email_code');
    await worker.navigate(`${shop()}/login-email`);
    const result = await worker.login();
    const captured = await worker.capture();
    assert({
      given: 'a site that accepts the password and then asks for an emailed code',
      should: 'report the login as filled but not signed in, give it no sign-in id, and have nothing to capture',
      actual: { ok: result.ok, authenticated: result.ok && result.result.kind === 'login' ? result.result.authenticated : null, signInId: worker.lastSignIn(), captured: captured.status },
      expected: { ok: true, authenticated: false, signInId: null, captured: 404 },
    });
  });

  it('never saves a login whose form merely went away: a page that sets no cookie or stored value is not a sign-in', async () => {
    const worker = await startWorker('bws_session_silent');
    await worker.navigate(`${shop()}/login-silent`);
    const result = await worker.login();
    assert({ given: 'a submit that lands on a form-less page and sets nothing', should: 'not count as signed in', actual: { ok: result.ok, authenticated: result.ok && result.result.kind === 'login' ? result.result.authenticated : null, signInId: worker.lastSignIn() }, expected: { ok: true, authenticated: false, signInId: null } });
  });

  it('saves only the sign-in it names: a later login on the same site replaces it, and the earlier one is no longer captured', async () => {
    const worker = await startWorker('bws_session_two_logins');
    await worker.navigate(`${shop()}/login`);
    await worker.login();
    const first = worker.lastSignIn();
    await worker.navigate(`${shop()}/login`);
    await worker.login();
    const second = worker.lastSignIn();
    const stale = await worker.capture(AGENT, first ?? 'none');
    const current = await worker.capture(AGENT, second ?? 'none');
    assert({ given: 'two sign-ins to one site, then a capture naming each', should: 'refuse the replaced one and capture the current one', actual: { distinct: first !== second && first !== null, stale: stale.status, current: current.status }, expected: { distinct: true, stale: 404, current: 200 } });
  });

  it('reports a saved sign-in the site no longer accepts as signed out, rather than signed in', async () => {
    const source = await startWorker('bws_session_stale_source');
    await source.navigate(`${shop()}/login`);
    await source.login();
    const payload = opened((await source.capture()).body);
    if (payload === null) throw new Error('capture failed');
    // The site forgets every session it issued (a server-side sign-out).
    issued.length = 0;
    const target = await startWorker('bws_session_stale_target');
    // The restore opens the account page, which now shows the sign-in form.
    const restored = await target.restore({ ...payload }, payload.forUserId);
    assert({ given: 'a restored session the site rejects', should: 'refuse it as signed-out and record no sign-in', actual: { result: restored.ok ? 'restored' : restored.refusal.reason, signInId: target.lastSignIn() }, expected: { result: 'signed-out', signInId: null } });
  });

  it('leaves another site’s IndexedDB as it was when it restores a sign-in', async () => {
    const source = await startWorker('bws_session_idb_source');
    await source.navigate(`${shop()}/login`);
    await source.login();
    const payload = opened((await source.capture()).body);
    if (payload === null) throw new Error('capture failed');
    const worker = await startWorker('bws_session_idb');
    /** The page's own verdict, once its IndexedDB script has run (a read can come before it). */
    const verdict = async (): Promise<string> => {
      for (let attempt = 0; attempt < 30; attempt += 1) {
        const response = await worker.read();
        const found = response.ok && response.result.kind === 'read' ? response.result.snapshot.match(/(stored now|kept v1)/)?.[0] : undefined;
        if (found !== undefined) return found;
        await new Promise((done) => setTimeout(done, 100));
      }
      return 'no verdict';
    };
    await worker.navigate(`${evil()}/idb`);
    const first = await verdict();
    await worker.restore(payload);
    await worker.navigate(`${evil()}/idb`);
    const after = await verdict();
    assert({ given: 'another site storing a value in IndexedDB, then a restore for the shop', should: 'find the value still there', actual: [first, after], expected: ['stored now', 'kept v1'] });
  });

  // ── Independent security review (#3054) ─────────────────────────────────────────────────────────────────────
  const MAIL = () => ({ origin: mail(), sites: [mail()], accountId: MAIL_LOGIN });
  const CALENDAR = () => ({ origin: calendar(), sites: [calendar()], accountId: CALENDAR_LOGIN });

  it('carries the agent the login was sealed for into what it captures', async () => {
    const worker = await startWorker('bws_session_agent');
    await worker.navigate(`${shop()}/login`);
    await worker.login();
    const payload = opened((await worker.capture()).body);
    assert({ given: 'a login sealed for agent page 1, then captured', should: 'capture it for that agent', actual: payload?.forAgent, expected: AGENT_PAGE });
  });

  it('never saves one sign-in with another’s cookies: a later sign-in to a sibling site sharing a parent-domain cookie replaces the earlier one', async () => {
    const worker = await startWorker('bws_session_siblings');
    await worker.navigate(`${mail()}/login`);
    await worker.login(ALICE_ID, MAIL());
    const mailSignIn = worker.lastSignIn();
    await worker.navigate(`${calendar()}/login`);
    await worker.login(ALICE_ID, CALENDAR());
    const calendarSignIn = worker.lastSignIn();
    const mailCapture = await worker.capture(AGENT, mailSignIn ?? 'none', mail());
    const calendarCapture = await worker.capture(AGENT, calendarSignIn ?? 'none', calendar());
    assert({
      given: 'a sign-in to mail.login.test, then one to calendar.login.test that overwrote their shared .login.test cookie',
      should: 'refuse to capture the mail sign-in (its cookies are no longer its own) and capture the calendar one',
      actual: { mail: mailCapture.status, calendar: calendarCapture.status },
      expected: { mail: 404, calendar: 200 },
    });
  });

  it('restores a sign-in to one site without clearing another site’s parent-domain cookies', async () => {
    const source = await startWorker('bws_session_calendar_source');
    await source.navigate(`${calendar()}/login`);
    await source.login(ALICE_ID, CALENDAR());
    const payload = opened((await source.capture(AGENT, source.lastSignIn() ?? 'none', calendar())).body);
    if (payload === null) throw new Error('capture failed');
    const worker = await startWorker('bws_session_mail_kept');
    await worker.navigate(`${mail()}/login`);
    await worker.login(ALICE_ID, MAIL());
    await worker.navigate(`${mail()}/account`);
    const before = signedInText(await worker.read());
    const restored = await worker.restore(payload, ALICE_ID, CALENDAR());
    await worker.navigate(`${mail()}/account`);
    const mailAfter = signedInText(await worker.read());
    await worker.navigate(`${calendar()}/account`);
    const calendarAfter = signedInText(await worker.read());
    assert({
      given: 'a browser signed in to mail (with its own .login.test cookie), then a calendar sign-in restored into it',
      should: 'leave mail signed in and sign calendar in',
      actual: { before, restored: restored.ok, mailAfter, calendarAfter },
      expected: { before: true, restored: true, mailAfter: true, calendarAfter: true },
    });
  });

  it('keeps every value of a big saved sign-in out of what the agent reads — the session cookie too, never forgotten for later values', async () => {
    const source = await startWorker('bws_session_big_source');
    await source.navigate(`${shop()}/login`);
    await source.login();
    const payload = opened((await source.capture()).body);
    if (payload === null) throw new Error('capture failed');
    // A site that stores 2,100 tokens in one structured value (each one scrubbed on its own), after its cookies.
    const bulk = Array.from({ length: 2_100 }, (_, index) => `b${index.toString(36).padStart(5, '0')}9`);
    const big: SessionCapturePayload = { ...payload, state: { ...payload.state, origins: payload.state.origins.map((entry) => ({ ...entry, localStorage: [...entry.localStorage, { name: 'bulk', value: JSON.stringify(bulk) }] })) } };
    const worker = await startWorker('bws_session_big');
    const restored = await worker.restore(big);
    await worker.navigate(`${shop()}/account`);
    const read = await worker.read();
    assert({
      given: 'a restored sign-in holding 2,100 stored tokens after its cookies, on a page that prints its script-readable cookie',
      should: 'restore it, show the page signed in, and release no cookie or token value',
      actual: { restored: restored.ok, signedIn: signedInText(read), leaks: leaksToken(read) },
      expected: { restored: true, signedIn: true, leaks: false },
    });
  });

  it('starts a fresh browser before a restore that would take it past the most saved values it keeps, rather than forget any', async () => {
    const source = await startWorker('bws_session_cap_source');
    await source.navigate(`${shop()}/login`);
    await source.login();
    const payload = opened((await source.capture()).body);
    if (payload === null) throw new Error('capture failed');
    const withTokens = (prefix: string): SessionCapturePayload => ({
      ...payload,
      state: { ...payload.state, origins: payload.state.origins.map((entry) => ({ ...entry, localStorage: [...entry.localStorage, { name: 'bulk', value: JSON.stringify(Array.from({ length: 1_200 }, (_, index) => `${prefix}${index.toString(36).padStart(5, '0')}9`)) }] })) },
    });
    const worker = await startWorker('bws_session_cap');
    await worker.restore(withTokens('p'));
    const afterFirst = await worker.restarts();
    await worker.restore(withTokens('q'));
    assert({ given: 'two restores of 1,200 values each in one browser', should: 'restart the browser once, before the second', actual: [afterFirst, await worker.restarts()], expected: [0, 1] });
  });

  it('signs the browser out when the person signs out: the next agent action is no longer signed in', async () => {
    const worker = await startWorker('bws_session_sign_out');
    await worker.navigate(`${shop()}/login`);
    await worker.login();
    await worker.navigate(`${shop()}/account`);
    const before = signedInText(await worker.read());
    const otherLogin = await worker.signOut('acctSomeOtherLogin012345');
    await worker.navigate(`${shop()}/account`);
    const afterOther = signedInText(await worker.read());
    const signedOut = await worker.signOut(LOGIN);
    await worker.navigate(`${shop()}/account`);
    const after = signedInText(await worker.read());
    const capture = await worker.capture();
    assert({
      given: 'a browser signed in with the shop login, a sign-out of another login, then one of the shop login',
      should: 'stay signed in after the first, and be signed out (nothing left to capture) after the second',
      actual: { before, otherLogin: otherLogin.body, afterOther, signedOut: signedOut.body, after, capture: capture.status },
      expected: { before: true, otherLogin: { signedOut: false }, afterOther: true, signedOut: { signedOut: true }, after: false, capture: 404 },
    });
  });

  it('leaves alone a browser that only visited the login’s site, never signed in with that login (delta N2)', async () => {
    const worker = await startWorker('bws_session_visited_only');
    await worker.navigate(`${evil()}/track`);
    await worker.navigate(`${shop()}/login`);
    const signedOut = await worker.signOut(LOGIN);
    assert({ given: 'a browser holding the sites’ cookies and storage but no sign-in with the login', should: 'not restart it', actual: { signedOut: signedOut.body, restarts: await worker.restarts() }, expected: { signedOut: { signedOut: false }, restarts: 0 } });
  });

  it('takes a sign-out only from web’s own actor, never from a person (delta N3)', async () => {
    const worker = await startWorker('bws_session_sign_out_actor');
    await worker.navigate(`${shop()}/login`);
    await worker.login();
    const byPerson = await worker.signOut(LOGIN, ALICE);
    const byAgent = await worker.signOut(LOGIN, AGENT);
    assert({ given: 'a sign-out instruction from a person, then from the agent', should: 'refuse both, and leave the browser as it was', actual: { byPerson: byPerson.status, byAgent: byAgent.status, restarts: await worker.restarts() }, expected: { byPerson: 401, byAgent: 401, restarts: 0 } });
  });

  it('keeps a restored sign-in’s end even after a sibling sign-in replaces it (delta N1)', async () => {
    const source = await startWorker('bws_session_n1_source');
    await source.navigate(`${mail()}/login`);
    await source.login(ALICE_ID, MAIL());
    const payload = opened((await source.capture(AGENT, source.lastSignIn() ?? 'none', mail())).body);
    if (payload === null) throw new Error('capture failed');
    const worker = await startWorker('bws_session_n1');
    const restored = await worker.restore(payload, ALICE_ID, { ...MAIL(), signedInUntil: Date.now() + 4_000 });
    // A sibling sign-in replaces the mail sign-in's record — but the mail cookies stay in this browser.
    await worker.navigate(`${calendar()}/login`);
    await worker.login(ALICE_ID, CALENDAR());
    await new Promise((done) => setTimeout(done, 4_500));
    const next = await worker.navigate(`${mail()}/account`);
    await worker.navigate(`${mail()}/account`);
    const after = signedInText(await worker.read());
    assert({
      given: 'mail restored to last four seconds, then a calendar sign-in, then an action after five',
      should: 'refuse that action as a fresh browser, and no longer be signed in to mail',
      actual: { restored: restored.ok, next: next.ok ? 'ran' : next.refusal.reason, after },
      expected: { restored: true, next: 'browser-reset', after: false },
    });
  });

  it('ends a restored sign-in when it expires: the browser starts fresh before the next agent action', async () => {
    const source = await startWorker('bws_session_expiry_source');
    await source.navigate(`${shop()}/login`);
    await source.login();
    const payload = opened((await source.capture()).body);
    if (payload === null) throw new Error('capture failed');
    const worker = await startWorker('bws_session_expiry');
    const restored = await worker.restore(payload, ALICE_ID, { origin: shop(), sites: SITES(), signedInUntil: Date.now() + 3_000 });
    await new Promise((done) => setTimeout(done, 3_500));
    const next = await worker.navigate(`${shop()}/account`);
    await worker.navigate(`${shop()}/account`);
    const after = signedInText(await worker.read());
    assert({
      given: 'a sign-in restored to last three seconds, used after four',
      should: 'refuse that action as a fresh browser, then be signed out',
      actual: { restored: restored.ok, next: next.ok ? 'ran' : next.refusal.reason, after },
      expected: { restored: true, next: 'browser-reset', after: false },
    });
  });

  it('ends a typed sign-in once it is saved and its saved copy ends', async () => {
    const worker = await startWorker('bws_session_saved_expiry');
    await worker.navigate(`${shop()}/login`);
    await worker.login();
    const captured = await worker.capture(AGENT, worker.lastSignIn() ?? 'none', shop(), Date.now() + 3_000);
    await new Promise((done) => setTimeout(done, 3_500));
    const next = await worker.navigate(`${shop()}/account`);
    await worker.navigate(`${shop()}/account`);
    const after = signedInText(await worker.read());
    assert({
      given: 'a sign-in typed here and saved to last three seconds, used after four',
      should: 'refuse that action as a fresh browser, then be signed out',
      actual: { captured: captured.status, next: next.ok ? 'ran' : next.refusal.reason, after },
      expected: { captured: 200, next: 'browser-reset', after: false },
    });
  });
});
