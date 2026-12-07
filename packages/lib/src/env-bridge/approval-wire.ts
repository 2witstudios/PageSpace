import { z } from 'zod';
import { environmentIdSchema } from '../services/sandbox/environment-directory';
import { APPROVAL_SCOPES } from './decide-approval';

/**
 * The approval click's WIRE CONTRACT (LEN-40): what the `request_env_approval`
 * tool call, the approval card and `POST /api/env-bridge/approvals/<challengeId>`
 * agree on: the tool's name, its input and output schemas, the scopes, the
 * output bounds, the click response and the route's messages.
 *
 * Written once, here, because two apps carry the card: classic
 * (`apps/web`) and Imago's retained copy (`apps/imago/src/retained`). Each
 * app's `lib/ai/tools/env-approval-tools.ts` re-exports this module, so a
 * schema change lands in both by construction. The model-facing `tool()`
 * binding stays in `apps/web`, the only app that runs a model.
 *
 * Pure data: no UI, no fetch, no app import.
 */
export const REQUEST_ENV_APPROVAL_TOOL_NAME = 'request_env_approval';

export const requestEnvApprovalInputSchema = z.object({
  challengeId: z
    .string()
    .min(1)
    .max(128)
    .describe('The challengeId from the local_approval_required tool result, verbatim.'),
  envId: environmentIdSchema.optional().describe('The envId from that same tool result, verbatim.'),
});

/** The scopes the owner may choose on the card: the pure core's own list. `chat` (LEN-3) remembers the answer for this one conversation. */
export const ENV_APPROVAL_SCOPES = APPROVAL_SCOPES;
export type EnvApprovalScope = (typeof ENV_APPROVAL_SCOPES)[number];

/**
 * The output bounds, in UTF-16 code units (what zod's `.max` measures). The
 * approvals route truncates a machine reply to EXACTLY these before it
 * answers the click (Codex P1 on #2583: a ~786 KiB exec_result used to fail
 * the merge and leave the tool call pending, so the turn never resumed).
 * Defined once here so the schema and the route cannot drift.
 */
export const ENV_APPROVAL_STDOUT_MAX_CHARS = 200_000;
export const ENV_APPROVAL_STDERR_MAX_CHARS = 50_000;
// Keep the file preview in whole base64 groups so a truncated prefix remains decodable.
export const ENV_APPROVAL_READ_MAX_BASE64_CHARS = 200_000;

/**
 * What the owner is told when the MACHINE answers `approval_unproven`
 * (`outcome: 'failed'`). Only a daemon that predates one-click approvals
 * (ADR 0010) says it: that software still requires the passkey proof and
 * cannot use a click. Nothing ran and no decision was consumed, so the
 * question is put back — the terminal on that computer can still answer it.
 * The machine's own reason leads, so a reader of a log can join the two.
 */
export const APPROVAL_UNPROVEN_MESSAGE =
  'approval_unproven: this computer is running a version of PageSpace (Desktop, or the pagespace CLI) that predates one-click approvals and still requires the passkey proof, so it cannot use this approval. Update PageSpace on that computer. Until then, the request can only be approved where that software asks for it: in the terminal running "pagespace env connect", if it has one.';

/**
 * The output the CLIENT submits when the owner has answered (validated on the
 * server before it is merged into the persisted assistant message, exactly
 * like an ask_user answer; the length caps bound what a client can inject
 * into model context). `outcome` is what the SERVER answered the click with;
 * `exitCode`/`stdout`/`stderr` are the command's own output when it ran.
 */
export const requestEnvApprovalOutputSchema = z
  .object({
    challengeId: z.string().min(1).max(128),
    outcome: z.enum(['allowed', 'denied', 'expired', 'mismatch', 'unknown', 'not_owner', 'failed']),
    scope: z.enum(ENV_APPROVAL_SCOPES).optional(),
    exitCode: z.number().int().optional(),
    stdout: z.string().max(ENV_APPROVAL_STDOUT_MAX_CHARS).optional(),
    stderr: z.string().max(ENV_APPROVAL_STDERR_MAX_CHARS).optional(),
    truncated: z.boolean().optional(),
    read: z.discriminatedUnion('found', [
      z.object({ found: z.literal(false) }).strict(),
      z.object({
        found: z.literal(true),
        contentB64: z.string().base64().max(ENV_APPROVAL_READ_MAX_BASE64_CHARS),
        truncated: z.boolean(),
      }).strict(),
    ]).optional(),
    error: z.string().max(2_000).optional(),
  })
  .strict();

export type RequestEnvApprovalOutput = z.infer<typeof requestEnvApprovalOutputSchema>;

/**
 * What the approvals route answers a click with (LEN-17): the tool output, plus `restored: true`
 * when the machine did not use the click (`approval_mismatch`, `approval_unproven`) and the server
 * put the still-live question back. Then the click is NOT the owner's final answer: the card keeps
 * the question answerable and submits nothing. Never part of the submitted tool output.
 *
 * `unreachable: true` rides with `restored: true` when the grant never left the server (the
 * computer is not connected, or the send itself failed): nothing ran, and the card says the
 * computer could not be reached instead of reporting the request as failed. A timeout or a dropped
 * connection is NOT unreachable: the machine may already have run it.
 */
export type EnvApprovalClickResponse = RequestEnvApprovalOutput & { restored?: true; unreachable?: true };
