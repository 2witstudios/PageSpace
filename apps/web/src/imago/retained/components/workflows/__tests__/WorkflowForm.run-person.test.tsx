// @vitest-environment jsdom
import '@/imago/retained/test/setup';
import { describe, test, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { SWRConfig } from 'swr';
import { assert } from '@/test/riteway';
import { WorkflowForm } from '@/imago/retained/components/workflows/WorkflowForm';
import { workflowRunsAsSomeoneElse } from '@/imago/retained/components/workflows/types';

vi.mock('@/lib/auth/auth-fetch', () => ({ fetchJSON: vi.fn(async () => []) }));

const NOTICE = 'After you save, this will run as you, with your access and sign-ins.';
const saved = {
  id: 'wf-1', name: 'Digest', steps: [{ kind: 'ai' as const, prompt: 'Summarise.', agentPageId: 'agent-1' }], contextPageIds: [],
  cronExpression: '0 9 * * *', timezone: 'UTC', isEnabled: true,
};

const shownAfter = async (runsAsSomeoneElse: boolean) => {
  const { unmount } = render(
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
      <WorkflowForm open onOpenChange={() => {}} driveId="drive-1" initialData={saved} onSubmit={async () => {}} runsAsSomeoneElse={runsAsSomeoneElse} />
    </SWRConfig>,
  );
  await userEvent.type(screen.getByDisplayValue('Digest'), ' two');
  const shown = [screen.queryByText(NOTICE) !== null];
  await userEvent.type(screen.getByDisplayValue('Summarise.'), ' More.');
  shown.push(screen.queryByText(NOTICE) !== null);
  unmount();
  return shown;
};

describe('WorkflowForm — who it runs as after saving', () => {
  test('shown only when the edit would move it', async () => {
    assert({
      given: 'a workflow that runs as someone else: a new name, then a new prompt',
      should: 'show the line for the prompt only',
      actual: await shownAfter(true),
      expected: [false, true],
    });
    assert({
      given: 'a workflow that already runs as the person editing',
      should: 'never show the line',
      actual: await shownAfter(false),
      expected: [false, false],
    });
  });

  test('whose workflow it is', () => {
    assert({
      given: 'the person looking, another person, an owner-left workflow, and no signed-in person yet',
      should: 'be someone else\'s only for the other person',
      actual: [
        workflowRunsAsSomeoneElse({ createdBy: 'a' }, 'a'),
        workflowRunsAsSomeoneElse({ createdBy: 'a' }, 'b'),
        workflowRunsAsSomeoneElse({ createdBy: 'a', ownerLeftAt: '2026-10-01' }, 'b'),
        workflowRunsAsSomeoneElse({ createdBy: 'a' }, undefined),
      ],
      expected: [false, true, false, false],
    });
  });
});
