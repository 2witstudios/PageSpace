import { tool } from 'ai';
import { toModelOutputForEnvApproval } from '../core/sandbox-file-output';
import { REQUEST_ENV_APPROVAL_TOOL_NAME, requestEnvApprovalInputSchema } from '@pagespace/lib/env-bridge/approval-wire';

/**
 * The wire contract (tool name, schemas, scopes, bounds, the click response
 * and the route's messages) lives once in `@pagespace/lib/env-bridge/approval-wire`,
 * shared with Imago's retained card (LEN-40). This module adds only the
 * model-facing `tool()` binding.
 */
export {
  APPROVAL_UNPROVEN_MESSAGE,
  ENV_APPROVAL_READ_MAX_BASE64_CHARS,
  ENV_APPROVAL_SCOPES,
  ENV_APPROVAL_STDERR_MAX_CHARS,
  ENV_APPROVAL_STDOUT_MAX_CHARS,
  REQUEST_ENV_APPROVAL_TOOL_NAME,
  requestEnvApprovalInputSchema,
  requestEnvApprovalOutputSchema,
  type EnvApprovalClickResponse,
  type EnvApprovalScope,
  type RequestEnvApprovalOutput,
} from '@pagespace/lib/env-bridge/approval-wire';

/**
 * `request_env_approval` — the Tier B click, as a tool (GA wave 2, leaf 5).
 *
 * When a request reaches a LOCAL environment whose machine froze it under a
 * challenge (`local_approval_required` from the sandbox tool runners), the
 * agent calls this tool with the challenge id and STOPS. The chat renders an
 * approval card that fetches the frozen request from the server — the exact
 * normalised command, working directory, environment and limits the MACHINE
 * signed — and the environment's OWNER clicks Allow or Deny. The click
 * re-issues the request to the machine as a fresh grant carrying a
 * server-signed approval intent; the machine byte-compares it against what it
 * froze and runs it only on a match. The outcome comes back as this tool's
 * result and the turn resumes.
 *
 * **Deliberately NOT `ask_user`.** An `ask_user` answer is model-visible free
 * text; it is not an authorization artefact and nothing may treat it as one.
 * Here the authorization never passes through the model or the tool output at
 * all: it is the owner's authenticated click at `POST /api/env-bridge/approvals/
 * <challengeId>`, checked against `drive_env_local.ownerId`, then signed by
 * the server and verified by the machine. The tool output only REPORTS what
 * happened. A test asserts this module never imports the ask_user module.
 *
 * Client-side: no `execute`. Injected at route level ONLY when the session is
 * bound to a local environment, and — exactly as `ask_user` — kept out of
 * `baseTools`, the `tool_search` catalog and the `execute_tool` dispatch map.
 */
export const envApprovalTools = {
  [REQUEST_ENV_APPROVAL_TOOL_NAME]: tool({
    description:
      'Ask the local environment\'s owner to approve a request the machine has frozen. Use it ONLY when a sandbox tool ' +
      'answered reason local_approval_required with a challengeId; pass that challengeId and envId verbatim. The owner sees the exact ' +
      'command the machine froze and clicks Allow or Deny in the chat; the machine then runs exactly that request, or nothing. ' +
      'After calling this tool, STOP — do not call finish or any other tool; your turn ends and resumes when the owner answers. ' +
      'The result reports the outcome (allowed | denied | expired | mismatch | unknown | not_owner | failed) and, when it ran, ' +
      'the command\'s exit code and output or the file read result. A completed read includes whether the file was found and its text, or the image itself, or what kind of file it is. ' +
      'Do not retry or rephrase the original command while an approval is pending.',
    inputSchema: requestEnvApprovalInputSchema,
    // guardToolResultMedia replaces this for a model that can't be shown images.
    toModelOutput: ({ output }) => toModelOutputForEnvApproval(output, true),
  }),
};
