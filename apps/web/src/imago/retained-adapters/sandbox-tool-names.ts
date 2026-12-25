import { BROWSER_TOOL_NAMES } from '@pagespace/browser-worker/browser-tool-name';
import { SESSION_FAMILY_TOOL_NAMES } from '@/lib/ai/core/session-family-tool-names';
import { SANDBOX_CORE_TOOL_NAMES, SANDBOX_GIT_TOOL_NAMES } from './tool-metadata';

/**
 * The tools an agent's sandbox switch turns on, for the settings screen. The server's set of the same name
 * (`lib/ai/core/tool-filtering.ts`) is the one that counts; it is built from the tools themselves, which a
 * browser cannot load. `sandbox-tool-names.test.ts` fails if the two differ.
 */
export const SANDBOX_TOOL_NAMES: ReadonlySet<string> = new Set([
  ...SANDBOX_CORE_TOOL_NAMES,
  ...SANDBOX_GIT_TOOL_NAMES,
  ...SESSION_FAMILY_TOOL_NAMES,
  ...BROWSER_TOOL_NAMES,
]);
