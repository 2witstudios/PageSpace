/**
 * Provider gating for the chat model pickers.
 *
 * Regression guard for the Dec 2026 picker break: the curated-catalog refactor
 * (1d17ff34a) filtered providers through canChooseModelProvider, which only
 * admitted OpenRouter-backed vendors and the on-prem local fallbacks — silently
 * dropping the direct-plan providers (glm, anthropic_direct) from every picker,
 * admins included. Direct plans keep their own deployment credentials, so they
 * must be offered wherever their key is set; the admin gate hides them from
 * non-admins instead.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// getChatModelChoices consults the org policy (POL-8); no drive under test restricts anything.
vi.mock('../org-model-policy', () => ({ offeredModels: vi.fn(async () => null) }));

import { offeredModels } from '../org-model-policy';
import { canChooseModelProvider, getChatModelChoices, isModelProviderAvailable } from '../model-choices';

const ENV_KEYS = [
  'OPENROUTER_DEFAULT_API_KEY',
  'GLM_CODER_DEFAULT_API_KEY',
  'ANTHROPIC_DEFAULT_API_KEY',
] as const;

function withDirectPlanKeys() {
  process.env.OPENROUTER_DEFAULT_API_KEY = 'or-key';
  process.env.GLM_CODER_DEFAULT_API_KEY = 'glm-key';
  process.env.ANTHROPIC_DEFAULT_API_KEY = 'sk-ant-key';
}

describe('provider gating', () => {
  beforeEach(() => {
    for (const key of ENV_KEYS) delete process.env[key];
  });
  afterEach(() => {
    for (const key of ENV_KEYS) delete process.env[key];
    vi.mocked(offeredModels).mockClear();
  });

  describe('canChooseModelProvider', () => {
    it('admits the OpenRouter-backed cloud vendors', () => {
      withDirectPlanKeys();
      expect(canChooseModelProvider('anthropic')).toBe(true);
      expect(canChooseModelProvider('openai')).toBe(true);
      expect(canChooseModelProvider('zai')).toBe(true);
    });

    it('admits the direct-plan providers even though their backend is not openrouter', () => {
      withDirectPlanKeys();
      expect(canChooseModelProvider('glm')).toBe(true);
      expect(canChooseModelProvider('anthropic_direct')).toBe(true);
    });

    it('admits direct plans regardless of OpenRouter availability', () => {
      // No OPENROUTER_DEFAULT_API_KEY: choosability is backend-based, so the OpenRouter-backed
      // vendors stay "choosable" but unavailable — isSelectableProvider gates them out. The
      // direct plans must remain choosable AND available on their own credentials alone.
      process.env.GLM_CODER_DEFAULT_API_KEY = 'glm-key';
      process.env.ANTHROPIC_DEFAULT_API_KEY = 'sk-ant-key';
      expect(canChooseModelProvider('glm')).toBe(true);
      expect(canChooseModelProvider('anthropic_direct')).toBe(true);
      expect(isModelProviderAvailable('glm')).toBe(true);
      expect(isModelProviderAvailable('anthropic_direct')).toBe(true);
      expect(isModelProviderAvailable('anthropic')).toBe(false);
    });

    it('still refuses providers that are neither OpenRouter-backed, direct plans, nor on-prem', () => {
      withDirectPlanKeys();
      expect(canChooseModelProvider('ollama')).toBe(false);
    });
  });

  describe('isModelProviderAvailable', () => {
    it('keys the direct plans on their own credentials', () => {
      process.env.OPENROUTER_DEFAULT_API_KEY = 'or-key';
      expect(isModelProviderAvailable('glm')).toBe(false);
      process.env.GLM_CODER_DEFAULT_API_KEY = 'glm-key';
      expect(isModelProviderAvailable('glm')).toBe(true);
      expect(isModelProviderAvailable('anthropic_direct')).toBe(false);
      process.env.ANTHROPIC_DEFAULT_API_KEY = 'sk-ant-key';
      expect(isModelProviderAvailable('anthropic_direct')).toBe(true);
    });
  });

  describe('getChatModelChoices', () => {
    it('offers the direct plans to an admin', async () => {
      withDirectPlanKeys();
      const choices = await getChatModelChoices({
        userId: 'user-1',
        isAdmin: true,
        driveId: null,
        currentProvider: 'anthropic',
        currentModel: 'anthropic/claude-haiku-5.5',
      });
      const providers = new Set(choices.map((c) => c.provider));
      expect(providers.has('glm')).toBe(true);
      expect(providers.has('anthropic_direct')).toBe(true);
    });

    it('hides the admin-only providers from non-admins while keeping the public catalog', async () => {
      withDirectPlanKeys();
      const choices = await getChatModelChoices({
        userId: 'user-2',
        isAdmin: false,
        driveId: null,
        currentProvider: 'anthropic',
        currentModel: 'anthropic/claude-haiku-5.5',
      });
      const providers = new Set(choices.map((c) => c.provider));
      expect(providers.has('glm')).toBe(false);
      expect(providers.has('anthropic_direct')).toBe(false);
      expect(providers.has('anthropic')).toBe(true);
      expect(providers.has('zai')).toBe(true);
    });

    it('hides direct plans from admins too when their deployment key is missing', async () => {
      process.env.OPENROUTER_DEFAULT_API_KEY = 'or-key';
      const choices = await getChatModelChoices({
        userId: 'user-1',
        isAdmin: true,
        driveId: null,
        currentProvider: 'anthropic',
        currentModel: 'anthropic/claude-haiku-5.5',
      });
      const providers = new Set(choices.map((c) => c.provider));
      expect(providers.has('glm')).toBe(false);
      expect(providers.has('anthropic_direct')).toBe(false);
      expect(providers.has('anthropic')).toBe(true);
    });
  });
});
