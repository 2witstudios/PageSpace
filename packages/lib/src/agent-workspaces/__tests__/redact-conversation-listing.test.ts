/**
 * Pins the ONE shared-workspace listing redaction rule (issue #2262 finding
 * 6): the workspace owner sees everything in their own workspace; any other
 * viewer sees a title only for their own threads and those shared on a page they may view, and
 * the fixed `(private thread)` marker for everyone else's. The rule is a
 * product decision explicitly open to veto — this suite pins the MECHANISM
 * (one function, fail-closed) so an adjustment is one deliberate edit here
 * and there, never drift.
 */
import { describe, it, expect } from 'vitest';
import {
  PRIVATE_THREAD_REDACTION,
  isConversationVisibleToViewer,
  namedAgentPage,
  redactConversationTitleForViewer,
} from '../redact-conversation-listing';
import { decideConversationAccess } from '../../permissions/conversation-access';

const OWNER = 'user-owner';
const MEMBER = 'user-member';
const OTHER_MEMBER = 'user-other';

function title(viewerId: string, conversation: { ownerId: string; isShared: boolean; title: string | null }, viewerCanViewPage = true) {
  return redactConversationTitleForViewer({
    viewerId,
    workspaceOwnerId: OWNER,
    conversation: { ...conversation, viewerCanViewPage },
  });
}

describe('redactConversationTitleForViewer', () => {
  it('the workspace OWNER sees every title in their own workspace, unchanged — including other members\' private threads', () => {
    expect(title(OWNER, { ownerId: MEMBER, isShared: false, title: 'secret plans' })).toBe('secret plans');
    expect(title(OWNER, { ownerId: OWNER, isShared: false, title: 'my own' })).toBe('my own');
  });

  it('a member sees their OWN thread\'s title in a workspace they do not own', () => {
    expect(title(MEMBER, { ownerId: MEMBER, isShared: false, title: 'mine' })).toBe('mine');
  });

  it('a member sees a SHARED thread\'s title when they may view its page', () => {
    expect(title(MEMBER, { ownerId: OTHER_MEMBER, isShared: true, title: 'team notes' })).toBe('team notes');
    expect(title(MEMBER, { ownerId: OTHER_MEMBER, isShared: true, title: 'team notes' }, false)).toBe(PRIVATE_THREAD_REDACTION);
    expect(title(OWNER, { ownerId: OTHER_MEMBER, isShared: true, title: 'team notes' }, false)).toBe('team notes');
  });

  it('a member sees the fixed redaction marker for another member\'s private thread — never the real title', () => {
    expect(title(MEMBER, { ownerId: OTHER_MEMBER, isShared: false, title: 'their secret' })).toBe(
      PRIVATE_THREAD_REDACTION,
    );
    expect(title(MEMBER, { ownerId: OWNER, isShared: false, title: 'owner secret' })).toBe(
      PRIVATE_THREAD_REDACTION,
    );
  });

  it('a null title passes through where the viewer may see it, and still redacts to the marker where not', () => {
    expect(title(MEMBER, { ownerId: MEMBER, isShared: false, title: null })).toBeNull();
    expect(title(MEMBER, { ownerId: OTHER_MEMBER, isShared: false, title: null })).toBe(PRIVATE_THREAD_REDACTION);
  });

  it('fails CLOSED on a degenerate empty viewer id — an empty id matches no owner, so nothing private leaks', () => {
    expect(title('', { ownerId: '', isShared: false, title: 'x' })).toBe(PRIVATE_THREAD_REDACTION);
    expect(
      redactConversationTitleForViewer({
        viewerId: '',
        workspaceOwnerId: '',
        conversation: { ownerId: 'someone', isShared: false, viewerCanViewPage: false, title: 'x' },
      }),
    ).toBe(PRIVATE_THREAD_REDACTION);
  });
});

describe('isConversationVisibleToViewer', () => {
  it('answers as decideConversationAccess does for anyone but the workspace owner', () => {
    for (const isOwner of [true, false]) for (const isShared of [true, false]) for (const hasPageAccess of [true, false]) {
      expect(isConversationVisibleToViewer({
        viewerId: MEMBER,
        workspaceOwnerId: OWNER,
        conversation: { ownerId: isOwner ? MEMBER : OTHER_MEMBER, isShared, viewerCanViewPage: hasPageAccess, title: null },
      })).toBe(decideConversationAccess({ isOwner, isShared, hasPageAccess }));
    }
  });
});

describe('namedAgentPage', () => {
  const name = (viewerId: string, agentPageId: string | null, viewable: string[] = []) =>
    namedAgentPage({ viewerId, ownerId: OTHER_MEMBER, agentPageId, viewablePageIds: new Set(viewable) });

  it('names the agent to the owner of the thread and to anyone who may view the page', () => {
    expect(name(OTHER_MEMBER, 'agent')).toEqual({ agentPageId: 'agent' });
    expect(name(OTHER_MEMBER, null)).toEqual({ agentPageId: null });
    expect(name(MEMBER, 'agent', ['agent'])).toEqual({ agentPageId: 'agent' });
  });

  it('answers the same for an agent the viewer may not view and for no agent at all', () => {
    expect(name(MEMBER, 'agent', ['another'])).toEqual({ agentPageId: null, agentUnnamed: true });
    expect(name(MEMBER, null)).toEqual({ agentPageId: null, agentUnnamed: true });
  });

  it('names nothing to an empty viewer id', () => {
    expect(namedAgentPage({ viewerId: '', ownerId: '', agentPageId: 'agent', viewablePageIds: new Set() })).toEqual({ agentPageId: null, agentUnnamed: true });
  });
});
