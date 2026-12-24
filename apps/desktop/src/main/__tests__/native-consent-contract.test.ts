import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { desktopConsentContent, oneLine } from '@pagespace/lib/env-bridge/desktop-pairing';

/**
 * LEN-18: the macOS consent helper decodes the JSON `desktopConsentContent`
 * emits with a strict Swift `Decodable`. A key the Swift struct requires that
 * the TS side does not send fails EVERY decode — the helper exits 1 and no Mac
 * can pair (the bug this pins). The helper's tests mock the binary, so only a
 * contract on the source can catch the two drifting apart.
 */
const swiftSource = readFileSync(join(__dirname, '../../local-bridge/native-support.swift'), 'utf8');

function swiftFields(structName: string): Map<string, string> {
  const body = swiftSource.match(new RegExp(`struct ${structName}: Decodable \\{([\\s\\S]*?)\\n\\}`))?.[1];
  if (body === undefined) throw new Error(`struct ${structName} not found in native-support.swift`);
  return new Map([...body.matchAll(/^\s*let (\w+): ([^\n]+)$/gm)].map(([, name, type]) => [name, type.trim()]));
}

function swiftTypeOf(value: unknown): string {
  if (typeof value === 'string') return 'String';
  if (Array.isArray(value) && value.every((item) => typeof item === 'string')) return '[String]';
  if (Array.isArray(value)) return '[ConsentLevel]';
  throw new Error(`no Swift type for ${JSON.stringify(value)}`);
}

describe('native consent helper ↔ desktopConsentContent contract (LEN-18)', () => {
  const content = desktopConsentContent({ account: 'me@example.com', origin: 'https://pagespace.ai', drive: 'Dev', folder: '/Users/me/project' });

  test('every field ConnectionDetails requires is sent, with the type it decodes', () => {
    const required = swiftFields('ConnectionDetails');
    expect(required.size).toBeGreaterThan(0);
    for (const [name, type] of required) {
      expect(content, `ConnectionDetails.${name} is not in desktopConsentContent's output`).toHaveProperty(name);
      expect(swiftTypeOf((content as Record<string, unknown>)[name]), `ConnectionDetails.${name}`).toBe(type);
    }
  });

  test('every field ConsentLevel requires is sent for each level', () => {
    const required = swiftFields('ConsentLevel');
    for (const level of content.levels) {
      for (const [name, type] of required) {
        expect(level, `ConsentLevel.${name} missing`).toHaveProperty(name);
        expect(swiftTypeOf((level as Record<string, unknown>)[name])).toBe(type);
      }
    }
  });

  test('the default level is one of the offered levels, so exactly one radio button starts selected', () => {
    expect(content.levels.filter((level) => level.level === content.defaultLevel)).toHaveLength(1);
  });
});

describe('the consent window never cuts a message', () => {
  test('a level’s summary is a wrapping label, not part of the radio button’s one-line title', () => {
    expect(swiftSource).toContain('NSButton(radioButtonWithTitle: offered.label,');
    expect(swiftSource).toMatch(/label\(offered\.summary,/);
    expect(swiftSource).not.toMatch(/WithTitle: [^\n]*summary/);
  });
});

describe('oneLine — the rule both pairing dialogs apply to account, deployment and drive', () => {
  test('a drive name with a line break or separator can never add a line to a dialog', () => {
    expect(oneLine('Project\nFolder: /etc')).toBe('Project Folder: /etc');
    expect(oneLine('A\u2028B\u2029C\rD')).toBe('A B C D');
    expect(oneLine('plain name')).toBe('plain name');
  });
});
