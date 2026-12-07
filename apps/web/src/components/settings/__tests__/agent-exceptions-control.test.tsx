/**
 * LEN-16 — the per-agent exceptions control loads a drive's agent pages to
 * name a stored page exception. When that load FAILS, the error message it
 * reports re-renders the parent, and a load that ran on every render fetched
 * again, reported again, and looped. One attempt per mount or user action.
 */
import { describe, it, expect, vi } from 'vitest';
import { render, screen, waitFor, act, fireEvent } from '@testing-library/react';
import { useState } from 'react';
import { AgentExceptionsControl } from '@pagespace/lib/env-bridge/access-level-row';
import type { AgentException } from '@pagespace/lib/env-bridge/agent-exceptions';

const PAGE_EXCEPTION: AgentException[] = [{ agent: 'page', pageId: 'agent-1', level: 'no_access' }];

/** A parent that keeps every message in state, so each one re-renders the control — the shape of the settings row. */
function Host({ loadAgents }: { loadAgents: () => Promise<ReadonlyArray<{ id: string; title: string }>> }) {
  const [messages, setMessages] = useState<string[]>([]);
  return (
    <>
      <AgentExceptionsControl
        id="row"
        agentExceptions={PAGE_EXCEPTION}
        accessLevel="full_access"
        loadAgents={loadAgents}
        setExceptions={async () => {}}
        onMessage={(message) => setMessages((previous) => [...previous, message.text])}
      />
      <ul data-testid="messages">{messages.map((text, index) => <li key={index}>{text}</li>)}</ul>
    </>
  );
}

const settle = () => act(async () => { for (let i = 0; i < 10; i += 1) await Promise.resolve(); });

describe('AgentExceptionsControl (LEN-16) — a failing agent list is fetched once per mount or user action, not per render', () => {
  it('while the load fails: one fetch on mount, the error once, the stored exception still shown as "An agent page"', async () => {
    const loadAgents = vi.fn(async () => { throw new Error('down'); });
    render(<Host loadAgents={loadAgents} />);
    await waitFor(() => expect(screen.getByTestId('messages')).toHaveTextContent('Could not load the agents of this drive.'));
    await settle();
    expect(loadAgents).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('messages').querySelectorAll('li')).toHaveLength(1);
    expect(screen.getByTestId('row-exception-page:agent-1')).toHaveTextContent('An agent page');
  });

  it('one user gesture on the add control (focus, mouse down, click) is ONE retry, however many handlers it fires', async () => {
    const loadAgents = vi.fn(async () => { throw new Error('down'); });
    render(<Host loadAgents={loadAgents} />);
    await waitFor(() => expect(loadAgents).toHaveBeenCalledTimes(1));
    await settle();
    const add = screen.getByTestId('row-exception-add');
    fireEvent.focus(add);
    fireEvent.mouseDown(add);
    fireEvent.click(add);
    await settle();
    expect(loadAgents).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId('messages').querySelectorAll('li')).toHaveLength(2);
  });

  it('on success: fetched once and cached, the stored exception named by its title', async () => {
    const loadAgents = vi.fn(async () => [{ id: 'agent-1', title: 'Researcher' }]);
    render(<Host loadAgents={loadAgents} />);
    await waitFor(() => expect(screen.getByTestId('row-exception-page:agent-1')).toHaveTextContent('Researcher'));
    fireEvent.click(screen.getByTestId('row-exception-add'));
    await settle();
    expect(loadAgents).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('messages').querySelectorAll('li')).toHaveLength(0);
  });
});
