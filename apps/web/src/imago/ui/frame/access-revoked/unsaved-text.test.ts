// @vitest-environment jsdom
import { describe, test } from 'vitest';
import { assert } from 'riteway/vitest';
import { copyableText } from './unsaved-text';

describe('copyableText()', () => {
  test('each kind of page', () => {
    const html = '<h1>Plan</h1><p>Ship <strong>it</strong><br>today</p><script>x()</script>';
    assert({
      given: 'a written document, a markdown one, a canvas and a sheet',
      should: 'give the words, the markdown, the source, and nothing for the sheet',
      actual: [
        copyableText({ content: '<h1>Plan</h1><p>Ship <strong>it</strong><br>today</p>', contentMode: 'html' }, 'DOCUMENT'),
        copyableText({ content: '# Plan', contentMode: 'markdown' }, 'DOCUMENT'),
        copyableText({ content: html, contentMode: 'html' }, 'CANVAS'),
        copyableText({ content: '#%PAGESPACE_SHEETDOC', contentMode: 'html' }, 'SHEET'),
      ],
      expected: ['Plan\nShip it\ntoday', '# Plan', html, null],
    });
  });
});
