import { describe, it, expect } from 'vitest';
import {
  closedPageOpens,
  driveAccessWidens,
  memberAccessWidens,
  pageFlagsWiden,
  roleGrantWidens,
  tokenScopeWidens,
  calendarVisibilityWidens,
  type DriveAccessSnapshot,
  type RoleGrant,
} from '../loosening-core';

const NONE = { canView: false, canEdit: false, canShare: false };
const VIEW = { canView: true, canEdit: false, canShare: false };
const EDIT = { canView: true, canEdit: true, canShare: false };
const ALL = { canView: true, canEdit: true, canShare: true };

const role = (driveWide: RoleGrant['driveWidePermissions'], permissions: RoleGrant['permissions'] = {}): RoleGrant => ({ driveWidePermissions: driveWide, permissions });

const DRIVE = { leadId: 'lead', orgId: 'org' as string | null, orgVisibility: 'RESTRICTED' as const };

function snapshot(over: Partial<DriveAccessSnapshot> = {}): DriveAccessSnapshot {
  return {
    drive: DRIVE,
    members: {},
    grants: {},
    roles: {},
    agents: {},
    tokens: {},
    pagePrivacy: {},
    ...over,
  };
}

describe('roleGrantWidens', () => {
  it('SEAT-9 (partial) [D-OW-33] a role widens when it gains a drive-wide flag, a page flag, or a drive-wide fallback on a page it listed narrower', () => {
    expect(roleGrantWidens(role(VIEW), role(EDIT))).toBe(true);
    expect(roleGrantWidens(role(null), role(VIEW))).toBe(true);
    expect(roleGrantWidens(role(null, { p1: VIEW }), role(null, { p1: EDIT }))).toBe(true);
    expect(roleGrantWidens(role(null, { p1: VIEW }), role(null, { p1: VIEW, p2: VIEW }))).toBe(true);
    // p1 was listed with nothing; dropping the entry lets the new drive-wide view fall through onto it.
    expect(roleGrantWidens(role(null, { p1: NONE }), role(VIEW))).toBe(true);
    // A page entry the old role did not list is judged against the old entry only: the page may be private, where
    // the old drive-wide grant never reached.
    expect(roleGrantWidens(role(ALL), role(ALL, { p1: VIEW }))).toBe(true);
    expect(roleGrantWidens(null, role(VIEW))).toBe(true);
  });

  it('SEAT-9 (partial) [D-OW-33] a role that keeps or loses flags does not widen', () => {
    expect(roleGrantWidens(role(EDIT), role(VIEW))).toBe(false);
    expect(roleGrantWidens(role(EDIT), role(EDIT))).toBe(false);
    expect(roleGrantWidens(role(VIEW, { p1: ALL }), role(VIEW, { p1: VIEW }))).toBe(false);
    expect(roleGrantWidens(role(VIEW, { p1: ALL }), role(null))).toBe(false);
    expect(roleGrantWidens(role(VIEW), null)).toBe(false);
    expect(roleGrantWidens(null, null)).toBe(false);
    expect(roleGrantWidens(role(VIEW), role(VIEW, { p1: NONE }))).toBe(false);
  });
});

