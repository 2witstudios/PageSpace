import { describe, test } from 'vitest';
import { assert } from 'riteway/vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { FirstPaint } from './first-paint';
import { useViewportTier } from './use-viewport-tier';

function Probe() {
  return <p>{useViewportTier()}</p>;
}

describe('FirstPaint', () => {
  test('the server render', () => {
    const html = (tier: 'phone' | 'desktop') => renderToStaticMarkup(<FirstPaint tier={tier}><Probe /></FirstPaint>);
    assert({
      given: 'a phone, and a desktop',
      should: 'draw each its own frame, and nothing more',
      actual: [html('phone'), html('desktop')],
      expected: ['<p>phone</p>', '<p>desktop</p>'],
    });
  });
});
