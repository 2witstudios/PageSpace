/**
 * Maintained adapter (LEN-40): the approval card's wire contract, re-exported
 * from the one shared module classic's `lib/ai/tools/env-approval-tools.ts`
 * re-exports too, so the retained card and classic's cannot disagree on a
 * schema. Imago runs no model, so classic's `tool()` binding is not carried.
 * Declare nothing here: `env-approval/retained-parity.test.ts` fails if this
 * file stops being a pure re-export.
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