describe('closedPageOpens', () => {
  const closed = role(null, { p1: NONE });
  it.each<[string, RoleGrant, RoleGrant, boolean]>([
    ['its entry is gone', closed, role(null), true],
    ['an entry without permissions is gone', role(null, { p1: false as unknown as typeof NONE }), role(null), true],
    ['nothing is allowed in the whole drive any more, nor refused', role(NONE), role(null), true],
    ['it is still listed', closed, role(null, { p1: NONE }), false],
    ['nothing is allowed in the whole drive', closed, role(NONE), false],
    ['the entry let its holders view it', role(null, { p1: VIEW }), role(null), false],
  ])('answers for a page when %s', (_when, from, to, opens) => {
    expect(closedPageOpens(from, to)).toBe(opens);
  });

  it('leaves out a page that members cannot view either', () => {
    expect(closedPageOpens(closed, role(null), (pageId) => pageId !== 'p1')).toBe(false);
    expect(closedPageOpens(role(null, { p1: NONE, p2: NONE }), role(null), (pageId) => pageId !== 'p1')).toBe(true);
  });

  it('counts for a person who holds the role or moves to another one, and for an open drive\'s default role, not for an agent or a key', () => {
    const roles = { r: { grant: closed, isDefault: false }, other: { grant: role(null), isDefault: false } };
    const emptied = { ...roles, r: { grant: role(null), isDefault: false } };
    const held = { role: 'MEMBER' as const, customRoleId: 'r' };
    const person = { members: { u: { ...held, accepted: true } } };
    expect(driveAccessWidens(snapshot({ roles, ...person }), snapshot({ roles: emptied, ...person }))).toBe(true);
    expect(driveAccessWidens(snapshot({ roles, ...person }), snapshot({ roles, members: { u: { ...person.members.u, customRoleId: 'other' } } }))).toBe(true);
    expect(driveAccessWidens(snapshot({ roles, ...person }), snapshot({ roles: emptied, ...person }), () => false)).toBe(false);
    const open = { drive: { ...DRIVE, orgVisibility: 'OPEN' as const } };
    expect(driveAccessWidens(snapshot({ ...open, roles: { r: { grant: closed, isDefault: true } } }), snapshot({ ...open, roles: { r: { grant: role(null), isDefault: true } } }))).toBe(true);
    const others = { agents: { a: { ...held, includeContext: false } }, tokens: { t: held } };
    expect(driveAccessWidens(snapshot({ roles, ...others }), snapshot({ roles: emptied, ...others }))).toBe(false);
  });
});

describe('memberAccessWidens', () => {
  it('SEAT-9 (partial) [D-OW-33] a new row, a promotion, a guest becoming a member, and a wider custom role widen', () => {
    expect(memberAccessWidens(null, { role: 'MEMBER', customRole: null })).toBe(true);
    expect(memberAccessWidens(null, { role: 'GUEST', customRole: null })).toBe(true);
    expect(memberAccessWidens({ role: 'MEMBER', customRole: null }, { role: 'ADMIN', customRole: null })).toBe(true);
    expect(memberAccessWidens({ role: 'ADMIN', customRole: null }, { role: 'OWNER', customRole: null })).toBe(true);
    expect(memberAccessWidens({ role: 'GUEST', customRole: null }, { role: 'MEMBER', customRole: role(null) })).toBe(true);
    expect(memberAccessWidens({ role: 'MEMBER', customRole: role(VIEW) }, { role: 'MEMBER', customRole: role(EDIT) })).toBe(true);
    // From the plain member role (view of non-private pages): a custom role that lists a page, or edits drive-wide.
    expect(memberAccessWidens({ role: 'MEMBER', customRole: null }, { role: 'MEMBER', customRole: role(null, { p1: VIEW }) })).toBe(true);
    expect(memberAccessWidens({ role: 'MEMBER', customRole: null }, { role: 'MEMBER', customRole: role(EDIT) })).toBe(true);
    // To the plain member role: unless the old role already viewed and edited everywhere it reached.
    expect(memberAccessWidens({ role: 'MEMBER', customRole: role(VIEW) }, { role: 'MEMBER', customRole: null })).toBe(true);
    expect(memberAccessWidens({ role: 'MEMBER', customRole: role(EDIT, { p1: VIEW }) }, { role: 'MEMBER', customRole: null })).toBe(true);
  });

  it('SEAT-9 (partial) [D-OW-33] a demotion, a narrower custom role, becoming a guest, and no change do not widen', () => {
    expect(memberAccessWidens({ role: 'ADMIN', customRole: null }, { role: 'MEMBER', customRole: role(ALL) })).toBe(false);
    expect(memberAccessWidens({ role: 'OWNER', customRole: null }, { role: 'ADMIN', customRole: null })).toBe(false);
    expect(memberAccessWidens({ role: 'ADMIN', customRole: null }, { role: 'ADMIN', customRole: role(ALL) })).toBe(false);
    expect(memberAccessWidens({ role: 'MEMBER', customRole: role(EDIT) }, { role: 'MEMBER', customRole: role(VIEW) })).toBe(false);
    expect(memberAccessWidens({ role: 'MEMBER', customRole: null }, { role: 'GUEST', customRole: null })).toBe(false);
    expect(memberAccessWidens({ role: 'MEMBER', customRole: null }, { role: 'MEMBER', customRole: null })).toBe(false);
    // Plain member → a role that only views drive-wide: never more than the plain role.
    expect(memberAccessWidens({ role: 'MEMBER', customRole: null }, { role: 'MEMBER', customRole: role(VIEW) })).toBe(false);
    expect(memberAccessWidens({ role: 'MEMBER', customRole: null }, { role: 'MEMBER', customRole: role(null, { p1: NONE }) })).toBe(false);
    // A role that viewed and edited everywhere it reached → the plain member role.
    expect(memberAccessWidens({ role: 'MEMBER', customRole: role(EDIT, { p1: EDIT }) }, { role: 'MEMBER', customRole: null })).toBe(false);
  });
});

