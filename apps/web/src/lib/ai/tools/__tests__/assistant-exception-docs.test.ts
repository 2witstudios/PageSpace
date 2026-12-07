/**
 * The exception a settings row calls "Your assistant" is the global one, and
 * it must say whose it is. The built-in Imago runs as a page conversation
 * (ADR 0007) and, read as an ordinary page agent, was never reached by it: an
 * owner who cut their assistant off had cut off only the Classic one. The
 * records say so now — the ADR, the posture document and the customer page —
 * and this pins the sentence on each, so none of them quietly narrows again.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const repoRoot = join(__dirname, '../../../../../../..');
const read = (path: string) => readFileSync(join(repoRoot, path), 'utf8');

const posture = read('docs/security/local-environment-bridge.md');
const customerPage = read('apps/marketing/src/app/docs/security/local-environments/page.tsx');
const adr = read('docs/adr/0011-local-environment-access-levels.md');

// The customer page is hard-wrapped, so a phrase may break across lines: match on whitespace runs.
const phrase = (text: string) => new RegExp(text.split(' ').join('\\s+'));

describe('"Your assistant" in an exception names both assistants', () => {
  it('the ADR records that the owner’s built-in Imago is answered as the global assistant, from one shared definition', () => {
    expect(adr).toMatch(/Who "their own" assistant is/);
    expect(adr).toMatch(phrase('the Classic assistant and the built-in Imago'));
    expect(adr).toContain('apps/web/src/lib/drive-envs/asking-agent.ts');
  });

  it('the posture document says the same', () => {
    expect(posture).toMatch(phrase('"Their assistant" is the built-in Imago as well as the Classic assistant'));
    expect(posture).toMatch(phrase('A conversation that names no assistant — a drive chat, an API thread with no page — is named by no exception'));
  });

  it('the customer page tells the person the exception covers Imago and the Classic assistant', () => {
    expect(customerPage).toMatch(phrase('your assistant — Imago or the Classic assistant — or one agent page'));
  });
});
