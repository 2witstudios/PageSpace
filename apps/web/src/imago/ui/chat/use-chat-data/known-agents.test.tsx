import { describe, test } from 'vitest';
import { assert } from 'riteway/vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { SWRConfig } from 'swr';
import { KnownAgents } from './known-agents';
import { useImagoPageId } from './use-chat-data';

function Agent() {
  return <p>{String(useImagoPageId())}</p>;
}

describe('KnownAgents', () => {
  test('the server render', () => {
    const agents = [{ key: 'imago' as const, pageId: 'imago-1', title: 'Imago' }];
    // The shell nests an SWRConfig of its own, with its own fallback.
    const html = (known: typeof agents | null) => renderToStaticMarkup(
      <KnownAgents agents={known}><SWRConfig value={{ fallback: { other: 1 } }}><Agent /></SWRConfig></KnownAgents>,
    );
    assert({
      given: 'the viewer’s Imago agent read by the server, and not',
      should: 'know it in the first render only when it was read',
      actual: [html(agents), html(null)],
      expected: ['<p>imago-1</p>', '<p>null</p>'],
    });
  });
});