describe('driveAccessWidens', () => {
  it('SEAT-9 (partial) [D-OW-33] no change, removals and narrowing do not widen a drive', () => {
    const before = snapshot({
      members: { u1: { role: 'ADMIN', customRoleId: null, accepted: true }, u2: { role: 'MEMBER', customRoleId: 'r1', accepted: true } },
      grants: { 'p1:u2': { canView: true, canEdit: true, canShare: false, canDelete: false } },
      roles: { r1: { grant: role(EDIT), isDefault: false } },
      agents: { a1: { role: 'MEMBER', customRoleId: null, includeContext: true } },
    });
    expect(driveAccessWidens(before, before)).toBe(false);
    expect(driveAccessWidens(before, snapshot())).toBe(false);
    expect(driveAccessWidens(before, snapshot({
      members: { u1: { role: 'MEMBER', customRoleId: null, accepted: true }, u2: { role: 'MEMBER', customRoleId: 'r1', accepted: true } },
      grants: { 'p1:u2': { canView: true, canEdit: false, canShare: false, canDelete: false } },
      roles: { r1: { grant: role(VIEW), isDefault: false } },
      agents: { a1: { role: 'MEMBER', customRoleId: null, includeContext: false } },
    }))).toBe(false);
    expect(driveAccessWidens(snapshot({ drive: { leadId: 'lead', orgId: 'org', orgVisibility: 'OPEN' } }), snapshot({ drive: { leadId: 'lead', orgId: 'org', orgVisibility: 'PRIVATE' } }))).toBe(false);
  });

  it('SEAT-9 (partial) [D-OW-33] a new or newly accepted member, a promotion, a wider held role, a wider grant, a new or wider agent, a lead change and a more open drive each widen', () => {
    const base = snapshot({
      members: { u2: { role: 'MEMBER', customRoleId: 'r1', accepted: true }, u3: { role: 'MEMBER', customRoleId: null, accepted: false } },
      roles: { r1: { grant: role(VIEW), isDefault: false }, r2: { grant: role(VIEW), isDefault: false } },
      agents: { a1: { role: 'MEMBER', customRoleId: null, includeContext: false } },
    });
    const widened = (over: Partial<DriveAccessSnapshot>) => driveAccessWidens(base, { ...base, ...over });
    expect(widened({ members: { ...base.members, u4: { role: 'MEMBER', customRoleId: null, accepted: true } } })).toBe(true);
    expect(widened({ members: { ...base.members, u3: { role: 'MEMBER', customRoleId: null, accepted: true } } })).toBe(true);
    expect(widened({ members: { ...base.members, u2: { role: 'ADMIN', customRoleId: null, accepted: true } } })).toBe(true);
    expect(widened({ roles: { ...base.roles, r1: { grant: role(EDIT), isDefault: false } } })).toBe(true);
    expect(widened({ grants: { 'p1:u2': { canView: true, canEdit: false, canShare: false, canDelete: false } } })).toBe(true);
    expect(widened({ agents: { ...base.agents, a2: { role: 'MEMBER', customRoleId: null, includeContext: false } } })).toBe(true);
    expect(widened({ agents: { a1: { role: 'MEMBER', customRoleId: null, includeContext: true } } })).toBe(true);
    expect(widened({ agents: { a1: { role: 'ADMIN', customRoleId: null, includeContext: false } } })).toBe(true);
    expect(widened({ drive: { ...DRIVE, leadId: 'someone-else' } })).toBe(true);
    expect(widened({ drive: { ...DRIVE, orgVisibility: 'OPEN' } })).toBe(true);
    expect(widened({ drive: { ...DRIVE, orgId: 'other-org' } })).toBe(true);
  });

  it('SEAT-9 (partial) [D-OW-33] widening a role nobody holds does not widen the drive; a pending row stays pending without widening', () => {
    const base = snapshot({
      members: { u3: { role: 'MEMBER', customRoleId: 'r2', accepted: false } },
      roles: { r1: { grant: role(VIEW), isDefault: false }, r2: { grant: role(VIEW), isDefault: false } },
    });
    expect(driveAccessWidens(base, { ...base, roles: { ...base.roles, r1: { grant: role(ALL), isDefault: false } } })).toBe(false);
    // A pending invitation grants nothing yet, so its role may change freely (accepting it is what is guarded).
    expect(driveAccessWidens(base, { ...base, roles: { ...base.roles, r2: { grant: role(ALL), isDefault: false } } })).toBe(false);
  });
});

