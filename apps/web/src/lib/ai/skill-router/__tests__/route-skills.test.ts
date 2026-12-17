import { describe, it, expect, vi } from 'vitest';
import type { UIMessage } from 'ai';
import { routeSkills, createVectorCache } from '../route-skills';
import type { Embedder } from '../embedder';
import type { Decider } from '../deciders/types';

const user = (text: string): UIMessage => ({ id: text, role: 'user', parts: [{ type: 'text', text }] });

const skills = [
  { trigger: 'canvas-websites', description: 'Builds websites.', examples: ['landing page'] },
  { trigger: 'spreadsheets', description: 'Edits sheets.', examples: ['budget'] },
  { trigger: 'task-management', description: 'Tasks.', examples: ['todo'] },
];

/** Embeds by keyword: a query mentioning "site" points at canvas-websites. */
function fakeEmbedder(delayMs = 0): Embedder & { documentCalls: string[][] } {
  const vec = (text: string) => [
    /site|landing|websites/i.test(text) ? 1 : 0,
    /sheet|budget/i.test(text) ? 1 : 0,
    /task|todo/i.test(text) ? 1 : 0.01,
  ];
  const documentCalls: string[][] = [];
  const wait = () => new Promise((r) => setTimeout(r, delayMs));
  return {
    model: 'fake-embed',
    documentCalls,
    async embedQuery(text) {
      await wait();
      return vec(text);
    },
    async embedDocuments(texts) {
      documentCalls.push([...texts]);
      await wait();
      return texts.map(vec);
    },
  };
}

function fakeDecider(p: Record<string, number>, version = 'fake:v1', delayMs = 0): Decider & { seen: string[][] } {
  const seen: string[][] = [];
  return {
    kind: 'fake',
    seen,
    async decide({ candidates }, signal) {
      seen.push(candidates.map((c) => c.trigger));
      await new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, delayMs);
        signal?.addEventListener('abort', () => {
          clearTimeout(timer);
          reject(new Error('aborted'));
        });
      });
      return { modelVersion: version, probabilities: new Map(Object.entries(p)) };
    },
  };
}

const calibrations = { 'fake-embed|fake:v1': { minCosine: 0.5, tau: 0.8 } };

describe('routeSkills', () => {
  it('selects a skill when both the cosine and the calibrated probability clear the thresholds', async () => {
    const outcome = await routeSkills({
      messages: [user('build me a landing site')],
      skills,
      embedder: fakeEmbedder(),
      decider: fakeDecider({ 'canvas-websites': 0.95, spreadsheets: 0.9 }),
      calibrations,
      cache: createVectorCache(),
    });
    expect(outcome.status).toBe('selected');
    expect(outcome.selected).toEqual(['canvas-websites']);
    expect(outcome.modelVersion).toBe('fake:v1');
  });

  it('abstains when the decision model says no', async () => {
    const outcome = await routeSkills({
      messages: [user('build me a landing site')],
      skills,
      embedder: fakeEmbedder(),
      decider: fakeDecider({ 'canvas-websites': 0.3 }),
      calibrations,
      cache: createVectorCache(),
    });
    expect(outcome).toMatchObject({ status: 'abstained', selected: [] });
  });

  it('abstains when the answering model version has no fitted thresholds', async () => {
    const outcome = await routeSkills({
      messages: [user('build me a landing site')],
      skills,
      embedder: fakeEmbedder(),
      decider: fakeDecider({ 'canvas-websites': 0.99 }, 'fake:v2'),
      calibrations,
      cache: createVectorCache(),
    });
    expect(outcome).toMatchObject({ status: 'uncalibrated', selected: [] });
  });

  it('fails open on the deadline and aborts the in-flight call', async () => {
    const decider = fakeDecider({ 'canvas-websites': 0.99 }, 'fake:v1', 5_000);
    const outcome = await routeSkills({
      messages: [user('build me a landing site')],
      skills,
      embedder: fakeEmbedder(),
      decider,
      calibrations,
      cache: createVectorCache(),
      timeoutMs: 30,
    });
    expect(outcome).toMatchObject({ status: 'timeout', selected: [] });
    expect(outcome.latencyMs).toBeLessThan(1_000);
  });

  it('fails open on an embedder or decider error', async () => {
    const broken: Embedder = { model: 'fake-embed', embedQuery: vi.fn().mockRejectedValue(new Error('down')), embedDocuments: async () => [] };
    const outcome = await routeSkills({
      messages: [user('build me a site')],
      skills,
      embedder: broken,
      decider: fakeDecider({}),
      calibrations,
      cache: createVectorCache(),
    });
    expect(outcome).toMatchObject({ status: 'error', selected: [] });
  });

  it('does nothing without a user message or without candidate skills', async () => {
    const base = { embedder: fakeEmbedder(), decider: fakeDecider({}), calibrations, cache: createVectorCache() };
    expect((await routeSkills({ ...base, messages: [], skills })).status).toBe('no-query');
    expect((await routeSkills({ ...base, messages: [user('hi')], skills: [] })).status).toBe('no-skills');
  });

  it('embeds each skill document once and reuses the vector on later turns', async () => {
    const embedder = fakeEmbedder();
    const cache = createVectorCache();
    const input = { skills, embedder, decider: fakeDecider({}), calibrations, cache };
    await routeSkills({ ...input, messages: [user('a site')] });
    await routeSkills({ ...input, messages: [user('a budget sheet')] });
    expect(embedder.documentCalls).toHaveLength(1);
    // An edited skill is a new document: only it is re-embedded.
    await routeSkills({ ...input, skills: [{ ...skills[0], description: 'Builds websites and forms.' }, ...skills.slice(1)], messages: [user('a site')] });
    expect(embedder.documentCalls).toHaveLength(2);
    expect(embedder.documentCalls[1]).toHaveLength(1);
  });

  it('only asks the decider about the shortlist', async () => {
    const decider = fakeDecider({});
    await routeSkills({
      messages: [user('a site')],
      skills,
      embedder: fakeEmbedder(),
      decider,
      calibrations,
      cache: createVectorCache(),
      shortlistSize: 2,
    });
    expect(decider.seen[0]).toHaveLength(2);
    expect(decider.seen[0][0]).toBe('canvas-websites');
  });

  it('reports every scored candidate for shadow logging and offline evaluation', async () => {
    const outcome = await routeSkills({
      messages: [user('a site')],
      skills,
      embedder: fakeEmbedder(),
      decider: fakeDecider({ 'canvas-websites': 0.9 }),
      calibrations,
      cache: createVectorCache(),
    });
    expect(outcome.candidates?.find((c) => c.trigger === 'canvas-websites')).toMatchObject({ p: 0.9 });
    expect(outcome.candidates?.find((c) => c.trigger === 'spreadsheets')).toMatchObject({ p: 0 });
  });
});
