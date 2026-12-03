import { expect, it } from 'vitest';
import { makePagePreview } from '../page-preview';

const page = { id: 'page', driveId: 'drive', title: 'Notes', type: 'DOCUMENT', contentClipped: false };

it('extracts decoded text with line breaks and skips non-visible HTML content', () => {
  const content = '<p>A &amp; B<br>C</p><script>Hidden script text</script><style>Hidden style text</style><template>Hidden template text</template><p>&lt;example&gt;</p>';
  const preview = makePagePreview({ ...page, content, contentMode: 'html' }, null, []);
  expect(preview.excerpt).toBe('A & B\nC\n\n<example>');
  expect(preview.hasMore).toBe(false);
});

it('preserves markdown as text and clips a long excerpt', () => {
  const content = '## Notes\n' + 'x'.repeat(1200);
  const preview = makePagePreview({ ...page, content, contentMode: 'markdown' }, null, []);
  expect(preview.excerpt).toBe(content.slice(0, 1000));
  expect(preview.hasMore).toBe(true);
});
