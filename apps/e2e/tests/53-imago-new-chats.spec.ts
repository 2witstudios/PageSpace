import { createId } from '@paralleldrive/cuid2';
import { test, expect, type BrowserContext, type Page } from '@playwright/test';
import { db } from '@pagespace/db/db';
import { and, eq } from '@pagespace/db/operators';
import { userBuiltinAgents } from '@pagespace/db/schema/user-builtin-agents';
import { conversations } from '@pagespace/db/schema/conversations';
import { factories } from '@pagespace/db/test/factories';
import { DEFAULT_AI_MODEL, DEFAULT_AI_PROVIDER } from '@pagespace/lib/ai/model-defaults';
import { gotoChatPage, repliesIn, sendChatMessage } from '../fixtures/chat.fixture';
import { deleteUsers, freshBrowser, hydrated, imagoPath, imagoUser, signIn, type ImagoUser } from '../fixtures/imago.fixture';
import { getBalance, setBalance } from '../support/db';
import { resetMock } from '../support/http';

/**
 * # Every way to start a chat with Imago ends on the person's own Imago page
 *
 * No admin setting is touched. Each chat is started as a person starts it, answered by the mock
 * model, found on their Imago page, listed in its history, and opened again from there.
 */

const mock = process.env.E2E_MOCK_OPENROUTER_URL ?? 'http://127.0.0.1:4998';
const TURN = 30_000;
test.setTimeout(150_000);

let user: ImagoUser;
let imagoPageId: string;
let page: Page;
let context: BrowserContext;

test.beforeEach(async ({ browser, baseURL, request }) => {
  await resetMock(request);
  user = await imagoUser('New chats', { currentAiProvider: DEFAULT_AI_PROVIDER, currentAiModel: DEFAULT_AI_MODEL });
  await setBalance(user.id, { monthlyRemainingCents: 10_000, monthlyAllowanceCents: 10_000, topupRemainingCents: 0 });
  ({ context, page } = await freshBrowser(browser, baseURL!));
  await page.setViewportSize({ width: 1450, height: 900 });
  await signIn(page, user, imagoPath(user.homeDriveId));
  [{ pageId: imagoPageId }] = await db.select({ pageId: userBuiltinAgents.pageId }).from(userBuiltinAgents)
    .where(and(eq(userBuiltinAgents.userId, user.id), eq(userBuiltinAgents.key, 'imago')));
});

test.afterEach(async ({ request }) => {
  await context.close();
  await resetMock(request);
  await deleteUsers([user.id]);
});

const chatRow = async (id: string) => (await db.select().from(conversations).where(eq(conversations.id, id)))[0];
const expectOnImagoPage = async (id: string) =>
  expect(await chatRow(id)).toMatchObject({ userId: user.id, type: 'page', contextId: imagoPageId, isShared: false });

/** The chat is in the history of the person's Imago, and opens again there with its messages. */
async function expectListedAndOpens(prompt: string): Promise<void> {
  await page.goto(imagoPath(user.homeDriveId));
  await hydrated(page);
  const history = page.locator('[data-slot="list"]').getByRole('region', { name: 'Chat history' });
  await history.getByRole('button', { name: new RegExp(`^${prompt}`) }).click({ timeout: TURN });
  const chat = page.getByRole('complementary', { name: 'Imago', exact: true });
  await expect(chat.locator('[data-testid="chat-message"][data-role="user"]')).toContainText(prompt, { timeout: TURN });
  await expect(chat.locator('[data-testid="chat-message"][data-role="assistant"]')).toContainText('pong', { timeout: TURN });
}

/** Starts a session with Imago from a drive's Console and returns its first chat. */
async function startInConsole(driveId: string): Promise<{ id: string; workspaceId: string }> {
  await page.goto(imagoPath(driveId, 'agents'));
  await hydrated(page);
  await page.getByRole('region', { name: 'Console: sessions', exact: true }).getByRole('button', { name: 'New session', exact: true }).click();
  await page.getByRole('dialog', { name: 'New session', exact: true }).getByRole('option', { name: 'Imago', exact: true }).click();
  const created = page.waitForResponse((response) => response.request().method() === 'POST' && new URL(response.url()).pathname === '/api/agent-workspaces');
  await page.getByRole('textbox', { name: 'Session name', exact: true }).press('Enter');
  const response = await created;
  expect(response.ok()).toBe(true);
  const body = (await response.json()) as { conversationId: string; session: { workspaceId: string } };
  return { id: body.conversationId, workspaceId: body.session.workspaceId };
}

