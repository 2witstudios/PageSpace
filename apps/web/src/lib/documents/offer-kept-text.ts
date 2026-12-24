import { toast } from 'sonner';
import type { KeptText } from '@/lib/documents/kept-text';

const plainText = (html: string): string =>
  Array.from(new DOMParser().parseFromString(html, 'text/html').body.childNodes, (node) => node.textContent ?? '').join('\n').trim();

/** For text that was not saved to a page that has changed since: the page stays as it is, and its writer can copy theirs. */
export const offerKeptText = (pageId: string, { text, mayWrite }: KeptText): void => {
  const id = `kept-text-${pageId}`;
  toast.warning('This description changed since you wrote text here that was not saved.', {
    id,
    duration: Infinity,
    action: {
      label: 'Copy my text',
      onClick: () => {
        if (!mayWrite()) return;
        // Missing on plain HTTP, which a self-hosted install may use.
        const copied: Promise<void> = navigator.clipboard?.writeText(plainText(text)) ?? Promise.reject(new Error('No clipboard'));
        copied.then(
          () => toast.success('Copied.', { id, duration: 4000, action: undefined }),
          () => toast.error('Could not copy your text.', { id: `${id}-failed` }),
        );
      },
    },
  });
};
