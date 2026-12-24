// The apple-app-site-association file, read and matched as iOS does.
import { readFileSync } from 'node:fs';
import path from 'node:path';

type Component = { readonly '/'?: string; readonly '#'?: string; readonly '?'?: Record<string, string>; readonly exclude?: boolean };

const file = path.resolve(__dirname, '../../../../../marketing/public/.well-known/apple-app-site-association');
const aasa = JSON.parse(readFileSync(file, 'utf8')) as {
  applinks: { details: { appIDs: string[]; components: Component[] }[] };
};
const [{ components }] = aasa.applinks.details;
export const [{ appIDs }] = aasa.applinks.details;

/** Apple's matching: components in order, the first that matches decides. `*` is any run, `?*` at least one character. */
export const claims = (link: string): boolean => {
  const url = new URL(link, 'https://pagespace.ai');
  const matches = (pattern: string, value: string) =>
    new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\?/g, '.').replace(/\*/g, '.*')}$`).test(value);
  const hit = components.find((component) =>
    matches(component['/'] ?? '*', url.pathname) &&
    matches(component['#'] ?? '*', url.hash.slice(1)) &&
    Object.entries(component['?'] ?? {}).every(([name, pattern]) => matches(pattern, url.searchParams.get(name) ?? '')));
  return hit !== undefined && hit.exclude !== true;
};
