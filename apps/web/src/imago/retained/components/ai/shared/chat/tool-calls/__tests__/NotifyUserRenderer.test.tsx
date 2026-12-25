// @vitest-environment jsdom
import '@/imago/retained/test/setup';
import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { NotifyUserRenderer, notifyUserStatusLine } from '@/components/ai/shared/chat/tool-calls/NotifyUserRenderer';
import { toolRenderers } from '@/imago/retained/components/ai/shared/chat/tool-calls/registry';

describe('NotifyUserRenderer (SLP-2.2 tool card)', () => {
  it('given a delivered call, should show what was sent and that it was sent', () => {
    render(<NotifyUserRenderer title="Brief ready" message="The launch brief is done." status="delivered" reason="sent" />);
    expect(screen.getByText('Brief ready')).toBeTruthy();
    expect(screen.getByText('The launch brief is done.')).toBeTruthy();
    expect(screen.getByText('Sent to you')).toBeTruthy();
  });

  it('given each outcome, should say it in the reader\'s terms', () => {
    expect(notifyUserStatusLine('held', 'quiet_hours', undefined).label).toBe("Quiet hours: you'll be notified when your quiet hours end");
    expect(notifyUserStatusLine('held', 'quiet_hours', '2026-11-30T08:00:00Z').label).toMatch(/^Quiet hours: you'll be notified at /);
    expect(notifyUserStatusLine('dropped', 'opted_out').label).toBe('Not sent: agent messages are off in your notification settings');
    expect(notifyUserStatusLine('dropped', 'daily_cap').label).toBe("Not sent: today's agent-message limit was reached");
  });

  it('is the registered renderer for notify_user', () => {
    const node = toolRenderers.notify_user({ toolName: 'notify_user', parsedInput: { title: 'T', message: 'M' }, parsedOutput: { status: 'dropped', reason: 'daily_cap' }, output: null });
    render(<>{node}</>);
    expect(screen.getByText("Not sent: today's agent-message limit was reached")).toBeTruthy();
  });
});
