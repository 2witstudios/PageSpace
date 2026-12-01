import { describe, it, expect } from 'vitest';
import { createHash } from 'node:crypto';
import type { UserId } from '../../grant';
import { canonicalizeInferenceRequest, isModelKeyAccount, MAX_INFERENCE_BODY_BYTES, MODEL_KEY_PROVIDER_SLUG, modelKeyApprovalPolicy, decideModelKeyInput, modelKeyLockKey, modelKeyTenantUserId } from '../model-key';
import { decideApproval } from '../../decide-approval';

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const body = JSON.stringify({ model: 'anthropic/claude-sonnet-5.5', messages: [{ role: 'user', content: 'hi' }], stream: true });

describe('canonicalizeInferenceRequest', () => {
  it('given a chat-completions body, should pin POST to OpenRouter, digest the exact bytes and bind the model', () => {
    const actual = canonicalizeInferenceRequest({ body, sha256 });
    expect(actual.ok && { ...actual.canonical, bodySha256: actual.canonical.bodySha256 === sha256(new TextEncoder().encode(body)) }).toEqual({
      channel: 'inference-executor',
      method: 'POST',
      origin: 'https://openrouter.ai:443',
      path: '/api/v1/chat/completions',
      query: [],
      headers: [['content-type', 'application/json']],
      bodySha256: true,
      resources: [['model', 'anthropic/claude-sonnet-5.5']],
      operation: { class: 'write', name: 'openrouter.chat_completion' },
    });
  });

  it('given one changed byte, should produce a different digest', () => {
    const a = canonicalizeInferenceRequest({ body, sha256 });
    const b = canonicalizeInferenceRequest({ body: body.replace('hi', 'ho'), sha256 });
    expect(a.ok && b.ok && a.canonical.bodySha256 !== b.canonical.bodySha256).toBe(true);
  });

  it('given a body that is not a JSON object, has no usable model, or is too large, should refuse', () => {
    const actual = [
      canonicalizeInferenceRequest({ body: 'nope', sha256 }),
      canonicalizeInferenceRequest({ body: '[1]', sha256 }),
      canonicalizeInferenceRequest({ body: JSON.stringify({ model: '' }), sha256 }),
      canonicalizeInferenceRequest({ body: JSON.stringify({ model: 'a b' }), sha256 }),
      canonicalizeInferenceRequest({ body: JSON.stringify({ model: 'm', pad: 'x'.repeat(MAX_INFERENCE_BODY_BYTES) }), sha256 }),
    ];
    expect(actual).toEqual([
      { ok: false, reason: 'body_not_json' },
      { ok: false, reason: 'body_not_json' },
      { ok: false, reason: 'model_invalid' },
      { ok: false, reason: 'model_invalid' },
      { ok: false, reason: 'body_too_large' },
    ]);
  });
});

describe('canonicalizeInferenceRequest (key check)', () => {
  it('given the key check, should pin a bodiless GET to /api/v1/key as a read', () => {
    const actual = canonicalizeInferenceRequest({ body: '', sha256, call: 'key_info' });
    expect(actual.ok && [actual.canonical.method, actual.canonical.path, actual.canonical.operation, actual.canonical.resources]).toEqual(['GET', '/api/v1/key', { class: 'read', name: 'openrouter.key_info' }, []]);
  });

  it('given a body with the key check, should refuse it', () => {
    const actual = canonicalizeInferenceRequest({ body: '{"x":1}', sha256, call: 'key_info' });
    expect(actual).toEqual({ ok: false, reason: 'body_not_json' });
  });

  it('given a chat grant presented as a key check, should digest differently', () => {
    const chat = canonicalizeInferenceRequest({ body, sha256 });
    const check = canonicalizeInferenceRequest({ body: '', sha256, call: 'key_info' });
    expect(chat.ok && check.ok && chat.canonical.operation.name !== check.canonical.operation.name).toBe(true);
  });
});

describe('modelKeyApprovalPolicy', () => {
  const policy = modelKeyApprovalPolicy({ approver: 'u1' as UserId });
  const canonical = (() => {
    const verdict = canonicalizeInferenceRequest({ body, sha256 });
    if (!verdict.ok) throw new Error('fixture');
    return verdict.canonical;
  })();
  const decide = (usage: { usesThisHour: number; bytesOutThisHour: number; concurrent: number }, origin = canonical.origin) =>
    decideApproval({ operation: canonical.operation, restrictions: {}, delegationScope: policy.scope, policy, requestDigest: 'd' as never, origin, resources: canonical.resources, now: 1, usage });

  it('given a model call within the limits, should allow it by policy without asking', () => {
    expect(decide({ usesThisHour: 0, bytesOutThisHour: 0, concurrent: 0 })).toEqual({ kind: 'policy' });
  });

  it('given the hourly or concurrency ceiling reached, should refuse rather than ask', () => {
    expect([decide({ usesThisHour: 1200, bytesOutThisHour: 0, concurrent: 0 }), decide({ usesThisHour: 0, bytesOutThisHour: 0, concurrent: 12 })]).toEqual([
      { kind: 'refuse', reason: 'limits_exceeded' },
      { kind: 'refuse', reason: 'limits_exceeded' },
    ]);
  });

  it('given any other origin, should be outside the delegated scope', () => {
    expect(decide({ usesThisHour: 0, bytesOutThisHour: 0, concurrent: 0 }, 'https://evil.example' as never)).toEqual({ kind: 'refuse', reason: 'out_of_scope' });
  });
});

describe('isModelKeyAccount', () => {
  it('given the reserved slug, should be a model key; any other slug or none, should not', () => {
    expect([isModelKeyAccount({ providerSlug: MODEL_KEY_PROVIDER_SLUG }), isModelKeyAccount({ providerSlug: 'google' }), isModelKeyAccount({ providerSlug: null })]).toEqual([true, false, false]);
  });
});

describe('decideModelKeyInput', () => {
  it('given a pasted OpenRouter key with surrounding whitespace, should accept it trimmed', () => {
    const key = `sk-or-v1-${'a'.repeat(32)}`;
    expect(decideModelKeyInput({ apiKey: `  ${key}\n` })).toEqual({ ok: true, apiKey: key });
  });

  it('given anything that is not an OpenRouter key (another vendor\'s, too short, unprintable, not a string), should refuse it as key_invalid', () => {
    const inputs: unknown[] = [`sk-ant-${'a'.repeat(32)}`, 'sk-or-short', `sk-or-v1-${'a'.repeat(20)}\u0000`, 42, null];
    expect(inputs.map((apiKey) => decideModelKeyInput({ apiKey }))).toEqual(inputs.map(() => ({ ok: false, reason: 'key_invalid' })));
  });
});

describe('modelKeyLockKey / modelKeyTenantUserId', () => {
  it('given a person, should name their model-key lock; given a tenant, should name its person only when it is a person\'s', () => {
    expect([modelKeyLockKey('u1'), modelKeyTenantUserId('user:u1'), modelKeyTenantUserId('user:'), modelKeyTenantUserId('drive:d1')]).toEqual(['model-key:user:u1', 'u1', null, null]);
  });
});
