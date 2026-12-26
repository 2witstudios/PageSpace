/** A rerun of failed jobs uploads its artifacts again: what a later job downloads must not be the ones of the attempt before. */
import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { matchesGlob, resolve } from 'node:path';
import { parse } from 'yaml';

interface Step { uses?: string; with?: { name?: string; pattern?: string; overwrite?: boolean } }
interface Workflow { jobs: Record<string, { steps?: Step[] }> }

const folder = resolve(__dirname, '../../.github/workflows');
/** `${{ matrix.shard }}` and the like stand for one value. */
const plain = (name: string) => name.replace(/\$\{\{.*?\}\}/g, 'x');

/** The uploads a job of the same workflow downloads. A download without a name or pattern takes them all. */
function downloaded(file: string): Step[] {
  const { jobs } = parse(readFileSync(resolve(folder, file), 'utf8'), { merge: true }) as Workflow;
  const steps = Object.values(jobs).flatMap((job) => job.steps ?? []);
  const wanted = steps.filter((step) => step.uses?.startsWith('actions/download-artifact@')).map((step) => plain(step.with?.name ?? step.with?.pattern ?? '*'));
  return steps.filter((step) => step.uses?.startsWith('actions/upload-artifact@') && wanted.some((pattern) => matchesGlob(plain(step.with?.name ?? 'artifact'), pattern)));
}

describe('artifacts that a later job downloads', () => {
  const files = readdirSync(folder).filter((file) => file.endsWith('.yml'));

  it('should be replaced by a rerun', () => {
    const kept = files.flatMap((file) => downloaded(file).filter((step) => step.with?.overwrite !== true).map((step) => `${file}: ${step.with?.name}`));
    expect(kept).toEqual([]);
  });

  it('should include the results of the shards', () => {
    expect(downloaded('ci.yml').map((step) => step.with?.name)).toEqual(expect.arrayContaining(['web-blobs-${{ matrix.shard }}', 'e2e-build', 'playwright-json-results-${{ matrix.shard }}']));
  });
});
