/**
 * BYOK (ADR 0009): whose key the content a tool context carries was made on. Every hand-off (a consult, a session
 * worker, an image, a transcript read) asks this one question.
 */
import { describe, expect, it } from 'vitest';
import { upstreamKeySource } from '../tool-model-context';

describe('upstreamKeySource', () => {
  it('given a model run, should answer its key; a person-triggered run, the key its gate decided', () => {
    expect([
      upstreamKeySource({ modelKeySource: 'user_key', runsModel: true, aiProvider: 'openrouter', aiModel: 'm' }),
      upstreamKeySource({ gatedKeySource: 'managed' }),
    ]).toEqual(['user_key', 'managed']);
  });

  it('given a run that judges a model but names no key (voice), should answer PageSpace\'s key; a context that runs no model, nothing', () => {
    expect([upstreamKeySource({ aiProvider: 'openai', aiModel: 'gpt-realtime' }), upstreamKeySource({}), upstreamKeySource(undefined)]).toEqual(['managed', undefined, undefined]);
  });
});
