/**
 * LEN-39 — the env-bridge core has no import cycle. Before the split,
 * `decide-approval` imported `NormalizedRequest` from `decide-execution`,
 * which imported `findApprovalCoverage` back; the seatbelt imported its shell
 * primitives from the approval matcher. This walks every module's relative
 * imports (type-only ones included: a type cycle is still a cycle) and fails
 * on any loop.
 */
import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const DIR = join(import.meta.dirname, '..');
/** `import … from './x'`, `export … from './x'`, and a side-effect `import './x'`. */
const IMPORT = /^\s*(?:import|export)\b(?:[^;]*?\bfrom)?\s*'\.\/([\w-]+)(?:\.js)?'/gm;

function importsOf(source: string): string[] {
  return [...source.matchAll(IMPORT)].map((match) => match[1] as string);
}

function graph(): Map<string, string[]> {
  const modules = readdirSync(DIR).filter((file) => /\.tsx?$/.test(file));
  const edges = new Map<string, string[]>();
  for (const file of modules) {
    const name = file.replace(/\.tsx?$/, '');
    const source = readFileSync(join(DIR, file), 'utf8');
    edges.set(name, importsOf(source));
  }
  return edges;
}

function findCycle(edges: Map<string, string[]>): string[] | null {
  const state = new Map<string, 'open' | 'done'>();
  const stack: string[] = [];
  const visit = (node: string): string[] | null => {
    if (state.get(node) === 'done') return null;
    if (state.get(node) === 'open') return [...stack.slice(stack.indexOf(node)), node];
    state.set(node, 'open');
    stack.push(node);
    for (const next of edges.get(node) ?? []) {
      const cycle = visit(next);
      if (cycle !== null) return cycle;
    }
    stack.pop();
    state.set(node, 'done');
    return null;
  };
  for (const node of edges.keys()) {
    const cycle = visit(node);
    if (cycle !== null) return cycle;
  }
  return null;
}

describe('env-bridge import graph', () => {
  it('reads the edges it is meant to guard', () => {
    const edges = graph();
    expect(edges.get('decide-execution')).toContain('decide-approval');
    expect(edges.get('always-ask')).toContain('shell-reader');
    expect(edges.get('approval-subjects')).toContain('execution-request');
  });

  it('sees every form of relative import, a side-effect one included, and a cycle closed through it', () => {
    expect(importsOf("import './always-ask';")).toEqual(['always-ask']);
    expect(importsOf("import type { A } from './grant';\nexport { b } from './path-text.js';\nexport * from './shell-reader';")).toEqual(['grant', 'path-text', 'shell-reader']);
    expect(findCycle(new Map([['shell-reader', importsOf("import './always-ask';")], ['always-ask', ['shell-reader']]]))).not.toBeNull();
  });

  it('has no cycle, type-only imports included', () => {
    expect(findCycle(graph())).toBeNull();
  });

  it('the seatbelt does not depend on the approval matcher, and the shell reader depends on neither consumer', () => {
    const edges = graph();
    expect(edges.get('always-ask')).not.toContain('decide-approval');
    expect(edges.get('shell-reader')).toEqual(['path-text']);
    expect(edges.get('path-text')).toEqual([]);
    expect(edges.get('execution-request')).toEqual(['grant']);
  });
});