describe('tokenScopeWidens and token scopes in a drive snapshot', () => {
  const roles = { before: { r1: { grant: role(VIEW), isDefault: false } }, after: { r1: { grant: role(EDIT), isDefault: false } } };
  it('SEAT-9 (partial) [D-OW-33] review P1-1: a new scope, MEMBER→ADMIN, inherit→ADMIN, MEMBER→inherit and a wider custom role widen a key', () => {
    expect(tokenScopeWidens(undefined, { role: 'MEMBER', customRoleId: null }, roles)).toBe(true);
    expect(tokenScopeWidens({ role: 'MEMBER', customRoleId: null }, { role: 'ADMIN', customRoleId: null }, roles)).toBe(true);
    expect(tokenScopeWidens({ role: null, customRoleId: null }, { role: 'ADMIN', customRoleId: null }, roles)).toBe(true);
    expect(tokenScopeWidens({ role: 'MEMBER', customRoleId: null }, { role: null, customRoleId: null }, roles)).toBe(true);
    // The same role id, widened between the snapshots.
    expect(tokenScopeWidens({ role: 'MEMBER', customRoleId: 'r1' }, { role: 'MEMBER', customRoleId: 'r1' }, roles)).toBe(true);
  });
  it('SEAT-9 (partial) [D-OW-33] review P1-1: ADMIN→MEMBER, ADMIN→inherit, inherit→inherit and no change do not widen a key', () => {
    const same = { before: roles.before, after: roles.before };
    expect(tokenScopeWidens({ role: 'ADMIN', customRoleId: null }, { role: 'MEMBER', customRoleId: null }, same)).toBe(false);
    expect(tokenScopeWidens({ role: 'ADMIN', customRoleId: null }, { role: null, customRoleId: null }, same)).toBe(false);
    expect(tokenScopeWidens({ role: null, customRoleId: null }, { role: null, customRoleId: null }, same)).toBe(false);
    expect(tokenScopeWidens({ role: 'MEMBER', customRoleId: 'r1' }, { role: 'MEMBER', customRoleId: 'r1' }, same)).toBe(false);
  });
  it('SEAT-9 (partial) [D-OW-33] a token scope raised in a snapshot widens the drive; one lowered does not', () => {
    const base = snapshot({ tokens: { k1: { role: 'MEMBER', customRoleId: null } } });
    expect(driveAccessWidens(base, { ...base, tokens: { k1: { role: 'ADMIN', customRoleId: null } } })).toBe(true);
    expect(driveAccessWidens(base, { ...base, tokens: { ...base.tokens, k2: { role: null, customRoleId: null } } })).toBe(true);
    expect(driveAccessWidens({ ...base, tokens: { k1: { role: 'ADMIN', customRoleId: null } } }, base)).toBe(false);
  });
});

