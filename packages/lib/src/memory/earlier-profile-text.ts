import type { MemoryField } from './memory-pages';

/**
 * An ordinary page in a person's Memory folder with profile text from before their memory pages
 * (`moveProfileToMemoryPages`). No pointer leads to it: it is not part of the profile, and not protected.
 */
export const EARLIER_PROFILE_TEXT_TITLE = 'Earlier profile text';

export function earlierProfileText(texts: readonly { field: MemoryField; text: string }[], titles: Record<MemoryField, string>): string {
  return [
    'This is profile text from before your memory pages. It is not part of your profile now, and you can delete this page.',
    ...texts.map(({ field, text }) => `## ${titles[field]}\n\n${text}`),
  ].join('\n\n');
}