const paneChat = () => page.getByTestId('session-panes').getByTestId('session-chat');

async function sayInPane(prompt: string): Promise<void> {
  await expect(paneChat()).toBeVisible({ timeout: TURN });
  await sendChatMessage(paneChat(), prompt);
  // The first reply: a helper started by this message answers into the same chat.
  await expect(repliesIn(paneChat()).first()).toContainText('pong', { timeout: TURN });
  await expect(paneChat().getByTestId('chat-stop')).toHaveCount(0, { timeout: TURN });
}

test('a chat started in the Console of Home', async () => {
  const { id } = await startInConsole(user.homeDriveId);
  await expectOnImagoPage(id);
  await sayInPane('Started at home');
  await expectOnImagoPage(id);
  await expectListedAndOpens('Started at home');
});

test('a chat started in a workspace of another drive', async () => {
  const drive = await factories.createDrive(user.id, { name: 'Launch drive' });
  const { id, workspaceId } = await startInConsole(drive.id);
  await expectOnImagoPage(id);
  await sayInPane('Started in the launch drive');

  // Also in its own workspace after a reload.
  await page.goto(`${imagoPath(drive.id, 'agents')}?workspace=${workspaceId}&c=${id}`);
  await hydrated(page);
  await expect(paneChat().locator('[data-testid="chat-message"][data-role="user"]')).toContainText('Started in the launch drive', { timeout: TURN });
  await expectListedAndOpens('Started in the launch drive');
});

test('a chat first made by choosing who pays for it', async () => {
  const drive = await factories.createDrive(user.id, { name: 'Viewed drive' });
  const id = createId();
  const walletId = (await getBalance(user.id))!.id;
  // The composer's own request, for a chat that is not saved yet.
  const status = await page.evaluate(async ({ id, driveId, walletId }) => {
    const { csrfToken } = await (await fetch('/api/auth/csrf')).json();
    const response = await fetch(`/api/wallets/conversations/${id}?driveId=${driveId}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
      body: JSON.stringify({ walletId, createGlobalDraft: true }),
    });
    return response.status;
  }, { id, driveId: drive.id, walletId });
  expect(status).toBe(200);
  await expectOnImagoPage(id);
  expect((await chatRow(id)).chosenWalletId).toBe(walletId);

  const chat = await gotoChatPage(page, user.homeDriveId, imagoPageId, id);
  await sendChatMessage(chat, 'Paid from my own credits');
  await expect(repliesIn(chat)).toContainText('pong', { timeout: TURN });
  await expectOnImagoPage(id);
  await expectListedAndOpens('Paid from my own credits');
});

test('a chat Imago starts itself with spawn_session', async ({ request }) => {
  const { id } = await startInConsole(user.homeDriveId);
  const started = await request.post(`${mock}/__next-tool`, {
    data: { name: 'execute_tool', arguments: { tool_name: 'spawn_session', parameters: { name: 'Helper', prompt: 'Helper instructions' } }, prompt: 'Start a helper' },
  });
  expect(started.ok()).toBe(true);
  await sayInPane('Start a helper');

  const workers = async () => (await db.select().from(conversations).where(eq(conversations.userId, user.id))).filter((row) => row.id !== id);
  await expect.poll(async () => (await workers()).length, { timeout: TURN }).toBe(1);
  const [worker] = await workers();
  await expectOnImagoPage(worker.id);
  await expect.poll(async () => (await chatRow(worker.id)).lastMessageAt, { timeout: TURN }).not.toBeNull();

  await page.goto(imagoPath(user.homeDriveId));
  await hydrated(page);
  const history = page.locator('[data-slot="list"]').getByRole('region', { name: 'Chat history' });
  await history.getByRole('button', { name: /^Helper/ }).click({ timeout: TURN });
  const chat = page.getByRole('complementary', { name: 'Imago', exact: true });
  await expect(chat.locator('[data-testid="chat-message"][data-role="user"]')).toContainText('Helper instructions', { timeout: TURN });
  await expect(chat.locator('[data-testid="chat-message"][data-role="assistant"]')).toContainText('pong', { timeout: TURN });
});