describe('page privacy and the Open drive default in a drive snapshot', () => {
  it('SEAT-9 (partial) [D-OW-33] review P1-2: a page made non-private widens the drive; made private, or unchanged, does not', () => {
    expect(driveAccessWidens(snapshot({ pagePrivacy: { p1: true } }), snapshot({ pagePrivacy: { p1: false } }))).toBe(true);
    expect(driveAccessWidens(snapshot({ pagePrivacy: { p1: false } }), snapshot({ pagePrivacy: { p1: true } }))).toBe(false);
    expect(driveAccessWidens(snapshot({ pagePrivacy: { p1: false } }), snapshot({ pagePrivacy: { p1: false } }))).toBe(false);
  });

  it('SEAT-9 (partial) [D-OW-33] review P2-3: on an OPEN org drive a wider default role widens (org members hold it with no row); on a Restricted drive an unheld default does not', () => {
    const open = { ...DRIVE, orgVisibility: 'OPEN' as const };
    const before = snapshot({ drive: open, roles: { d: { grant: role(VIEW), isDefault: true } } });
    expect(driveAccessWidens(before, { ...before, roles: { d: { grant: role(EDIT), isDefault: true } } })).toBe(true);
    // A new default wider than the plain role.
    expect(driveAccessWidens(snapshot({ drive: open }), snapshot({ drive: open, roles: { d: { grant: role(EDIT), isDefault: true } } }))).toBe(true);
    expect(driveAccessWidens(before, { ...before, roles: { d: { grant: role(null), isDefault: true } } })).toBe(false);
    const restricted = snapshot({ roles: { d: { grant: role(VIEW), isDefault: true } } });
    expect(driveAccessWidens(restricted, { ...restricted, roles: { d: { grant: role(EDIT), isDefault: true } } })).toBe(false);
  });

  it('SEAT-9 (partial) [D-OW-33] a drive that appears, a pending row, and an agent with an unresolved role are judged fail-closed', () => {
    expect(driveAccessWidens({ ...snapshot(), drive: null }, snapshot())).toBe(true);
    expect(driveAccessWidens(snapshot(), { ...snapshot(), drive: null })).toBe(false);
    // An agent whose custom role no longer exists resolves to nothing; moving it onto a real role widens.
    const gone = snapshot({ agents: { a1: { role: 'MEMBER', customRoleId: 'missing', includeContext: false } } });
    expect(driveAccessWidens(gone, { ...gone, agents: { a1: { role: 'MEMBER', customRoleId: null, includeContext: false } } })).toBe(true);
    expect(pageFlagsWiden(null, { canView: false, canEdit: false, canShare: false, canDelete: false })).toBe(false);
    expect(pageFlagsWiden({ canView: true, canEdit: false, canShare: false, canDelete: false }, { canView: true, canEdit: false, canShare: false, canDelete: true })).toBe(true);
  });
});

describe('calendarVisibilityWidens', () => {
  it('SEAT-9 (partial) [D-OW-33] ruling: an event made more visible widens (Private < Attendees only < Drive); less visible or unchanged does not; an unknown value fails closed', () => {
    expect(calendarVisibilityWidens('PRIVATE', 'DRIVE')).toBe(true);
    expect(calendarVisibilityWidens('PRIVATE', 'ATTENDEES_ONLY')).toBe(true);
    expect(calendarVisibilityWidens('ATTENDEES_ONLY', 'DRIVE')).toBe(true);
    expect(calendarVisibilityWidens('DRIVE', 'PRIVATE')).toBe(false);
    expect(calendarVisibilityWidens('DRIVE', 'DRIVE')).toBe(false);
    expect(calendarVisibilityWidens('SOMETHING', 'DRIVE')).toBe(true);
    expect(calendarVisibilityWidens('SOMETHING', 'SOMETHING')).toBe(false);
  });
});
