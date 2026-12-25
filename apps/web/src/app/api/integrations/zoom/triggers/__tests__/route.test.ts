import { beforeEach, describe, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => ({ find: vi.fn(), list: vi.fn(), inserted: vi.fn(), updated: vi.fn(), audit: vi.fn() }));
vi.mock('@/lib/auth', () => ({ authenticateRequestWithOptions: async () => ({ userId: 'u1' }), isAuthError: () => false }));
vi.mock('@/lib/auth/request-actor', () => ({ actorFromAuth: () => ({}), deniedResponse: (_a: unknown, _d: unknown, r: Response) => r }));
vi.mock('@pagespace/lib/deployment-mode', async (original) => ({ ...(await original<object>()), isOnPrem: () => false }));
vi.mock('@pagespace/lib/audit/audit-log', () => ({ auditRequest: db.audit }));
vi.mock('@pagespace/lib/agents/agent-workflows', () => ({ workflowAgentsAreIn: async () => true }));
vi.mock('@pagespace/lib/services/drive-member-service', () => ({ checkDriveAccess: async () => ({ drive: { id: 'd1' }, isOwner: true, isAdmin: false }) }));
vi.mock('@pagespace/db/db', () => ({
  db: {
    query: {
      zoomConnections: { findFirst: async () => ({ id: 'c1' }) },
      workflows: { findFirst: async () => ({ id: 'wf1', driveId: 'd1' }) },
      webhookTriggers: { findFirst: db.find, findMany: db.list },
    },
    insert: () => ({ values: () => ({ onConflictDoNothing: () => ({ returning: db.inserted }) }) }),
    update: () => ({ set: () => ({ where: () => ({ returning: db.updated }) }) }),
  },
}));

import { ZOOM_TRIGGER_EVENT_TYPES } from '@/lib/integrations/zoom/webhook-event-types';
import { GET, POST } from '../route';
import { PATCH } from '../[id]/route';

const RAW = { id: 't1', lastFireError: 'Failed query: select 1 params: abc' };
const WORDED = { id: 't1', lastFireError: "This run didn't finish because something went wrong." };
const send = (method: string, body?: object) => new Request('https://example.com/api/integrations/zoom/triggers', { method, body: body && JSON.stringify(body) });
const patch = () => PATCH(send('PATCH', { isEnabled: false }), { params: Promise.resolve({ id: 't1' }) });

describe('Zoom triggers', () => {
  beforeEach(() => vi.clearAllMocks());

  it('should word the stored error of every trigger it lists', async () => {
    db.list.mockResolvedValue([RAW]);
    expect(await (await GET(send('GET'))).json()).toEqual({ triggers: [WORDED] });
  });

  it('should word the stored error of a trigger that already existed', async () => {
    db.inserted.mockResolvedValue([]);
    db.find.mockResolvedValue(RAW);
    const response = await POST(send('POST', { workflowId: 'wf1', eventType: ZOOM_TRIGGER_EVENT_TYPES[0] }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ trigger: WORDED });
  });

  it('should word the stored error of a trigger it switches off', async () => {
    db.find.mockResolvedValue(RAW);
    db.updated.mockResolvedValue([RAW]);
    expect(await (await patch()).json()).toEqual({ trigger: WORDED });
  });

  it('should answer 404, with nothing audited, when the trigger is deleted meanwhile', async () => {
    db.find.mockResolvedValue(RAW);
    db.updated.mockResolvedValue([]);
    expect((await patch()).status).toBe(404);
    expect(db.audit).not.toHaveBeenCalled();
  });
});
