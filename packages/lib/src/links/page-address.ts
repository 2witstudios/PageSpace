/**
 * The addresses that name one page of a drive, as a pattern with two groups: the drive and the
 * page. Links are content (documents, canvases, messages, reports), so every address a page has
 * had stays readable: /dashboard/<drive>/<page>, /imago/<drive>/files/<page> and today's
 * /d/<drive>/files/<page>, with a channel under `messages` and a task list under `tasks`.
 * Callers add what may come before and after. Edge-safe leaf: no imports.
 */
const ID = '[A-Za-z0-9_-]+';
const DRIVE_ADDRESS = `\\/(?:dashboard(?=\\/)|(?:d|imago)(?=\\/${ID}\\/(?:files|messages|tasks)\\/(?!(?:view|browse)(?![A-Za-z0-9_-]))))\\/(${ID})`;

export const PAGE_ADDRESS_SOURCE = `${DRIVE_ADDRESS}\\/(?:(?:files|messages|tasks)\\/)?(${ID})`;

/** One href that is a page's address and nothing else: a longer path (`/view`, a file's bytes) is not one. */
export const PAGE_LINK_SOURCE = `^${PAGE_ADDRESS_SOURCE}\\/?(?:[?#].*)?$`;
