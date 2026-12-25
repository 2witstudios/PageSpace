// @vitest-environment node
import { expect, it } from 'vitest';
import { SANDBOX_TOOL_NAMES as serverNames } from '@/lib/ai/core/tool-filtering';
import { SANDBOX_TOOL_NAMES } from './sandbox-tool-names';

it('the settings screen hides exactly the tools the server strips when the sandbox is off', () => {
  expect([...SANDBOX_TOOL_NAMES].sort()).toEqual([...serverNames].sort());
});
