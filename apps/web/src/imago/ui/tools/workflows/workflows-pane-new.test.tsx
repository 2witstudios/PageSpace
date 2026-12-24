// @vitest-environment jsdom
import { afterEach, test, vi } from 'vitest';
import { assert } from 'riteway/vitest';
import { click, mount, unmountAll } from '../../test-support/dom';
import { getUiState } from '../../store/store';
import { dispatch, transactions } from '../../store/transactions';
import { WorkflowsPane } from './workflows-pane';

const push = vi.hoisted(() => vi.fn());
vi.mock('@/imago/routing/navigation', () => ({ useSearchParams: () => new URLSearchParams('id=w1') }));
vi.mock('@/imago/retained-adapters/navigation', () => ({ useRouter: () => ({ push }) }));
vi.mock('swr', () => ({ default: () => ({ data: [], error: undefined, isLoading: false }) }));

afterEach(unmountAll);

test('New folds a floating Imago off the workflow form', () => {
  dispatch(transactions.unfoldImago, undefined);
  const root = mount(<WorkflowsPane driveId="d1" close={null} />);
  click(Array.from(root.querySelectorAll('button')).find((button) => button.textContent === 'New')!);
  assert({
    given: 'a workflow open and New clicked',
    should: 'open the form and fold Imago',
    actual: [push.mock.lastCall?.[0], getUiState().resources.imagoFolded],
    expected: ['/d1/workflows/view?new=1', true],
  });
});
