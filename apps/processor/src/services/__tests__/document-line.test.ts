import { describe, expect, it } from 'vitest';
import { documentLine, inLineIfLarge } from '../document-line';

const MIB = 1024 * 1024;

/** Whether work of this size starts while a document is being read. */
async function startsBesideADocument(sizeBytes: number): Promise<boolean> {
  let finish = () => {};
  const document = documentLine.run(() => new Promise<void>((resolve) => { finish = resolve; }));
  let started = false;
  const work = inLineIfLarge(sizeBytes, async () => { started = true; });
  await new Promise((resolve) => setTimeout(resolve, 10));
  const beside = started;
  finish();
  await Promise.all([document, work]);
  expect(started).toBe(true);
  return beside;
}

describe('inLineIfLarge', () => {
  it('makes a large file wait for a document to be done', async () => {
    expect(await startsBesideADocument(100 * MIB)).toBe(false);
  });

  it('lets an ordinary one through', async () => {
    expect(await startsBesideADocument(5 * MIB)).toBe(true);
  });
});
