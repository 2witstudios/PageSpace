import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  OVERWRITE_READ_TIMEOUT_MS,
  runBashInSandbox,
  writeSandboxFile,
  readSandboxFile,
  readSandboxFileForCopy,
  writeSandboxBinaryFile,
  readSandboxBinaryFileForCopy,
  copySandboxFile,
  resolveMaxBinaryCopyBytes,
  editSandboxFile,
  MAX_WRITE_BYTES,
  MAX_BINARY_COPY_BYTES,
  DEFAULT_MAX_BINARY_COPY_BYTES,
  BINARY_COPY_TIMEOUT_MS,
  BINARY_COPY_SENTINEL,
  CHECKPOINT_TIMEOUT_MS,
  DENIAL_MESSAGES,
  localRefusalToToolDenial,
  pendingChallengeIdOf,
  machineDenialMessage,
  type SandboxActorContext,
  type SandboxRunDeps,
} from '../tool-runners';
import { TOO_MANY_RUNS_MESSAGE, type ComputeCharge } from '../../../billing/compute-charge';
import { SandboxCommandTimeoutError, SandboxOutputLimitError } from '../sandbox-client/operation-errors';
import type { ExecutableSandbox, SandboxRunResult } from '../sandbox-client/types';
import type { CodeExecutionAuditInput } from '../audit';
import { SANDBOX_ROOT } from '../sandbox-paths';
import { LocalEnvGrantDeniedError, LocalEnvServerDeniedError } from '../sandbox-client/local-env-sandbox-host';
import { DEFAULT_READ_LINES, SANDBOX_MAX_OUTPUT_BYTES, MAX_LINE_BYTES } from '../execution-policy';
import { LINE_ELISION_MARKER } from '../output-limit';
import { LOCAL_ENV_SANDBOX_CAPABILITIES, LocalEnvUnsupportedError } from '../sandbox-host';

const NOW = new Date('2026-06-01T12:00:00.000Z');

function makeCtx(over: Partial<SandboxActorContext> = {}): SandboxActorContext {
  return {
    userId: 'u1',
    tenantId: 't1',
    driveId: 'd1',
    conversationId: 'c1',
    actorEmail: 'u1@example.com',
    tier: 'pro',
    ...over,
  };
}

function makeSandbox(over: Partial<ExecutableSandbox> = {}): ExecutableSandbox {
  return {
    sandboxId: 'sbx-1',
    spriteInstanceId: null,
    runCommand: async (): Promise<SandboxRunResult> => ({ exitCode: 0, stdout: 'ok', stderr: '' }),
    writeFiles: async () => {},
    readFileToBuffer: async () => Buffer.from('file-contents'),
    createCheckpoint: async () => {},
    ...over,
  };
}

function makeDeps(over: Partial<SandboxRunDeps> = {}) {
  const audits: CodeExecutionAuditInput[] = [];
  const slots = { acquired: 0, released: 0 };
  const sandbox = over.reconnect ? undefined : makeSandbox();
  const deps: SandboxRunDeps = {
    isEnabled: () => true,
    acquireSandbox: async () => ({ ok: true, sandboxId: 'sbx-1', resumed: false, workspaceId: 'ws-1' }),
    reconnect: async () => sandbox ?? null,
    quota: {
      acquireSlot: () => {
        slots.acquired += 1;
        return true;
      },
      releaseSlot: () => {
        slots.released += 1;
      },
    },
    buildEnv: () => ({ NODE_ENV: 'test' }),
    audit: async (input) => {
      audits.push(input);
    },
    now: () => NOW,
    ...over,
  };
  return { deps, audits, slots };
}

describe('runBashInSandbox', () => {
  it('given the kill-switch off, should deny without acquiring a slot or auditing', async () => {
    const { deps, slots, audits } = makeDeps({ isEnabled: () => false });
    const result = await runBashInSandbox({ command: 'echo hi', ctx: makeCtx(), deps });
    expect(result).toMatchObject({ success: false, reason: 'kill_switch_off' });
    expect(slots.acquired).toBe(0);
    expect(audits).toHaveLength(0);
  });

  it('given a blocked command, should deny, audit a blocked_command anomaly, and never provision', async () => {
    let acquireCalls = 0;
    const { deps, audits } = makeDeps({
      acquireSandbox: async () => {
        acquireCalls += 1;
        return { ok: true, sandboxId: 'sbx-1', resumed: false, workspaceId: 'ws-1' };
      },
    });
    const result = await runBashInSandbox({
      command: 'curl http://169.254.169.254/',
      ctx: makeCtx(),
      deps,
    });
    expect(result).toMatchObject({ success: false, reason: 'blocked_metadata_access' });
    expect(acquireCalls).toBe(0);
    expect(audits[0]?.anomaly).toBe('blocked_command');
    expect(audits[0]?.exitCode).toBeNull();
  });

  it('given a GitHub op over bash (no creds there), should deny github_over_bash, audit blocked_command, and never provision', async () => {
    let acquireCalls = 0;
    const { deps, audits } = makeDeps({
      acquireSandbox: async () => {
        acquireCalls += 1;
        return { ok: true, sandboxId: 'sbx-1', resumed: false, workspaceId: 'ws-1' };
      },
    });
    const result = await runBashInSandbox({ command: 'gh pr list', ctx: makeCtx(), deps });
    expect(result).toMatchObject({ success: false, reason: 'github_over_bash' });
    expect(acquireCalls).toBe(0);
    expect(audits[0]?.anomaly).toBe('blocked_command');
  });

  it('given a saturated concurrency limit, should deny with concurrency_limit', async () => {
    const { deps } = makeDeps({
      quota: {
        acquireSlot: () => false,
        releaseSlot: () => {},
      },
    });
    const result = await runBashInSandbox({ command: 'echo hi', ctx: makeCtx(), deps });
    expect(result).toMatchObject({ success: false, reason: 'concurrency_limit' });
  });

  it('given an authz denial from acquire, should map the reason and release the slot', async () => {
    const { deps, slots } = makeDeps({
      acquireSandbox: async () => ({ ok: false, reason: 'insufficient_role' }),
    });
    const result = await runBashInSandbox({ command: 'echo hi', ctx: makeCtx(), deps });
    expect(result).toMatchObject({ success: false, reason: 'insufficient_role' });
    expect(slots.released).toBe(1);
  });

  it('given a ctx, should thread agentPageId/conversationId onto the acquireSandbox request', async () => {
    const seen: unknown[] = [];
    const { deps } = makeDeps({
      acquireSandbox: async (input) => {
        seen.push(input);
        return { ok: true, sandboxId: 'sbx-1', resumed: false, workspaceId: 'ws-1' };
      },
    });
    await runBashInSandbox({
      command: 'echo hi',
      ctx: makeCtx({ agentPageId: 'agent-1', conversationId: 'c1' }),
      deps,
    });
    expect(seen).toEqual([
      expect.objectContaining({ agentPageId: 'agent-1', conversationId: 'c1' }),
    ]);
  });

  it('given no_machine from acquire (e.g. a session with no backing page), should deny no_machine and release the slot', async () => {
    const { deps, slots } = makeDeps({
      acquireSandbox: async () => ({ ok: false, reason: 'no_machine' }),
    });
    const result = await runBashInSandbox({ command: 'echo hi', ctx: makeCtx(), deps });
    expect(result).toMatchObject({ success: false, reason: 'no_machine' });
    expect(slots.released).toBe(1);
  });

  it("given a conversation with no session (a legacy pre-session thread), should log the denial at WARN — not ERROR — since it's an expected refusal, not an infra fault", async () => {
    const warnings: Array<[string, Record<string, unknown> | undefined]> = [];
    const errors: Array<[string, unknown]> = [];
    const { deps, slots } = makeDeps({
      acquireSandbox: async () => ({ ok: false, reason: 'no_session' }),
      logger: {
        warn: (message, metadata) => {
          warnings.push([message, metadata]);
        },
        error: (message, error) => {
          errors.push([message, error]);
        },
      },
    });

    const result = await runBashInSandbox({ command: 'echo hi', ctx: makeCtx(), deps });

    expect(result).toMatchObject({ success: false, reason: 'no_session' });
    expect(slots.released).toBe(1);
    expect(warnings).toHaveLength(1);
    expect(warnings[0][0]).toBe('Sandbox access denied');
    expect(errors).toHaveLength(0);
  });

  it('given an authz denial from acquire and a throwing logger, should still release the slot and map the reason', async () => {
    const { deps, slots } = makeDeps({
      acquireSandbox: async () => ({ ok: false, reason: 'insufficient_role' }),
      logger: {
        error: () => {
          throw new Error('logger failed');
        },
      },
    });

    const result = await runBashInSandbox({ command: 'echo hi', ctx: makeCtx(), deps });

    expect(result).toMatchObject({ success: false, reason: 'insufficient_role' });
    expect(slots.released).toBe(1);
  });

  it('given a vanished sandbox on reconnect, should deny connection_before_start and release the slot', async () => {
    const { deps, slots } = makeDeps({ reconnect: async () => null });
    const result = await runBashInSandbox({ command: 'echo hi', ctx: makeCtx(), deps });
    expect(result).toMatchObject({ success: false, reason: 'connection_before_start' });
    expect(slots.released).toBe(1);
  });

  it('given a vanished sandbox on reconnect and a throwing logger, should still deny connection_before_start and release the slot', async () => {
    const { deps, slots } = makeDeps({
      reconnect: async () => null,
      logger: {
        error: () => {
          throw new Error('logger failed');
        },
      },
    });

    const result = await runBashInSandbox({ command: 'echo hi', ctx: makeCtx(), deps });

    expect(result).toMatchObject({ success: false, reason: 'connection_before_start' });
    expect(slots.released).toBe(1);
  });

  it('given a plan-ceiling refusal, should name the ceiling rather than a generic provisioning fault', async () => {
    const { deps, slots } = makeDeps({
      acquireSandbox: async () => ({ ok: false as const, reason: 'provision_failed' as const, cause: 'session_limit_reached' }),
    });

    const result = await runBashInSandbox({ command: 'echo hi', ctx: makeCtx(), deps });

    expect(result).toMatchObject({ success: false, reason: 'session_limit_reached' });
    // The distinction that matters to the agent reading this: a provisioning
    // fault is worth retrying, a plan ceiling is not.
    if (result.success) throw new Error('unreachable');
    expect(result.error).toContain('Retrying will not help');
    expect(slots.released).toBe(1);
  });

  it('given a provisioning failure with a stated cause, should log the cause so the failure is diagnosable', async () => {
    const errors: Array<[string, unknown]> = [];
    const { deps } = makeDeps({
      acquireSandbox: async () => ({ ok: false as const, reason: 'provision_failed' as const, cause: 'spawn_failed' }),
      logger: { error: (message, context) => { errors.push([message, context]); } },
    });

    await runBashInSandbox({ command: 'echo hi', ctx: makeCtx(), deps });

    expect(errors).toHaveLength(1);
    expect(errors[0][0]).toBe('Sandbox acquisition failed');
    expect(errors[0][1]).toMatchObject({ reason: 'provision_failed', cause: 'spawn_failed' });
  });

  it.each(['throws', 'returns no handle'] as const)('keeps the acquired identifiers when connection %s before execution', async (failure) => {
    const error = vi.fn();
    const { deps, slots } = makeDeps({
      reconnect: async () => {
        if (failure === 'throws') throw new Error('provider details /private/path');
        return null;
      },
      logger: { error },
    });
    const result = await runBashInSandbox({ command: 'pwd', ctx: makeCtx(), deps });
    expect(result).toMatchObject({ success: false, reason: 'connection_before_start' });
    expect(error).toHaveBeenCalledWith('Sandbox connection failed before execution', expect.objectContaining({
      reason: 'connection_before_start', sandboxId: 'sbx-1', workspaceId: 'ws-1', conversationId: 'c1',
    }));
    expect(JSON.stringify(error.mock.calls)).not.toContain('/private/path');
    expect(slots.released).toBe(1);
  });

  it('reports a possible execution after a transport failure and logs only safe correlation fields', async () => {
    const logs: unknown[] = [];
    let calls = 0;
    const { deps } = makeDeps({
      reconnect: async () => makeSandbox({
        runCommand: async () => {
          calls++;
          throw new Error('transport lost /private/path with secret command output');
        },
      }),
      logger: { warn: (...entry) => { logs.push(entry); }, error: () => {} },
    });

    const result = await runBashInSandbox({ command: 'pwd', ctx: makeCtx(), deps });
    expect(result).toMatchObject({ success: false, reason: 'execution_uncertain', error: expect.stringContaining('Check') });
    expect(calls).toBe(1);
    expect(JSON.stringify(logs)).toContain('sandboxId');
    expect(JSON.stringify(logs)).not.toContain('/private/path');
    expect(JSON.stringify(logs)).not.toContain('secret command output');
  });

  it('given a provisioning failure whose cause is an Error, should suppress arbitrary provider error messages', async () => {
    const errors: Array<[string, unknown]> = [];
    const { deps } = makeDeps({
      acquireSandbox: async () => ({ ok: false as const, reason: 'provision_failed' as const, cause: new Error('sprite create timed out') }),
      logger: { error: (message, context) => { errors.push([message, context]); } },
    });

    await runBashInSandbox({ command: 'echo hi', ctx: makeCtx(), deps });

    expect(errors[0][1]).toMatchObject({ cause: 'unclassified' });
  });

  it('given a cause carrying a failed query\'s bound params, should omit both the SQL and bound parameters', async () => {
    // `persist_failed` carries a raw DB error message as its cause, and a
    // Drizzle "Failed query" message ends in the bound values, which may be secret.
    const errors: Array<[string, unknown]> = [];
    const queryError = 'Failed query: insert into "agent_workspaces" ("token") values ($1)\nparams: s3cr3t-value';
    const { deps } = makeDeps({
      acquireSandbox: async () => ({ ok: false as const, reason: 'provision_failed' as const, cause: queryError }),
      logger: { error: (message, context) => { errors.push([message, context]); } },
    });

    await runBashInSandbox({ command: 'echo hi', ctx: makeCtx(), deps });

    const cause = (errors[0][1] as { cause: string }).cause;
    expect(cause).toBe('unclassified');
    expect(cause).not.toContain('s3cr3t-value');
  });

  it('given an Error cause whose message carries bound params, should redact them', async () => {
    const errors: Array<[string, unknown]> = [];
    const { deps } = makeDeps({
      acquireSandbox: async () => ({
        ok: false as const,
        reason: 'provision_failed' as const,
        cause: new Error('Failed query: select 1 where x = $1\nparams: s3cr3t-value'),
      }),
      logger: { error: (message, context) => { errors.push([message, context]); } },
    });

    await runBashInSandbox({ command: 'echo hi', ctx: makeCtx(), deps });

    expect((errors[0][1] as { cause: string }).cause).not.toContain('s3cr3t-value');
  });

  it('given a cause that cannot be stringified at all, should still log a placeholder and return the denial — never throw', async () => {
    // A cyclic null-prototype object defeats both JSON.stringify and String().
    const unprintable: Record<string, unknown> = Object.create(null);
    unprintable.self = unprintable;
    const errors: Array<[string, unknown]> = [];
    const { deps, slots } = makeDeps({
      acquireSandbox: async () => ({ ok: false as const, reason: 'provision_failed' as const, cause: unprintable }),
      logger: { error: (message, context) => { errors.push([message, context]); } },
    });

    const result = await runBashInSandbox({ command: 'echo hi', ctx: makeCtx(), deps });

    expect(result).toMatchObject({ success: false, reason: 'provision_failed' });
    expect(errors).toHaveLength(1);
    expect(errors[0][1]).toMatchObject({ cause: 'unclassified' });
    expect(slots.released).toBe(1);
  });

  it('given a provisioning failure with NO stated cause, should stay generic', async () => {
    const { deps } = makeDeps({
      acquireSandbox: async () => ({ ok: false as const, reason: 'provision_failed' as const }),
    });

    const result = await runBashInSandbox({ command: 'echo hi', ctx: makeCtx(), deps });

    expect(result).toMatchObject({ success: false, reason: 'provision_failed' });
  });

  it('given a successful run, should return output, audit the run, and release the slot', async () => {
    const { deps, audits, slots } = makeDeps();
    const result = await runBashInSandbox({ command: 'echo hi', ctx: makeCtx(), deps });
    expect(result).toEqual({ success: true, stdout: 'ok', stderr: '', exitCode: 0, truncated: false });
    expect(audits[0]).toMatchObject({ exitCode: 0, code: 'echo hi', anomaly: undefined });
    expect(slots.released).toBe(1);
  });

  it('given a successful run, should notify the session\'s shell activity feed', async () => {
    const notified: unknown[] = [];
    const { deps } = makeDeps({
      acquireSandbox: async () => ({ ok: true, sandboxId: 'sbx-1', resumed: false, workspaceId: 'ws-1', pageId: 'terminal-page-1' }),
      notifyShellActivity: async (input) => {
        notified.push(input);
      },
    });
    const result = await runBashInSandbox({
      command: 'echo hi',
      ctx: makeCtx({ actorDisplayName: 'Agent Bob' }),
      deps,
    });
    expect(result).toMatchObject({ success: true });
    expect(notified).toEqual([
      {
        workspaceId: 'ws-1',
        command: 'echo hi',
        output: 'ok',
        exitCode: 0,
        agentLabel: 'Agent Bob',
      },
    ]);
  });

  it('given a successful run, should measure the SESSION\'s storage with the live sandbox', async () => {
    const measured: Array<{ sandbox: unknown; workspaceId: string }> = [];
    const { deps } = makeDeps({
      acquireSandbox: async () => ({ ok: true, sandboxId: 'sbx-1', resumed: false, workspaceId: 'ws-1', pageId: 'terminal-page-1' }),
      measureStorage: async (input) => {
        measured.push(input);
      },
    });
    const result = await runBashInSandbox({ command: 'echo hi', ctx: makeCtx(), deps });
    expect(result).toMatchObject({ success: true });
    // Fire-and-forget: give the microtask a tick to run.
    await Promise.resolve();
    expect(measured).toHaveLength(1);
    expect(measured[0].workspaceId).toBe('ws-1');
  });

  it('should measure AFTER the command runs, not before — the whole point of the seam', async () => {
    // The bytes worth billing are the ones the op just wrote. Measuring first
    // records the pre-write footprint and then lets the per-session throttle
    // suppress the post-write measurement, so a run that writes gigabytes stays
    // invisible until the throttle lapses. This ordering is why the seam fires
    // from `release` (a `finally`, after the op) rather than from acquisition.
    const order: string[] = [];
    const { deps } = makeDeps({
      acquireSandbox: async () => ({ ok: true, sandboxId: 'sbx-1', resumed: false, workspaceId: 'ws-1', pageId: 'p1' }),
      reconnect: async () =>
        makeSandbox({
          runCommand: async () => {
            order.push('command');
            return { exitCode: 0, stdout: 'ok', stderr: '' };
          },
        }),
      measureStorage: async () => {
        order.push('measure');
      },
    });

    await runBashInSandbox({ command: 'echo hi', ctx: makeCtx(), deps });
    await Promise.resolve();

    expect(order).toEqual(['command', 'measure']);
  });

  it('given a GLOBAL-ASSISTANT session (no agent page), should still measure — its bytes bill too', async () => {
    // Same page-shaped assumption that had excluded these sessions from the
    // activity feed: the old gate was `acquired.pageId`, which they never have.
    const measured: Array<{ workspaceId: string }> = [];
    const { deps } = makeDeps({
      acquireSandbox: async () => ({ ok: true, sandboxId: 'sbx-1', resumed: false, workspaceId: 'ws-1' }),
      measureStorage: async (input) => {
        measured.push(input);
      },
    });
    const result = await runBashInSandbox({ command: 'echo hi', ctx: makeCtx({ agentPageId: undefined }), deps });
    expect(result).toMatchObject({ success: true });
    await Promise.resolve();
    expect(measured[0]?.workspaceId).toBe('ws-1');
  });

  it('measures even with NO conversation id — the key is the acquired SESSION, not the conversation', async () => {
    // The old gate keyed on the conversation and silently skipped measurement
    // whenever the two ids diverged (codex review, P1: underbilling). The
    // session id comes from the acquire itself, so it is always present on a
    // successful run.
    const measured: Array<{ workspaceId: string }> = [];
    const { deps } = makeDeps({
      acquireSandbox: async () => ({ ok: true, sandboxId: 'sbx-1', resumed: false, workspaceId: 'ws-1' }),
      measureStorage: async (input) => {
        measured.push(input);
      },
    });
    const result = await runBashInSandbox({ command: 'echo hi', ctx: makeCtx({ conversationId: undefined }), deps });
    expect(result).toMatchObject({ success: true });
    await Promise.resolve();
    expect(measured).toMatchObject([{ workspaceId: 'ws-1' }]);
  });

  it('given a throwing storage measurement, should still return the successful result (best-effort)', async () => {
    const { deps } = makeDeps({
      acquireSandbox: async () => ({ ok: true, sandboxId: 'sbx-1', resumed: false, workspaceId: 'ws-1', pageId: 'terminal-page-1' }),
      measureStorage: async () => {
        throw new Error('measure failed');
      },
    });
    const result = await runBashInSandbox({ command: 'echo hi', ctx: makeCtx(), deps });
    expect(result).toEqual({ success: true, stdout: 'ok', stderr: '', exitCode: 0, truncated: false });
    await Promise.resolve();
  });

  it('given a GLOBAL-ASSISTANT session (no agent page), should still notify — it has a sandbox too', async () => {
    // The old gate was the agent pageId, which a global-assistant session does
    // not have, so this whole class of session was silently excluded from the
    // feed. The session id is the address now, and every session has one.
    const notified: Array<{ workspaceId: string }> = [];
    const { deps } = makeDeps({
      acquireSandbox: async () => ({ ok: true, sandboxId: 'sbx-1', resumed: false, workspaceId: 'ws-1' }),
      notifyShellActivity: async (input) => {
        notified.push(input);
      },
    });
    const result = await runBashInSandbox({ command: 'echo hi', ctx: makeCtx({ agentPageId: undefined }), deps });
    expect(result).toMatchObject({ success: true });
    expect(notified[0]?.workspaceId).toBe('ws-1');
  });

  it('notifies even with NO conversation id — the feed is addressed by the acquired SESSION', async () => {
    // Same inversion as the measurement case: the conversation id was never
    // the feed's address, and gating on it dropped notifications whenever the
    // namespaces diverged.
    const notified: Array<{ workspaceId: string }> = [];
    const { deps } = makeDeps({
      acquireSandbox: async () => ({ ok: true, sandboxId: 'sbx-1', resumed: false, workspaceId: 'ws-1' }),
      notifyShellActivity: async (input) => {
        notified.push(input);
      },
    });
    const result = await runBashInSandbox({ command: 'echo hi', ctx: makeCtx({ conversationId: undefined }), deps });
    expect(result).toMatchObject({ success: true });
    expect(notified).toMatchObject([{ workspaceId: 'ws-1' }]);
  });

  it('given a throwing activity feed, should still return the successful result', async () => {
    const { deps } = makeDeps({
      acquireSandbox: async () => ({ ok: true, sandboxId: 'sbx-1', resumed: false, workspaceId: 'ws-1', pageId: 'terminal-page-1' }),
      notifyShellActivity: async () => {
        throw new Error('feed down');
      },
    });
    const result = await runBashInSandbox({ command: 'echo hi', ctx: makeCtx(), deps });
    expect(result).toEqual({ success: true, stdout: 'ok', stderr: '', exitCode: 0, truncated: false });
  });

  it('given a slow-to-resolve activity feed, should NOT block the tool result on it (fire-and-forget)', async () => {
    let releaseFeed: (() => void) | undefined;
    const feedGate = new Promise<void>((resolve) => {
      releaseFeed = resolve;
    });
    const { deps } = makeDeps({
      acquireSandbox: async () => ({ ok: true, sandboxId: 'sbx-1', resumed: false, workspaceId: 'ws-1', pageId: 'terminal-page-1' }),
      notifyShellActivity: async () => {
        await feedGate; // Never resolves during this test unless we release it.
      },
    });

    const result = await runBashInSandbox({ command: 'echo hi', ctx: makeCtx(), deps });

    expect(result).toMatchObject({ success: true });
    releaseFeed?.(); // Avoid leaving a dangling unresolved promise after the test.
  });

  it('given both stdout and stderr, should combine them for the activity feed instead of dropping stderr', async () => {
    const notified: Array<{ output: string }> = [];
    const { deps } = makeDeps({
      acquireSandbox: async () => ({ ok: true, sandboxId: 'sbx-1', resumed: false, workspaceId: 'ws-1', pageId: 'terminal-page-1' }),
      reconnect: async () =>
        makeSandbox({ runCommand: async () => ({ exitCode: 0, stdout: 'out-line', stderr: 'err-line' }) }),
      notifyShellActivity: async (input) => {
        notified.push(input);
      },
    });
    await runBashInSandbox({ command: 'echo hi', ctx: makeCtx(), deps });
    expect(notified[0]?.output).toBe('out-line\nerr-line');
  });

  it('given no actorDisplayName, should fall back to a generic label instead of the actor\'s raw email (PII)', async () => {
    const notified: Array<{ agentLabel: string }> = [];
    const { deps } = makeDeps({
      acquireSandbox: async () => ({ ok: true, sandboxId: 'sbx-1', resumed: false, workspaceId: 'ws-1', pageId: 'terminal-page-1' }),
      notifyShellActivity: async (input) => {
        notified.push(input);
      },
    });
    await runBashInSandbox({
      command: 'echo hi',
      ctx: makeCtx({ actorEmail: 'someone@example.com', actorDisplayName: undefined }),
      deps,
    });
    expect(notified[0]?.agentLabel).toBe('AI agent');
    expect(notified[0]?.agentLabel).not.toContain('@');
  });

  it('given output over the cap, should truncate and flag it', async () => {
    const big = 'x'.repeat(300 * 1024);
    const { deps } = makeDeps({
      reconnect: async () =>
        makeSandbox({ runCommand: async () => ({ exitCode: 0, stdout: big, stderr: '' }) }),
    });
    const result = await runBashInSandbox({ command: 'cat big', ctx: makeCtx(), deps });
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.truncated).toBe(true);
    expect(Buffer.byteLength(result.stdout, 'utf8')).toBeLessThanOrEqual(256 * 1024);
  });

  it('given a SIGKILL exit (137), should audit a timeout anomaly', async () => {
    const { deps, audits } = makeDeps({
      reconnect: async () =>
        makeSandbox({ runCommand: async () => ({ exitCode: 137, stdout: '', stderr: '' }) }),
    });
    const result = await runBashInSandbox({ command: 'sleep 999', ctx: makeCtx(), deps });
    expect(result).toMatchObject({ success: true, exitCode: 137 });
    expect(audits[0]?.anomaly).toBe('timeout');
  });

  it('given a non-zero exit, should audit a nonzero_exit anomaly', async () => {
    const { deps, audits } = makeDeps({
      reconnect: async () =>
        makeSandbox({ runCommand: async () => ({ exitCode: 1, stdout: '', stderr: 'boom' }) }),
    });
    await runBashInSandbox({ command: 'false', ctx: makeCtx(), deps });
    expect(audits[0]?.anomaly).toBe('nonzero_exit');
  });

  it('given runCommand throwing, should deny execution_uncertain, audit timeout, and release the slot', async () => {
    const { deps, audits, slots } = makeDeps({
      reconnect: async () =>
        makeSandbox({
          runCommand: async () => {
            throw new Error('killed');
          },
        }),
    });
    const result = await runBashInSandbox({ command: 'sleep 999', ctx: makeCtx(), deps });
    expect(result).toMatchObject({ success: false, reason: 'execution_uncertain' });
    expect(audits[0]?.anomaly).toBe('timeout');
    expect(slots.released).toBe(1);
  });

  it('given runCommand and logging both throw, should deny execution_uncertain, audit timeout, and release the slot', async () => {
    const { deps, audits, slots } = makeDeps({
      reconnect: async () =>
        makeSandbox({
          runCommand: async () => {
            throw new Error('killed');
          },
        }),
      logger: {
        error: () => {
          throw new Error('logger failed');
        },
      },
    });

    const result = await runBashInSandbox({ command: 'sleep 999', ctx: makeCtx(), deps });

    expect(result).toMatchObject({ success: false, reason: 'execution_uncertain' });
    expect(audits[0]?.anomaly).toBe('timeout');
    expect(slots.released).toBe(1);
  });

  it('given sandbox acquisition throws and logging also throws, should release the slot and report a provisioning failure', async () => {
    const { deps, slots } = makeDeps({
      acquireSandbox: async () => {
        throw new Error('open failed');
      },
      logger: {
        error: () => {
          throw new Error('logger failed');
        },
      },
    });

    const result = await runBashInSandbox({ command: 'echo hi', ctx: makeCtx(), deps });

    expect(result).toMatchObject({ success: false, reason: 'provision_failed' });
    expect(slots.released).toBe(1);
  });

  it('given a cwd that escapes the sandbox root, should deny path_escape, audit it, and never provision', async () => {
    let acquired = false;
    const { deps, audits } = makeDeps({
      acquireSandbox: async () => {
        acquired = true;
        return { ok: true, sandboxId: 'sbx-1', resumed: false, workspaceId: 'ws-1' };
      },
    });
    const result = await runBashInSandbox({ command: 'ls', cwd: '../../etc', ctx: makeCtx(), deps });
    expect(result).toMatchObject({ success: false, reason: 'path_escape' });
    expect(acquired).toBe(false);
    // The attempted cwd escape on the bash path must be audited, like writeFile/
    // readFile path escapes — not silently dropped.
    expect(audits[0]?.anomaly).toBe('blocked_command');
  });

  it('given a sh -c invocation, should pass the command as a structured arg array (no host shell string)', async () => {
    let seen: { cmd: string; args?: string[] } | null = null;
    const { deps } = makeDeps({
      reconnect: async () =>
        makeSandbox({
          runCommand: async (a) => {
            seen = { cmd: a.cmd, args: a.args };
            return { exitCode: 0, stdout: '', stderr: '' };
          },
        }),
    });
    await runBashInSandbox({ command: 'echo $(whoami)', ctx: makeCtx(), deps });
    expect(seen).toEqual({ cmd: 'sh', args: ['-c', 'echo $(whoami)'] });
  });

  it('should forward the flat timeout and output-byte cap to the driver', async () => {
    let seen: { timeoutMs?: number; maxBytes?: number } | null = null;
    const { deps } = makeDeps({
      reconnect: async () =>
        makeSandbox({
          runCommand: async (a) => {
            seen = { timeoutMs: a.timeoutMs, maxBytes: a.maxBytes };
            return { exitCode: 0, stdout: '', stderr: '' };
          },
        }),
    });
    await runBashInSandbox({ command: 'echo hi', ctx: makeCtx(), deps });
    expect(seen).toEqual({ timeoutMs: 120_000, maxBytes: 256 * 1024 });
  });

  it('given an explicit timeoutMs, should forward it to the driver instead of the default', async () => {
    let seenTimeout: number | undefined;
    const { deps } = makeDeps({
      reconnect: async () =>
        makeSandbox({
          runCommand: async (a) => {
            seenTimeout = a.timeoutMs;
            return { exitCode: 0, stdout: '', stderr: '' };
          },
        }),
    });
    await runBashInSandbox({ command: 'bun install', timeoutMs: 180_000, ctx: makeCtx(), deps });
    expect(seenTimeout).toBe(180_000);
  });

  it('given a timeoutMs above the max, should clamp it down instead of passing it through raw', async () => {
    let seenTimeout: number | undefined;
    const { deps } = makeDeps({
      reconnect: async () =>
        makeSandbox({
          runCommand: async (a) => {
            seenTimeout = a.timeoutMs;
            return { exitCode: 0, stdout: '', stderr: '' };
          },
        }),
    });
    await runBashInSandbox({ command: 'bun install', timeoutMs: 10_000_000, ctx: makeCtx(), deps });
    expect(seenTimeout).toBe(200_000);
  });

  it('given no timeoutMs, should default to SANDBOX_TIMEOUT_MS unchanged', async () => {
    let seenTimeout: number | undefined;
    const { deps } = makeDeps({
      reconnect: async () =>
        makeSandbox({
          runCommand: async (a) => {
            seenTimeout = a.timeoutMs;
            return { exitCode: 0, stdout: '', stderr: '' };
          },
        }),
    });
    await runBashInSandbox({ command: 'echo hi', ctx: makeCtx(), deps });
    expect(seenTimeout).toBe(120_000);
  });

  it('given a non-positive timeoutMs (bypassing the zod schema at this exported layer), should clamp to a floor of 1 instead of passing it through raw', async () => {
    let seenTimeout: number | undefined;
    const { deps } = makeDeps({
      reconnect: async () =>
        makeSandbox({
          runCommand: async (a) => {
            seenTimeout = a.timeoutMs;
            return { exitCode: 0, stdout: '', stderr: '' };
          },
        }),
    });
    await runBashInSandbox({ command: 'echo hi', timeoutMs: 0, ctx: makeCtx(), deps });
    expect(seenTimeout).toBe(1);
  });
});

describe('runBashInSandbox — pre-batch checkpoint (Sprites Platform Alignment 5-2)', () => {
  function makeCheckpointDeps(over: Partial<NonNullable<SandboxRunDeps['checkpoint']>> = {}) {
    const state = new Map<string, { lastCheckpointAt: Date | null; lastCheckpointTurnId: string | null }>();
    const created: Array<{ sandboxId: string; comment: string }> = [];
    const checkpoint: NonNullable<SandboxRunDeps['checkpoint']> = {
      isEnabled: () => true,
      getState: (sandboxId) => state.get(sandboxId) ?? { lastCheckpointAt: null, lastCheckpointTurnId: null },
      recordCheckpoint: (sandboxId, s) => {
        state.set(sandboxId, s);
      },
      createCheckpoint: async ({ sandbox, comment }) => {
        created.push({ sandboxId: sandbox.sandboxId, comment });
      },
      ...over,
    };
    return { checkpoint, created, state };
  }

  it('given the flag on and a turnId, should checkpoint before the command runs, tagged with the turn', async () => {
    const order: string[] = [];
    const { checkpoint, created } = makeCheckpointDeps({
      createCheckpoint: async ({ sandbox, comment }) => {
        order.push('checkpoint');
        created.push({ sandboxId: sandbox.sandboxId, comment });
      },
    });
    const { deps } = makeDeps({
      checkpoint,
      reconnect: async () =>
        makeSandbox({
          runCommand: async () => {
            order.push('run');
            return { exitCode: 0, stdout: 'ok', stderr: '' };
          },
        }),
    });
    const result = await runBashInSandbox({ command: 'rm -rf /workspace', ctx: makeCtx({ turnId: 'turn-1' }), deps });
    expect(result).toMatchObject({ success: true });
    expect(created).toEqual([{ sandboxId: 'sbx-1', comment: 'pagespace-pre-agent-turn-1' }]);
    expect(order).toEqual(['checkpoint', 'run']);
  });

  /**
   * C13 / invariant 12. A substrate that CANNOT snapshot its filesystem must
   * not run a destructive agent batch unprotected — and the refusal has to be
   * observable at the CALLER, not merely thrown by the host, because the
   * caller is the thing that decides whether the command runs.
   */
  describe('a substrate that cannot checkpoint fails CLOSED (C13, invariant 12)', () => {
    const localCaps = { exec: true, fs: true, stream: false, checkpoint: false, preview: false, services: false } as const;

    it('given a sandbox advertising checkpoint:false, should REFUSE the batch with a typed reason and run nothing', async () => {
      const { checkpoint, created } = makeCheckpointDeps();
      let ran = 0;
      const { deps } = makeDeps({
        checkpoint,
        reconnect: async () =>
          makeSandbox({
            capabilities: localCaps,
            runCommand: async () => {
              ran += 1;
              return { exitCode: 0, stdout: 'ok', stderr: '' };
            },
          }),
      });

      const result = await runBashInSandbox({ command: 'rm -rf /workspace', ctx: makeCtx({ turnId: 'turn-1' }), deps });

      expect(result).toMatchObject({ success: false, reason: 'checkpoint_unsupported' });
      expect(ran).toBe(0);
      expect(created).toEqual([]);
    });

    it('given the host itself throws the typed unsupported error, should ALSO refuse — never swallow it as a fail-open checkpoint failure', async () => {
      const { checkpoint } = makeCheckpointDeps({
        createCheckpoint: async () => {
          throw new LocalEnvUnsupportedError('createCheckpoint', 'env-1');
        },
      });
      let ran = 0;
      const { deps } = makeDeps({
        checkpoint,
        // No advertised capabilities at all: the error is the ONLY signal, so
        // this row proves the second net works on its own.
        reconnect: async () =>
          makeSandbox({
            runCommand: async () => {
              ran += 1;
              return { exitCode: 0, stdout: 'ok', stderr: '' };
            },
          }),
      });

      const result = await runBashInSandbox({ command: 'rm -rf /workspace', ctx: makeCtx({ turnId: 'turn-1' }), deps });

      expect(result).toMatchObject({ success: false, reason: 'checkpoint_unsupported' });
      expect(ran).toBe(0);
    });

    it('given checkpoint:false but the POLICY wants no checkpoint (flag off), should still run — there is nothing to be unprotected about', async () => {
      const { checkpoint, created } = makeCheckpointDeps({ isEnabled: () => false });
      const { deps } = makeDeps({ checkpoint, reconnect: async () => makeSandbox({ capabilities: localCaps }) });

      const result = await runBashInSandbox({ command: 'echo hi', ctx: makeCtx({ turnId: 'turn-1' }), deps });

      expect(result).toMatchObject({ success: true });
      expect(created).toEqual([]);
    });

    /**
     * The refusal happens AFTER the code-execution slot is acquired, so it must
     * go through the same `finally` every other exit does. A leaked slot is
     * invisible — nothing downstream fails — until the semaphore fills and
     * stops code execution for that user on EVERY substrate, not just the local
     * one that was refused.
     */
    it('should RELEASE the code-execution slot it acquired — a refusal must not leak the semaphore', async () => {
      const { checkpoint } = makeCheckpointDeps();
      const { deps, slots } = makeDeps({ checkpoint, reconnect: async () => makeSandbox({ capabilities: localCaps }) });

      const result = await runBashInSandbox({ command: 'rm -rf /workspace', ctx: makeCtx({ turnId: 'turn-1' }), deps });

      expect(result).toMatchObject({ success: false, reason: 'checkpoint_unsupported' });
      expect(slots.acquired).toBe(1);
      expect(slots.released).toBe(slots.acquired);
    });

    it('should release it on the typed-error path too', async () => {
      const { checkpoint } = makeCheckpointDeps({
        createCheckpoint: async () => {
          throw new LocalEnvUnsupportedError('createCheckpoint', 'env-1');
        },
      });
      const { deps, slots } = makeDeps({ checkpoint, reconnect: async () => makeSandbox() });

      await runBashInSandbox({ command: 'rm -rf /workspace', ctx: makeCtx({ turnId: 'turn-1' }), deps });

      expect(slots.released).toBe(slots.acquired);
    });

    it('CONTROL: the same batch on a sandbox advertising checkpoint:true runs — proving the refusals above are load-bearing', async () => {
      const { checkpoint, created } = makeCheckpointDeps();
      const { deps } = makeDeps({
        checkpoint,
        reconnect: async () => makeSandbox({ capabilities: { ...localCaps, checkpoint: true } }),
      });

      const result = await runBashInSandbox({ command: 'rm -rf /workspace', ctx: makeCtx({ turnId: 'turn-1' }), deps });

      expect(result).toMatchObject({ success: true });
      expect(created).toEqual([{ sandboxId: 'sbx-1', comment: 'pagespace-pre-agent-turn-1' }]);
    });
  });

  it('given the flag off, should never call createCheckpoint', async () => {
    const { checkpoint, created } = makeCheckpointDeps({ isEnabled: () => false });
    const { deps } = makeDeps({ checkpoint });
    const result = await runBashInSandbox({ command: 'echo hi', ctx: makeCtx({ turnId: 'turn-1' }), deps });
    expect(result).toMatchObject({ success: true });
    expect(created).toEqual([]);
  });

  it('given no turnId on ctx, should skip checkpointing entirely (no turn boundary to key the throttle on)', async () => {
    const { checkpoint, created } = makeCheckpointDeps();
    const { deps } = makeDeps({ checkpoint });
    const result = await runBashInSandbox({ command: 'echo hi', ctx: makeCtx({ turnId: undefined }), deps });
    expect(result).toMatchObject({ success: true });
    expect(created).toEqual([]);
  });

  it('given repeated batches within the SAME turn, should checkpoint at most once', async () => {
    const { checkpoint, created } = makeCheckpointDeps();
    const { deps } = makeDeps({ checkpoint });
    await runBashInSandbox({ command: 'echo one', ctx: makeCtx({ turnId: 'turn-1' }), deps });
    await runBashInSandbox({ command: 'echo two', ctx: makeCtx({ turnId: 'turn-1' }), deps });
    await runBashInSandbox({ command: 'echo three', ctx: makeCtx({ turnId: 'turn-1' }), deps });
    expect(created).toHaveLength(1);
  });

  it('given a NEW turn well after the first, should checkpoint again', async () => {
    const { checkpoint, created } = makeCheckpointDeps();
    const { deps: deps1 } = makeDeps({ checkpoint, now: () => new Date('2026-07-12T12:00:00.000Z') });
    await runBashInSandbox({ command: 'echo one', ctx: makeCtx({ turnId: 'turn-1' }), deps: deps1 });

    const { deps: deps2 } = makeDeps({ checkpoint, now: () => new Date('2026-07-12T12:05:00.000Z') });
    await runBashInSandbox({ command: 'echo two', ctx: makeCtx({ turnId: 'turn-2' }), deps: deps2 });

    expect(created).toHaveLength(2);
    expect(created[1]).toEqual({ sandboxId: 'sbx-1', comment: 'pagespace-pre-agent-turn-2' });
  });

  // Regression test for a P2 finding on PR #2025 (chatgpt-codex-connector): an
  // earlier revision's pure policy suppressed a NEW turn's checkpoint if it
  // fell within a time-based throttle window of a prior, DIFFERENT turn's
  // checkpoint — so two legitimate turns close together (an ordinary rapid
  // back-and-forth) would leave only the older turn's restore point on
  // record, silently discarding the newer turn's real work on a later
  // restore. Exercised here through the full runBashInSandbox path, not just
  // the pure function, with `now` identical across both turns (the most
  // adversarial case for a time-based throttle).
  it('given a NEW turn moments after a different turn was checkpointed, should still checkpoint (no cross-turn interval suppression)', async () => {
    const { checkpoint, created } = makeCheckpointDeps();
    const sameInstant = () => new Date('2026-07-12T12:00:00.000Z');
    const { deps: deps1 } = makeDeps({ checkpoint, now: sameInstant });
    await runBashInSandbox({ command: 'echo one', ctx: makeCtx({ turnId: 'turn-1' }), deps: deps1 });

    const { deps: deps2 } = makeDeps({ checkpoint, now: sameInstant });
    await runBashInSandbox({ command: 'echo two', ctx: makeCtx({ turnId: 'turn-2' }), deps: deps2 });

    expect(created).toEqual([
      { sandboxId: 'sbx-1', comment: 'pagespace-pre-agent-turn-1' },
      { sandboxId: 'sbx-1', comment: 'pagespace-pre-agent-turn-2' },
    ]);
  });

  it('given checkpoint creation throws, should proceed with the batch (fail-open) and log', async () => {
    const { checkpoint, created } = makeCheckpointDeps({
      createCheckpoint: async () => {
        throw new Error('checkpoint API unavailable');
      },
    });
    const warnings: Array<[string, Record<string, unknown> | undefined]> = [];
    const { deps } = makeDeps({
      checkpoint,
      logger: {
        error: () => {},
        warn: (message, metadata) => {
          warnings.push([message, metadata]);
        },
      },
    });
    const result = await runBashInSandbox({ command: 'echo hi', ctx: makeCtx({ turnId: 'turn-1' }), deps });
    expect(result).toMatchObject({ success: true, stdout: 'ok' });
    expect(created).toEqual([]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0][0]).toMatch(/checkpoint/i);
  });

  it('given no checkpoint dep configured, should run normally (seam fully optional)', async () => {
    const { deps } = makeDeps();
    const result = await runBashInSandbox({ command: 'echo hi', ctx: makeCtx({ turnId: 'turn-1' }), deps });
    expect(result).toMatchObject({ success: true });
  });

  it('does not record a checkpoint when the SDK call itself fails (a later batch in the same turn may retry)', async () => {
    let attempts = 0;
    const { checkpoint, created } = makeCheckpointDeps({
      createCheckpoint: async ({ sandbox, comment }) => {
        attempts += 1;
        if (attempts === 1) throw new Error('transient failure');
        created.push({ sandboxId: sandbox.sandboxId, comment });
      },
    });
    const { deps } = makeDeps({ checkpoint, logger: { error: () => {}, warn: () => {} } });
    await runBashInSandbox({ command: 'echo one', ctx: makeCtx({ turnId: 'turn-1' }), deps });
    await runBashInSandbox({ command: 'echo two', ctx: makeCtx({ turnId: 'turn-1' }), deps });
    expect(attempts).toBe(2);
    expect(created).toHaveLength(1);
  });

  // Regression test for a P2 finding on PR #2025 (chatgpt-codex-connector): a
  // checkpoint call that never settles must never block the batch — the
  // fail-open guarantee documented on maybeCheckpointBeforeBatch would
  // otherwise be violated by an indefinitely hung checkpoint stream.
  it('given a checkpoint call that never settles, still proceeds with the batch after CHECKPOINT_TIMEOUT_MS (fail-open)', async () => {
    vi.useFakeTimers();
    try {
      const { checkpoint, created } = makeCheckpointDeps({
        createCheckpoint: () => new Promise(() => {}), // never resolves
      });
      const warnings: Array<[string, Record<string, unknown> | undefined]> = [];
      const { deps } = makeDeps({
        checkpoint,
        logger: {
          error: () => {},
          warn: (message, metadata) => {
            warnings.push([message, metadata]);
          },
        },
      });

      const resultPromise = runBashInSandbox({ command: 'echo hi', ctx: makeCtx({ turnId: 'turn-1' }), deps });
      const assertion = expect(resultPromise).resolves.toMatchObject({ success: true, stdout: 'ok' });
      await vi.advanceTimersByTimeAsync(CHECKPOINT_TIMEOUT_MS);
      await assertion;

      expect(created).toEqual([]);
      expect(warnings).toHaveLength(1);
      expect(warnings[0][0]).toMatch(/checkpoint/i);
    } finally {
      vi.useRealTimers();
    }
  });

  // Regression test for a P2 finding on PR #2025 (2 independent review
  // agents): the AI SDK can execute multiple tool calls from one agent step
  // concurrently, so two bash calls in the SAME turn must still checkpoint
  // at most once even when dispatched together (Promise.all), not just when
  // dispatched sequentially (already covered above).
  it('given two bash calls in the SAME turn dispatched concurrently, still checkpoints at most once', async () => {
    let createCalls = 0;
    let releaseCheckpoint: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      releaseCheckpoint = resolve;
    });
    const { checkpoint, created } = makeCheckpointDeps({
      createCheckpoint: async ({ sandbox, comment }) => {
        createCalls += 1;
        await gate; // hold both concurrent callers here until released together
        created.push({ sandboxId: sandbox.sandboxId, comment });
      },
    });
    const { deps } = makeDeps({ checkpoint });

    const first = runBashInSandbox({ command: 'echo one', ctx: makeCtx({ turnId: 'turn-1' }), deps });
    const second = runBashInSandbox({ command: 'echo two', ctx: makeCtx({ turnId: 'turn-1' }), deps });

    // Give both calls a chance to reach (and coalesce on) the checkpoint attempt.
    await vi.waitFor(() => expect(createCalls).toBe(1));

    releaseCheckpoint?.();
    const [firstResult, secondResult] = await Promise.all([first, second]);
    expect(firstResult).toMatchObject({ success: true });
    expect(secondResult).toMatchObject({ success: true });
    expect(created).toHaveLength(1);
  });
});

describe('writeSandboxFile', () => {
  it('given a traversal path, should deny path_escape and audit a blocked_command', async () => {
    const { deps, audits } = makeDeps();
    const result = await writeSandboxFile({
      path: '../../etc/passwd',
      content: 'x',
      ctx: makeCtx(),
      deps,
    });
    expect(result).toMatchObject({ success: false, reason: 'path_escape' });
    expect(audits[0]?.anomaly).toBe('blocked_command');
  });

  it('given oversized content, should deny content_too_large', async () => {
    const { deps } = makeDeps();
    const content = 'a'.repeat(MAX_WRITE_BYTES + 1);
    const result = await writeSandboxFile({ path: 'big.txt', content, ctx: makeCtx(), deps });
    expect(result).toMatchObject({ success: false, reason: 'content_too_large' });
  });

  it('given a valid write, should resolve under the sandbox root and report bytes', async () => {
    const writtenPaths: string[] = [];
    const { deps, slots } = makeDeps({
      reconnect: async () =>
        makeSandbox({
          writeFiles: async (files) => {
            writtenPaths.push(...files.map((f) => f.path));
          },
        }),
    });
    const result = await writeSandboxFile({ path: 'a/b.txt', content: 'hi', ctx: makeCtx(), deps });
    expect(result).toEqual({ success: true, path: 'a/b.txt', bytesWritten: 2 });
    expect(writtenPaths[0]).toBe(`${SANDBOX_ROOT}/a/b.txt`);
    expect(slots.released).toBe(1);
  });

  describe('what the write changed, for the card', () => {
    const NEW = 'one\nTWO\nthree\n';
    const PLAIN = { success: true, path: 'a.txt', bytesWritten: 14 };
    let dir: string;
    beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'overwrite-')); });
    afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

    /** A sandbox whose shell is the real one, on a real folder; `before` is what the file held. */
    const write = async ({ before, path = 'a.txt', content = NEW, sandbox = {}, forCard = true }: { before?: string | Uint8Array; path?: string; content?: string; sandbox?: Partial<ExecutableSandbox>; forCard?: boolean }) => {
      const real = (resolved: string) => join(dir, resolved.slice(SANDBOX_ROOT.length + 1));
      if (before !== undefined) {
        mkdirSync(dirname(join(dir, path)), { recursive: true });
        writeFileSync(join(dir, path), before);
      }
      const written: string[] = [];
      const result = await writeSandboxFile({
        path, content, forCard, ctx: makeCtx(),
        deps: makeDeps({
          reconnect: async () => makeSandbox({
            runCommand: async ({ cmd, args = [] }) => {
              const [flag, script, name, target, ...rest] = args;
              const run = spawnSync(cmd, [flag, script, name, real(target), ...rest], { encoding: 'utf8', maxBuffer: 1e8 });
              return { exitCode: run.status ?? 1, stdout: run.stdout, stderr: run.stderr };
            },
            writeFiles: async (files) => { written.push(...files.map((file) => String(file.content))); },
            ...sandbox,
          }),
        }).deps,
      });
      expect(written).toEqual([content]);
      return result;
    };

    it('given a text file already there, should report the diff', async () => {
      expect(await write({ before: 'one\ntwo\nthree\n' })).toMatchObject({ ...PLAIN, created: false, diff: { removed: ['two'], added: ['TWO'], before: ['one'], after: ['three'], oldLineCount: 3 } });
    });

    it('given a name full of shell characters, should still read that file', async () => {
      expect(await write({ path: '$(touch x) "a\'; b.txt', before: 'old\n' })).toMatchObject({ created: false, diff: { removed: ['old'] } });
    });

    it('given no file or folder there, should say it was created', async () => {
      expect(await write({})).toEqual({ ...PLAIN, created: true });
      expect(await write({ path: 'new/folder/a.txt' })).toMatchObject({ created: true });
    });

    it('given a binary file, or one over the limit, should say only that it was replaced', async () => {
      expect(await write({ before: Uint8Array.from([0, 1, 2, 0, 255]) })).toEqual({ ...PLAIN, created: false });
      expect(await write({ before: 'x'.repeat(MAX_WRITE_BYTES + 1) })).toEqual({ ...PLAIN, created: false });
    });

    it('should never load the old file through the unbounded read', async () => {
      let reads = 0;
      await write({ before: 'old', sandbox: { readFileToBuffer: async () => { reads += 1; return null; } } });
      expect(reads).toBe(0);
    });

    it('given the read fails, should write as before', async () => {
      expect(await write({ sandbox: { runCommand: async () => { throw new Error('unreachable'); } } })).toEqual(PLAIN);
      expect(await write({ sandbox: { runCommand: async () => ({ exitCode: 1, stdout: '', stderr: 'denied' }) } })).toEqual(PLAIN);
    });

    it('given a read that never answers, should write after the wait and no later', async () => {
      const started = Date.now();
      expect(await write({ sandbox: { runCommand: () => new Promise(() => {}) } })).toEqual(PLAIN);
      expect(Date.now() - started).toBeLessThan(OVERWRITE_READ_TIMEOUT_MS + 1_000);
    });

    it('should not read for a caller that draws no card, nor from a connected computer', async () => {
      let runs = 0;
      const runCommand = async () => { runs += 1; return { exitCode: 44, stdout: '', stderr: '' }; };
      expect(await write({ forCard: false, sandbox: { runCommand } })).toEqual(PLAIN);
      expect(await write({ sandbox: { runCommand, capabilities: LOCAL_ENV_SANDBOX_CAPABILITIES } })).toEqual(PLAIN);
      expect(runs).toBe(0);
    });

    it('given a secret file, should keep how much changed and none of what it said', async () => {
      const result = await write({ path: '.env.local', before: 'A=1\nKEY=hunter2\n', content: 'A=1\nKEY=new\nB=2\n' });
      expect(result).toMatchObject({ created: false, changes: { added: 2, removed: 1 } });
      expect(JSON.stringify(result)).not.toContain('hunter2');
      expect(result).not.toHaveProperty('diff');
    });

    it('given a key pasted into an ordinary file, should keep counts only', async () => {
      const key = `ghp_${'a1B2'.repeat(10)}`;
      const result = await write({ path: 'config.ts', before: `const t = '${key}';\n`, content: 'const t = env.T;\n' });
      expect(result).toMatchObject({ changes: { added: 1, removed: 1 } });
      expect(JSON.stringify(result)).not.toContain(key);
    });

    it('should keep a stored change small, however big the files', async () => {
      const text = (mark: string) => Array.from({ length: 20_000 }, (_, i) => `${mark} "line" ${i}`).join('\n');
      const result = await write({ before: text('a'), content: text('b') });
      expect(result).toMatchObject({ diff: { removedCount: 20_000 } });
      expect(JSON.stringify(result).length).toBeLessThan(80_000);
    });
  });
});

describe('editSandboxFile', () => {
  function makeEditDeps(fileContents: string | null) {
    const written: Array<{ path: string; content: string | Uint8Array }> = [];
    const { deps, slots, audits } = makeDeps({
      reconnect: async () =>
        makeSandbox({
          readFileToBuffer: async () => (fileContents === null ? null : Buffer.from(fileContents)),
          writeFiles: async (files) => {
            written.push(...files);
          },
        }),
    });
    return { deps, slots, audits, written };
  }

  it('given a unique oldString, should write the edited content and report one replacement', async () => {
    const { deps, written, slots } = makeEditDeps('hello world');
    const result = await editSandboxFile({
      path: 'a.txt',
      oldString: 'world',
      newString: 'there',
      ctx: makeCtx(),
      deps,
    });
    expect(result).toMatchObject({ success: true, path: 'a.txt', replacements: 1, diff: { removed: ['hello world'], added: ['hello there'] } });
    expect(written[0]).toEqual({ path: `${SANDBOX_ROOT}/a.txt`, content: 'hello there' });
    expect(slots.released).toBe(1);
  });

  it('given a connected computer, should keep nothing of the file around the edit', async () => {
    const { deps } = makeDeps({ reconnect: async () => makeSandbox({ readFileToBuffer: async () => Buffer.from('private\nold\n'), capabilities: LOCAL_ENV_SANDBOX_CAPABILITIES }) });
    const result = await editSandboxFile({ path: 'a.txt', oldString: 'old', newString: 'new', ctx: makeCtx(), deps });
    expect(result).toEqual({ success: true, path: 'a.txt', replacements: 1 });
  });

  it('given a secret file, should keep counts and no content', async () => {
    const { deps } = makeDeps({ reconnect: async () => makeSandbox({ readFileToBuffer: async () => Buffer.from('KEY=hunter2\n') }) });
    const result = await editSandboxFile({ path: '.env', oldString: 'hunter2', newString: 'x', ctx: makeCtx(), deps });
    expect(result).toEqual({ success: true, path: '.env', replacements: 1, changes: { added: 1, removed: 1 } });
  });

  it('given replaceAll, should replace every occurrence', async () => {
    const { deps, written } = makeEditDeps('x x x');
    const result = await editSandboxFile({
      path: 'a.txt',
      oldString: 'x',
      newString: 'Y',
      replaceAll: true,
      ctx: makeCtx(),
      deps,
    });
    expect(result).toMatchObject({ success: true, replacements: 3 });
    expect(written[0].content).toBe('Y Y Y');
  });

  it('given a traversal path, should deny path_escape before provisioning and audit a blocked_command', async () => {
    let acquired = false;
    const { deps, audits } = makeDeps({
      acquireSandbox: async () => {
        acquired = true;
        return { ok: true, sandboxId: 'sbx-1', resumed: false, workspaceId: 'ws-1' };
      },
    });
    const result = await editSandboxFile({
      path: '../../etc/passwd',
      oldString: 'a',
      newString: 'b',
      ctx: makeCtx(),
      deps,
    });
    expect(result).toMatchObject({ success: false, reason: 'path_escape' });
    expect(acquired).toBe(false);
    expect(audits[0]?.anomaly).toBe('blocked_command');
  });

  it('given a missing file, should deny not_found', async () => {
    const { deps } = makeEditDeps(null);
    const result = await editSandboxFile({
      path: 'nope.txt',
      oldString: 'a',
      newString: 'b',
      ctx: makeCtx(),
      deps,
    });
    expect(result).toMatchObject({ success: false, reason: 'not_found' });
  });

  it('given an oldString that does not occur, should deny edit_no_match', async () => {
    const { deps } = makeEditDeps('hello');
    const result = await editSandboxFile({
      path: 'a.txt',
      oldString: 'zzz',
      newString: 'b',
      ctx: makeCtx(),
      deps,
    });
    expect(result).toMatchObject({ success: false, reason: 'edit_no_match' });
  });

  it('given a non-unique oldString without replaceAll, should deny edit_not_unique', async () => {
    const { deps } = makeEditDeps('x x');
    const result = await editSandboxFile({
      path: 'a.txt',
      oldString: 'x',
      newString: 'Y',
      ctx: makeCtx(),
      deps,
    });
    expect(result).toMatchObject({ success: false, reason: 'edit_not_unique' });
  });

  it('given an edit that grows the file past the write cap, should deny content_too_large', async () => {
    const { deps } = makeEditDeps('SEED');
    const huge = 'a'.repeat(MAX_WRITE_BYTES + 10);
    const result = await editSandboxFile({
      path: 'a.txt',
      oldString: 'SEED',
      newString: huge,
      ctx: makeCtx(),
      deps,
    });
    expect(result).toMatchObject({ success: false, reason: 'content_too_large' });
  });
});

describe('readSandboxFile', () => {
  it('given a missing file, should deny not_found and audit a nonzero exit', async () => {
    const { deps, audits } = makeDeps({
      reconnect: async () => makeSandbox({ readFileToBuffer: async () => null }),
    });
    const result = await readSandboxFile({ path: 'nope.txt', ctx: makeCtx(), deps });
    expect(result).toMatchObject({ success: false, reason: 'not_found' });
    expect(audits[0]?.anomaly).toBe('nonzero_exit');
  });

  it('given a present file, should return its contents and audit success', async () => {
    const { deps, audits, slots } = makeDeps();
    const result = await readSandboxFile({ path: 'a.txt', ctx: makeCtx(), deps });
    expect(result).toMatchObject({ success: true, path: 'a.txt', content: 'file-contents', truncated: false });
    expect(audits[0]?.exitCode).toBe(0);
    expect(slots.released).toBe(1);
  });

  it('given a file larger than the cap, should truncate', async () => {
    const big = Buffer.from('y'.repeat(300 * 1024));
    const { deps } = makeDeps({
      reconnect: async () => makeSandbox({ readFileToBuffer: async () => big }),
    });
    const result = await readSandboxFile({ path: 'big.txt', ctx: makeCtx(), deps });
    expect(result.success).toBe(true);
    if (!result.success || result.type) return;
    expect(result.truncated).toBe(true);
  });

  it('given a traversal path, should deny path_escape before provisioning', async () => {
    let acquired = false;
    const { deps } = makeDeps({
      acquireSandbox: async () => {
        acquired = true;
        return { ok: true, sandboxId: 'sbx-1', resumed: false, workspaceId: 'ws-1' };
      },
    });
    const result = await readSandboxFile({ path: '/etc/passwd', ctx: makeCtx(), deps });
    expect(result).toMatchObject({ success: false, reason: 'path_escape' });
    expect(acquired).toBe(false);
  });

  // --- binary files and images (#3321) ---------------------------------------
  const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAIAAAASFvFNAAAAFElEQVR4nGM8ISfHAAZMEIqBgQEAEy4BCM4gtFgAAAAASUVORK5CYII=', 'base64');
  const reading = (bytes: Buffer, over: Partial<SandboxRunDeps> = {}) =>
    makeDeps({ reconnect: async () => makeSandbox({ readFileToBuffer: async () => bytes }), ...over });

  it('given an image and a model that can see it, should return the bytes with their real type, whatever the name', async () => {
    const { deps, audits } = reading(PNG);
    const result = await readSandboxFile({ path: 'notes.txt', images: { show: true }, ctx: makeCtx(), deps });
    expect(result).toEqual({
      success: true, type: 'sandbox_image', path: 'notes.txt', mediaType: 'image/png', width: 3, height: 2,
      sizeBytes: PNG.length, message: expect.stringContaining('notes.txt'), imageBase64: PNG.toString('base64'),
    });
    expect(audits[0]?.exitCode).toBe(0);
  });

  it.each([
    ['says why it cannot be shown', { show: false, why: 'This model cannot see images.' } as const, /This model cannot see images\./],
    ['says nothing about images', undefined, /cannot be shown/],
  ])('given an image and a caller that %s, should return a short message and no bytes', async (_label, images, message) => {
    const { deps } = reading(PNG);
    const result = await readSandboxFile({ path: 'a.png', images, ctx: makeCtx(), deps });
    expect(result).toMatchObject({ success: true, type: 'sandbox_image', imageOmitted: true, width: 3, height: 2, message: expect.stringMatching(message) });
    expect(result).not.toHaveProperty('imageBase64');
    expect(JSON.stringify(result).length).toBeLessThan(600);
  });

  it('given an image over the size limit, should not send it, and say how to make it readable', async () => {
    const huge = Buffer.from(PNG);
    huge.writeUInt32BE(6000, 16);
    const { deps } = reading(huge);
    const result = await readSandboxFile({ path: 'a.png', images: { show: true }, ctx: makeCtx(), deps });
    expect(result).toMatchObject({ success: true, imageOmitted: true, width: 6000, message: expect.stringMatching(/2048 px.*smaller/) });
    expect(result).not.toHaveProperty('imageBase64');
  });

  it('given another binary, should refuse binary_content with its type, size and what to do, and never screen or return its bytes', async () => {
    const screened: string[] = [];
    const zip = Buffer.concat([Buffer.from('PK\x03\x04', 'latin1'), Buffer.alloc(60_000, 0x9c)]);
    const { deps, audits, slots } = reading(zip, { screenOutput: async (text) => { screened.push(text); return text; } });
    const result = await readSandboxFile({ path: 'readme.md', images: { show: true }, ctx: makeCtx(), deps });
    expect(result).toMatchObject({ success: false, reason: 'binary_content', fileType: 'archive', sizeBytes: 60_004 });
    if (result.success) return;
    expect(result.error).toMatch(/readme\.md is not text: archive, 60\.0 KB\./);
    expect(result.error).toMatch(/copy_content/);
    expect(JSON.stringify(result).length).toBeLessThan(800);
    expect(screened).toEqual([]);
    expect(audits[0]?.exitCode).toBe(1);
    expect(slots.released).toBe(1);
  });

  it('given UTF-16 text, should decode it, page it by line, and say it is not UTF-8', async () => {
    const bytes = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('één\ntwee\ndrie\n', 'utf16le')]);
    const { deps } = reading(bytes);
    const result = await readSandboxFile({ path: 'export.csv', offset: 2, limit: 1, ctx: makeCtx(), deps });
    expect(result).toMatchObject({ success: true, content: 'twee', totalLines: 3, originalBytes: bytes.length, encoding: 'utf-16le', encodingNote: expect.stringMatching(/editFile/) });
  });

  it('given UTF-8 text in another language, should return it exactly, with no encoding field', async () => {
    const { deps } = reading(Buffer.from('日本語\nПривет\n'));
    const result = await readSandboxFile({ path: 'a.png', images: { show: true }, ctx: makeCtx(), deps });
    expect(result).toMatchObject({ success: true, content: '日本語\nПривет\n' });
    expect(result).not.toHaveProperty('encoding');
  });

  // --- line paging (offset/limit) -------------------------------------------
  // Before this, readFile cut at 256 KiB with no offset parameter, so a caller
  // could not reach past the cut AT ALL, and learned only `truncated: true`.

  /** A sandbox whose file is `lines` numbered lines, newline-terminated. */
  const linesSandbox = (count: number) =>
    makeSandbox({
      readFileToBuffer: async () =>
        Buffer.from(Array.from({ length: count }, (_, i) => `line ${i + 1}`).join('\n') + '\n'),
    });

  it('given a file longer than the default window, should return the first page and say how to get the rest', async () => {
    const { deps } = makeDeps({ reconnect: async () => linesSandbox(5000) });
    const result = await readSandboxFile({ path: 'big.ts', ctx: makeCtx(), deps });
    expect(result.success).toBe(true);
    if (!result.success || result.type) return;

    expect(result.firstLine).toBe(1);
    expect(result.lastLine).toBe(DEFAULT_READ_LINES);
    expect(result.totalLines).toBe(5000);
    expect(result.truncated).toBe(true);
    expect(result.content.split('\n')[0]).toBe('line 1');
    // The caller must be told the exact next call, not just that there is more.
    expect(result.notice).toContain(`offset: ${DEFAULT_READ_LINES + 1}`);
    expect(result.notice).toContain('5,000');
  });

  it('given an explicit offset and limit, should return exactly that window', async () => {
    const { deps } = makeDeps({ reconnect: async () => linesSandbox(5000) });
    const result = await readSandboxFile({ path: 'big.ts', offset: 2001, limit: 3, ctx: makeCtx(), deps });
    expect(result.success).toBe(true);
    if (!result.success || result.type) return;

    expect(result.content).toBe('line 2001\nline 2002\nline 2003');
    expect(result.firstLine).toBe(2001);
    expect(result.lastLine).toBe(2003);
  });

  it('given a window that reaches the last line, should report it is the end rather than offering a next page', async () => {
    const { deps } = makeDeps({ reconnect: async () => linesSandbox(10) });
    const result = await readSandboxFile({ path: 'small.ts', offset: 9, ctx: makeCtx(), deps });
    expect(result.success).toBe(true);
    if (!result.success || result.type) return;

    expect(result.content).toBe('line 9\nline 10\n');
    expect(result.truncated).toBe(true); // windowed: line 1-8 not shown
    expect(result.notice).not.toContain('Continue with');
    expect(result.notice).toContain('end of the file');
  });

  it('given an offset past the end, should return an empty window naming the real length, not an error', async () => {
    const { deps } = makeDeps({ reconnect: async () => linesSandbox(10) });
    const result = await readSandboxFile({ path: 'small.ts', offset: 999, ctx: makeCtx(), deps });
    expect(result.success).toBe(true);
    if (!result.success || result.type) return;

    expect(result.content).toBe('');
    expect(result.totalLines).toBe(10);
    expect(result.notice).toContain('past the end');
  });

  it('given a file shorter than the window, should not be truncated and should carry no notice', async () => {
    const { deps } = makeDeps({ reconnect: async () => linesSandbox(10) });
    const result = await readSandboxFile({ path: 'small.ts', ctx: makeCtx(), deps });
    expect(result.success).toBe(true);
    if (!result.success || result.type) return;

    expect(result.truncated).toBe(false);
    expect(result.totalLines).toBe(10);
    expect(result.notice).toBeUndefined();
  });

  it('given one enormous line, should clip it and still return the lines after it', async () => {
    // Previously the byte cap ate the whole window on line 1, and because paging
    // is by line there was no offset that could reach line 2.
    const { deps } = makeDeps({
      reconnect: async () =>
        makeSandbox({ readFileToBuffer: async () => Buffer.from('A'.repeat(300 * 1024) + '\nline2\nline3\n') }),
    });
    const result = await readSandboxFile({ path: 'bundle.min.js', ctx: makeCtx(), deps });
    expect(result.success).toBe(true);
    if (!result.success || result.type) return;

    expect(Buffer.byteLength(result.content, 'utf8')).toBeLessThanOrEqual(SANDBOX_MAX_OUTPUT_BYTES);
    expect(result.content).toContain('line2');
    expect(result.content).toContain('line3');
    expect(result.lastLine).toBe(3);
    expect(result.truncated).toBe(true);
    expect(result.notice).toContain('too long to show in full');
  });

  it('given a full-file read whose content exactly fills the byte cap, should still report truncated and explain why', async () => {
    // Every line is short enough, and there are few enough of them, that
    // per-line clipping and the line-count window are both out of the
    // picture — reachesEnd is true and windowed is false. The ONLY thing
    // trimmed is the restored trailing newline, which selectLineWindow drops
    // rather than exceed maxBytes by one byte. Before this fix, `truncated`
    // was computed as `windowed || lineElided` alone, so this case silently
    // reported `truncated: false` with no notice.
    const width = 200; // bytes per line, well under MAX_LINE_BYTES
    const lines: string[] = [];
    let used = 0;
    while (true) {
      const cost = width + (lines.length > 0 ? 1 : 0);
      if (used + cost > SANDBOX_MAX_OUTPUT_BYTES - width) break; // leave room to compute an exact final line
      lines.push('x'.repeat(width));
      used += cost;
    }
    // One final short line sized to make the total land EXACTLY at the cap.
    const finalLen = SANDBOX_MAX_OUTPUT_BYTES - used - 1;
    lines.push('x'.repeat(finalLen));
    used += finalLen + 1;
    expect(used).toBe(SANDBOX_MAX_OUTPUT_BYTES);

    const { deps } = makeDeps({
      reconnect: async () => makeSandbox({ readFileToBuffer: async () => Buffer.from(lines.join('\n') + '\n') }),
    });
    const result = await readSandboxFile({ path: 'exact-cap.txt', ctx: makeCtx(), deps });
    expect(result.success).toBe(true);
    if (!result.success || result.type) return;

    expect(result.lastLine).toBe(lines.length);
    expect(result.totalLines).toBe(lines.length);
    expect(Buffer.byteLength(result.content, 'utf8')).toBeLessThanOrEqual(SANDBOX_MAX_OUTPUT_BYTES);
    expect(result.truncated).toBe(true);
    expect(result.notice).toContain('output size limit trimmed the very end');
  });

  it('given a window cut short by the byte budget, should point the next read at the line content actually ended on', async () => {
    // The bug this pins: the budget used to be applied to the joined window
    // AFTER selection, so content stopped near line 1,300 while lastLine still
    // said 2,000 and the notice sent the caller to offset 2,001 — silently
    // losing ~700 lines.
    const wide = Array.from({ length: 5000 }, (_, i) => `line ${i + 1} ` + 'x'.repeat(190)).join('\n') + '\n';
    const { deps } = makeDeps({
      reconnect: async () => makeSandbox({ readFileToBuffer: async () => Buffer.from(wide) }),
    });
    const result = await readSandboxFile({ path: 'wide.ts', ctx: makeCtx(), deps });
    expect(result.success).toBe(true);
    if (!result.success || result.type) return;

    const returnedLines = result.content.replace(/\n$/, '').split('\n').length;
    expect(result.lastLine).toBe(returnedLines);
    expect(result.lastLine).toBeLessThan(DEFAULT_READ_LINES);
    expect(result.notice).toContain(`offset: ${result.lastLine + 1}`);
    expect(result.notice).toContain('output size limit');
  });

  it('given repeated reads following the notice, should recover every line of a large file', async () => {
    const total = 5000;
    const wide = Array.from({ length: total }, (_, i) => `line ${i + 1} ` + 'x'.repeat(190)).join('\n') + '\n';
    const { deps } = makeDeps({
      reconnect: async () => makeSandbox({ readFileToBuffer: async () => Buffer.from(wide) }),
    });

    const seen: string[] = [];
    let offset = 1;
    for (let guard = 0; guard < 50; guard += 1) {
      const page = await readSandboxFile({ path: 'wide.ts', offset, ctx: makeCtx(), deps });
      if (!page.success || page.type || page.lastLine < page.firstLine) break;
      seen.push(...page.content.replace(/\n$/, '').split('\n'));
      if (page.lastLine >= page.totalLines) break;
      offset = page.lastLine + 1;
    }

    expect(seen.length).toBe(total);
    expect(seen[total - 1]).toBe(`line ${total} ` + 'x'.repeat(190));
  });

  it('given a truncated read, should report the WHOLE file size — originalBytes used to be computed and thrown away', async () => {
    const { deps } = makeDeps({ reconnect: async () => linesSandbox(5000) });
    const result = await readSandboxFile({ path: 'big.ts', ctx: makeCtx(), deps });
    expect(result.success).toBe(true);
    if (!result.success || result.type) return;

    expect(result.originalBytes).toBeGreaterThan(Buffer.byteLength(result.content, 'utf8'));
  });

  it('given a truncated read, should warn that editFile matches outside the window', async () => {
    // The harm chain this closes: editFile counts occurrences across the ENTIRE
    // file, so an anchor unique in the visible window can still report
    // edit_not_unique, and replaceAll would then edit an unseen region.
    const { deps } = makeDeps({ reconnect: async () => linesSandbox(5000) });
    const result = await readSandboxFile({ path: 'big.ts', ctx: makeCtx(), deps });
    if (!result.success || result.type) return;
    expect(result.notice).toContain('editFile');
    expect(result.notice).toContain('replaceAll');
  });

  it('given a multi-byte character at the window edge, should not corrupt it', async () => {
    const { deps } = makeDeps({
      reconnect: async () => makeSandbox({ readFileToBuffer: async () => Buffer.from('a\n😀\nc\n') }),
    });
    const result = await readSandboxFile({ path: 'emoji.txt', offset: 2, limit: 1, ctx: makeCtx(), deps });
    if (!result.success || result.type) return;
    expect(result.content).toBe('😀');
  });
});

describe('injection seam wiring (screenOutput, fail-open)', () => {
  it('given a screenOutput hook, bash stdout is screened before it returns to the model', async () => {
    const { deps } = makeDeps({ screenOutput: async (t) => `[SCREENED]${t}` });
    const result = await runBashInSandbox({ command: 'echo hi', ctx: makeCtx(), deps });
    expect(result).toMatchObject({ success: true });
    if (result.success) expect(result.stdout).toBe('[SCREENED]ok');
  });

  it('given NO screenOutput hook, bash stdout passes through unchanged (seam disabled)', async () => {
    const { deps } = makeDeps();
    const result = await runBashInSandbox({ command: 'echo hi', ctx: makeCtx(), deps });
    if (result.success) expect(result.stdout).toBe('ok');
  });

  it('given a screenOutput hook, bash STDERR is also screened (injected instructions can be on stderr)', async () => {
    const sandbox = makeSandbox({
      runCommand: async () => ({ exitCode: 0, stdout: 'out', stderr: 'err' }),
    });
    const { deps } = makeDeps({
      reconnect: async () => sandbox,
      screenOutput: async (t) => `[SCREENED]${t}`,
    });
    const result = await runBashInSandbox({ command: 'echo hi', ctx: makeCtx(), deps });
    expect(result).toMatchObject({ success: true });
    if (result.success) {
      expect(result.stdout).toBe('[SCREENED]out');
      expect(result.stderr).toBe('[SCREENED]err');
    }
  });

  it('given a screenOutput hook, readFile content is screened before it returns to the model', async () => {
    const { deps } = makeDeps({ screenOutput: async (t) => `[SCREENED]${t}` });
    const result = await readSandboxFile({ path: 'a.txt', ctx: makeCtx(), deps });
    expect(result).toMatchObject({ success: true });
    if (result.success && !result.type) expect(result.content).toBe('[SCREENED]file-contents');
  });
});

/** A clock that only advances when `advance()` is called — lets a test simulate
 * exactly how long the "machine" was active without depending on how many
 * incidental `now()` reads happen elsewhere (audit timestamps, etc). */
function makeMutableClock(startMs: number) {
  let t = startMs;
  return { now: () => new Date(t), advance: (ms: number) => { t += ms; } };
}

function makeBilling(over: Partial<SandboxRunDeps['billing']> = {}): {
  billing: NonNullable<SandboxRunDeps['billing']>;
  resolveChargeCalls: Array<{ driveId: string | null; ownerId: string; actorId: string }>;
  gateCalls: Array<{ charge: ComputeCharge }>;
  trackUsageCalls: Array<{ charge: ComputeCharge; holdId?: string; activeSeconds: number; pageId?: string; driveId?: string; workspaceId?: string }>;
  releaseHoldCalls: string[];
} {
  const resolveChargeCalls: Array<{ driveId: string | null; ownerId: string; actorId: string }> = [];
  const gateCalls: Array<{ charge: ComputeCharge }> = [];
  const trackUsageCalls: Array<{ charge: ComputeCharge; holdId?: string; activeSeconds: number; pageId?: string; driveId?: string; workspaceId?: string }> = [];
  const releaseHoldCalls: string[] = [];
  const billing: NonNullable<SandboxRunDeps['billing']> = {
    resolveCharge: async (input) => {
      resolveChargeCalls.push(input);
      return { kind: 'user', userId: input.ownerId };
    },
    gate: async (input) => {
      gateCalls.push(input);
      return { allowed: true, holdId: 'hold-1' };
    },
    trackUsage: async (input) => {
      trackUsageCalls.push(input);
      return { persisted: true, creditsSettled: true };
    },
    releaseHold: async (holdId) => {
      releaseHoldCalls.push(holdId);
    },
    ...over,
  };
  return { billing, resolveChargeCalls, gateCalls, trackUsageCalls, releaseHoldCalls };
}

/**
 * The billing seam's session resolve (`resolveBillingSession`) — a fake
 * mirroring `sandbox-tools-runtime.ts`'s real wiring, which reads the
 * ACQUIRED session's own driveId/ownerId (never `ctx.tenantId`/`ctx.driveId`,
 * the caller's surface facts). Defaults to a session whose facts happen to
 * equal the ctx's (the common single-conversation-drive case); tests proving
 * the session/surface DIVERGE override this explicitly instead of ctx.
 */
function makeBillingSession(
  over: Partial<{ workspaceId: string; driveId: string | null; ownerId: string; ownComputer: boolean }> = {},
): NonNullable<SandboxRunDeps['resolveBillingSession']> {
  return async (ctx) => ({
    workspaceId: over.workspaceId ?? 'ws-1',
    driveId: over.driveId !== undefined ? over.driveId : (ctx.driveId ?? null),
    ownerId: over.ownerId ?? ctx.tenantId,
    ...(over.ownComputer && { ownComputer: true }),
  });
}

describe('runBashInSandbox — machine billing (Terminal Epic 3)', () => {
  it('given no billing deps, runs unmetered (no gate, no trackUsage, no releaseHold)', async () => {
    const { deps } = makeDeps();
    const result = await runBashInSandbox({ command: 'echo hi', ctx: makeCtx(), deps });
    expect(result).toMatchObject({ success: true });
  });

  it('given billing but no resolveBillingSession dep (or one that resolves null — a legacy pre-session conversation), runs unmetered and lets acquire surface the denial', async () => {
    const { billing, gateCalls, trackUsageCalls } = makeBilling();
    const { deps } = makeDeps({
      billing,
      resolveBillingSession: async () => null,
      acquireSandbox: async () => ({ ok: false, reason: 'no_session' }),
    });

    const result = await runBashInSandbox({ command: 'echo hi', ctx: makeCtx(), deps });

    expect(result).toMatchObject({ success: false, reason: 'no_session' });
    expect(gateCalls).toEqual([]);
    expect(trackUsageCalls).toEqual([]);
  });

  it('given resolveBillingSession returns { deny }, fails closed with that reason and NEVER calls acquireSandbox — an implementation that auto-provisions must not fall through to an unmetered run() on an unsafe failure (review finding — P1, PR #2314, second pass)', async () => {
    // The unsafe alternative this replaces: treating a `session_limit_reached`
    // (or any auto-provisioning failure) the same as a legacy "no session,
    // ever" conversation and returning null — which lets run()'s own,
    // INDEPENDENT resolution race a concurrent sibling's claim and succeed
    // unmetered. `{ deny }` must short-circuit before acquireSandbox is ever
    // reached, exactly like the credit-exhausted gate does.
    let acquireCalls = 0;
    const { billing, gateCalls, trackUsageCalls } = makeBilling();
    const { deps } = makeDeps({
      billing,
      resolveBillingSession: async () => ({ deny: 'session_limit_reached' }),
      acquireSandbox: async () => {
        acquireCalls += 1;
        return { ok: true, sandboxId: 'sbx-1', resumed: false, workspaceId: 'ws-1' };
      },
    });

    const result = await runBashInSandbox({ command: 'echo hi', ctx: makeCtx(), deps });

    expect(result).toMatchObject({ success: false, reason: 'session_limit_reached' });
    expect(acquireCalls).toBe(0);
    expect(gateCalls).toEqual([]);
    expect(trackUsageCalls).toEqual([]);
  });

  it('given resolveBillingSession denies with a cause, should log the denial and its cause — a fail-closed refusal must not be silent', async () => {
    const errors: Array<[string, unknown]> = [];
    const { billing } = makeBilling();
    const { deps } = makeDeps({
      billing,
      resolveBillingSession: async () => ({ deny: 'provision_failed', cause: 'spawn_failed' }),
      logger: { error: (message, context) => { errors.push([message, context]); } },
    });

    const result = await runBashInSandbox({ command: 'echo hi', ctx: makeCtx(), deps });

    expect(result).toMatchObject({ success: false, reason: 'provision_failed' });
    expect(errors).toHaveLength(1);
    expect(errors[0][0]).toBe('Sandbox billing session could not be resolved');
    expect(errors[0][1]).toMatchObject({ reason: 'provision_failed', cause: 'spawn_failed' });
  });

  it('given resolveBillingSession denies with an unprintable cause, should still return the denial — logging must not turn a refusal into a throw', async () => {
    const unprintable: Record<string, unknown> = Object.create(null);
    unprintable.self = unprintable;
    const errors: Array<[string, unknown]> = [];
    const { billing } = makeBilling();
    const { deps } = makeDeps({
      billing,
      resolveBillingSession: async () => ({ deny: 'provision_failed', cause: unprintable }),
      logger: { error: (message, context) => { errors.push([message, context]); } },
    });

    const result = await runBashInSandbox({ command: 'echo hi', ctx: makeCtx(), deps });

    expect(result).toMatchObject({ success: false, reason: 'provision_failed' });
    expect(errors[0][1]).toMatchObject({ cause: 'unclassified' });
  });

  it("on a person's own computer, holds and charges nothing for a command or a file, and still takes and returns the run's slot", async () => {
    const billed = makeBilling({ gate: async () => ({ allowed: false, reason: 'out_of_credits' }) });
    const { deps } = makeDeps({ billing: billed.billing, resolveBillingSession: makeBillingSession({ ownComputer: true }) });
    const acquireSlot = vi.spyOn(deps.quota, 'acquireSlot');
    const releaseSlot = vi.spyOn(deps.quota, 'releaseSlot');
    expect(await runBashInSandbox({ command: 'echo hi', ctx: makeCtx(), deps })).toMatchObject({ success: true });
    expect(await writeSandboxFile({ path: 'a.txt', content: 'x', ctx: makeCtx(), deps })).toMatchObject({ success: true });
    expect({ charges: billed.resolveChargeCalls, usage: billed.trackUsageCalls, released: billed.releaseHoldCalls }).toEqual({ charges: [], usage: [], released: [] });
    expect(acquireSlot).toHaveBeenCalledTimes(2);
    expect(releaseSlot).toHaveBeenCalledTimes(2);
  });

  it('places a hold BEFORE the machine is acquired, keyed to the payer resolved from the SESSION', async () => {
    const { billing, gateCalls } = makeBilling();
    const { deps } = makeDeps({ billing, resolveBillingSession: makeBillingSession({ ownerId: 'owner-42' }) });
    await runBashInSandbox({ command: 'echo hi', ctx: makeCtx(), deps });
    expect(gateCalls).toEqual([{ charge: { kind: 'user', userId: 'owner-42' } }]);
  });

  it('on a successful run, settles EXACTLY one usage row via trackUsage with the real active-window seconds and holdId, and never calls releaseHold', async () => {
    const clock = makeMutableClock(new Date('2026-06-01T12:00:00.000Z').getTime());
    const sandbox = makeSandbox({
      runCommand: async () => {
        clock.advance(5000); // the "machine" was active for 5s running this command
        return { exitCode: 0, stdout: 'ok', stderr: '' };
      },
    });
    const { billing, trackUsageCalls, releaseHoldCalls } = makeBilling();
    const { deps } = makeDeps({
      billing,
      resolveBillingSession: makeBillingSession({ ownerId: 'owner-42', driveId: 'd1', workspaceId: 'ws-1' }),
      reconnect: async () => sandbox,
      now: clock.now,
    });

    const result = await runBashInSandbox({ command: 'echo hi', ctx: makeCtx(), deps });

    expect(result).toMatchObject({ success: true });
    expect(trackUsageCalls).toEqual([
      { charge: { kind: 'user', userId: 'owner-42' }, holdId: 'hold-1', activeSeconds: 5, pageId: undefined, driveId: 'd1', workspaceId: 'ws-1' },
    ]);
    expect(releaseHoldCalls).toEqual([]);
  });

  it('given a settle that resolves WITHOUT persisting, RETURNS the hold instead of handing it off', async () => {
    // A one-shot run has no window to reopen, so the honest response to a lost
    // charge is to stop pretending the credit pipeline owns the reservation:
    // `trackUsage` wrote nothing, so nothing downstream will ever settle or delete
    // the hold, and leaving it would suppress the payer's spendable until its TTL.
    const clock = makeMutableClock(new Date('2026-06-01T12:00:00.000Z').getTime());
    const sandbox = makeSandbox({
      runCommand: async () => {
        clock.advance(5000);
        return { exitCode: 0, stdout: 'ok', stderr: '' };
      },
    });
    let settleAttempts = 0;
    const { billing, releaseHoldCalls } = makeBilling({
      trackUsage: async () => {
        settleAttempts += 1;
        return { persisted: false, creditsSettled: false };
      },
    });
    const { deps } = makeDeps({
      billing,
      resolveBillingSession: makeBillingSession({ ownerId: 'owner-42', driveId: 'd1', workspaceId: 'ws-1' }),
      reconnect: async () => sandbox,
      now: clock.now,
    });

    const result = await runBashInSandbox({ command: 'echo hi', ctx: makeCtx(), deps });

    // The user's command still succeeds — billing never fails a run.
    expect(result).toMatchObject({ success: true });
    expect(settleAttempts).toBe(1);
    expect(releaseHoldCalls).toEqual(['hold-1']);
  });

  it('given a PERSISTED settle whose ledger settle was deferred, still hands the hold off to the credit pipeline', async () => {
    const clock = makeMutableClock(new Date('2026-06-01T12:00:00.000Z').getTime());
    const sandbox = makeSandbox({
      runCommand: async () => {
        clock.advance(5000);
        return { exitCode: 0, stdout: 'ok', stderr: '' };
      },
    });
    const { billing, releaseHoldCalls } = makeBilling({
      trackUsage: async () => ({ persisted: true, creditsSettled: false }),
    });
    const { deps } = makeDeps({
      billing,
      resolveBillingSession: makeBillingSession({ ownerId: 'owner-42', driveId: 'd1', workspaceId: 'ws-1' }),
      reconnect: async () => sandbox,
      now: clock.now,
    });

    await runBashInSandbox({ command: 'echo hi', ctx: makeCtx(), deps });

    // The usage row exists, so the backfill cron owns the CHARGE and will settle it
    // from that row; releasing the hold here would under-reserve that pending debit.
    // The hold itself is disposed of by whichever lands first — the cron's settle
    // transaction, or its own TTL expiry (the cron sweeps expired holds; it does not
    // dispose of live ones).
    expect(releaseHoldCalls).toEqual([]);
  });

  it('given the gate denies (insufficient credits), fails credit_exhausted and never acquires the machine', async () => {
    let acquireCalls = 0;
    const { billing } = makeBilling({
      gate: async () => ({ allowed: false, reason: 'insufficient_balance' }),
    });
    const { deps } = makeDeps({
      billing,
      resolveBillingSession: makeBillingSession(),
      acquireSandbox: async () => {
        acquireCalls += 1;
        return { ok: true, sandboxId: 'sbx-1', resumed: false, workspaceId: 'ws-1' };
      },
    });
    const result = await runBashInSandbox({ command: 'echo hi', ctx: makeCtx(), deps });
    expect(result).toMatchObject({ success: false, reason: 'credit_exhausted' });
    expect(acquireCalls).toBe(0);
  });

  it('given a forced execution error, releases the hold and records NO usage row (no ledger row)', async () => {
    const sandbox = makeSandbox({
      runCommand: async () => {
        throw new Error('sandbox crashed');
      },
    });
    const { billing, trackUsageCalls, releaseHoldCalls } = makeBilling();
    const { deps } = makeDeps({ billing, resolveBillingSession: makeBillingSession(), reconnect: async () => sandbox });

    const result = await runBashInSandbox({ command: 'echo hi', ctx: makeCtx(), deps });

    expect(result).toMatchObject({ success: false, reason: 'execution_uncertain' });
    expect(trackUsageCalls).toEqual([]);
    expect(releaseHoldCalls).toEqual(['hold-1']);
  });

  it('given a quota concurrency denial AFTER the hold was placed, releases the hold with no usage row', async () => {
    const { billing, trackUsageCalls, releaseHoldCalls } = makeBilling();
    const { deps } = makeDeps({
      billing,
      resolveBillingSession: makeBillingSession(),
      quota: { acquireSlot: () => false, releaseSlot: () => {} },
    });

    const result = await runBashInSandbox({ command: 'echo hi', ctx: makeCtx(), deps });

    expect(result).toMatchObject({ success: false, reason: 'concurrency_limit' });
    expect(trackUsageCalls).toEqual([]);
    expect(releaseHoldCalls).toEqual(['hold-1']);
  });

  it("resolves the payer from the SESSION's driveId/ownerId — never ctx.tenantId/ctx.agentPageId", async () => {
    const { billing, resolveChargeCalls } = makeBilling();
    const { deps } = makeDeps({
      billing,
      resolveBillingSession: makeBillingSession({ driveId: 'session-drive-1', ownerId: 'session-owner-1' }),
    });

    await runBashInSandbox({
      command: 'echo hi',
      ctx: makeCtx({ tenantId: 'owner-1', agentPageId: 'own-agent-page' }),
      deps,
    });

    // The recorded person is the ACTOR (the user whose turn runs the tool), never the session owner.
    expect(resolveChargeCalls).toEqual([{ driveId: 'session-drive-1', ownerId: 'session-owner-1', actorId: 'u1' }]);
  });

  it('WAL-9 (partial) holds an ORG-drive run on the org pool charge, then settles that same charge once', async () => {
    const orgCharge = { kind: 'org' as const, orgId: 'org-northwind', userId: 'session-owner-1' };
    const { billing, gateCalls, trackUsageCalls, releaseHoldCalls } = makeBilling({
      resolveCharge: async () => orgCharge,
    });
    const { deps } = makeDeps({
      billing,
      resolveBillingSession: makeBillingSession({ driveId: 'org-drive', ownerId: 'session-owner-1' }),
    });

    const result = await runBashInSandbox({ command: 'echo hi', ctx: makeCtx(), deps });

    expect(result).toMatchObject({ success: true });
    expect(gateCalls).toEqual([{ charge: orgCharge }]);
    expect(trackUsageCalls).toHaveLength(1);
    expect(trackUsageCalls[0]).toMatchObject({ charge: orgCharge, holdId: 'hold-1' });
    expect(releaseHoldCalls).toEqual([]);
  });

  it('WAL-9 (partial) an EMPTY org pool refuses the run by name before any machine is touched — nothing charged, no person gated', async () => {
    let reconnects = 0;
    const orgCharge = { kind: 'org' as const, orgId: 'org-northwind', userId: 'session-owner-1' };
    const { billing, gateCalls, trackUsageCalls, releaseHoldCalls } = makeBilling({
      resolveCharge: async () => orgCharge,
      gate: async (input) => {
        gateCalls.push(input);
        return { allowed: false, reason: 'org_wallet_empty', orgRefusal: 'org_wallet_empty' };
      },
    });
    const { deps } = makeDeps({
      billing,
      resolveBillingSession: makeBillingSession({ driveId: 'org-drive', ownerId: 'session-owner-1' }),
      reconnect: async () => {
        reconnects += 1;
        return makeSandbox({});
      },
    });

    const result = await runBashInSandbox({ command: 'echo hi', ctx: makeCtx(), deps });

    expect(result).toMatchObject({ success: false, reason: 'org_wallet_empty' });
    expect(gateCalls).toEqual([{ charge: orgCharge }]);
    expect(trackUsageCalls).toEqual([]);
    expect(releaseHoldCalls).toEqual([]);
    expect(reconnects).toBe(0);
  });

  it('WAL-9 (partial) a PAUSED org pool refuses with org_wallet_paused', async () => {
    const { billing } = makeBilling({
      resolveCharge: async () => ({ kind: 'org', orgId: 'org-northwind', userId: 'session-owner-1' }),
      gate: async () => ({ allowed: false, reason: 'org_wallet_paused', orgRefusal: 'org_wallet_paused' }),
    });
    const { deps } = makeDeps({ billing, resolveBillingSession: makeBillingSession({ driveId: 'org-drive' }) });
    const result = await runBashInSandbox({ command: 'echo hi', ctx: makeCtx(), deps });
    expect(result).toMatchObject({ success: false, reason: 'org_wallet_paused' });
  });

  it('WAL-9 (partial) a session whose drive cannot be resolved has no payer: refused payer_unresolved before any hold, never billed to a person', async () => {
    const { billing, gateCalls, trackUsageCalls } = makeBilling({ resolveCharge: async () => null });
    const { deps } = makeDeps({ billing, resolveBillingSession: makeBillingSession({ driveId: 'vanished-drive' }) });
    const result = await runBashInSandbox({ command: 'echo hi', ctx: makeCtx(), deps });
    expect(result).toMatchObject({ success: false, reason: 'payer_unresolved' });
    expect(gateCalls).toEqual([]);
    expect(trackUsageCalls).toEqual([]);
  });

  it("forwards ctx.agentPageId as pageId to trackUsage (purely descriptive per-agent attribution), so usage-breakdown can attribute cost to the right agent page", async () => {
    const clock = makeMutableClock(new Date('2026-06-01T12:00:00.000Z').getTime());
    const sandbox = makeSandbox({
      runCommand: async () => {
        clock.advance(3000);
        return { exitCode: 0, stdout: 'ok', stderr: '' };
      },
    });
    const { billing, trackUsageCalls } = makeBilling();
    const { deps } = makeDeps({
      billing,
      resolveBillingSession: makeBillingSession({ ownerId: 'acting-user', driveId: 'd1', workspaceId: 'ws-1' }),
      reconnect: async () => sandbox,
      now: clock.now,
    });

    await runBashInSandbox({
      command: 'echo hi',
      ctx: makeCtx({
        tenantId: 'acting-user',
        agentPageId: 'other-terminal-page',
      }),
      deps,
    });

    expect(trackUsageCalls).toEqual([
      { charge: { kind: 'user', userId: 'acting-user' }, holdId: 'hold-1', activeSeconds: 3, pageId: 'other-terminal-page', driveId: 'd1', workspaceId: 'ws-1' },
    ]);
  });

  it("gates and settles usage against the PAYER resolveCharge returns, not the session's raw ownerId, when they differ (owner-pays for a drive owned by someone else)", async () => {
    const clock = makeMutableClock(new Date('2026-06-01T12:00:00.000Z').getTime());
    const sandbox = makeSandbox({
      runCommand: async () => {
        clock.advance(2000);
        return { exitCode: 0, stdout: 'ok', stderr: '' };
      },
    });
    const { billing, gateCalls, trackUsageCalls } = makeBilling({
      resolveCharge: async () => ({ kind: 'user', userId: 'real-owner-99' }),
    });
    const { deps } = makeDeps({
      billing,
      resolveBillingSession: makeBillingSession({ ownerId: 'session-owner', driveId: 'd1', workspaceId: 'ws-1' }),
      reconnect: async () => sandbox,
      now: clock.now,
    });

    const result = await runBashInSandbox({
      command: 'echo hi',
      ctx: makeCtx({
        tenantId: 'acting-user',
        agentPageId: 'other-terminal-page',
      }),
      deps,
    });

    expect(result).toMatchObject({ success: true });
    expect(gateCalls).toEqual([{ charge: { kind: 'user', userId: 'real-owner-99' } }]);
    expect(trackUsageCalls).toEqual([
      { charge: { kind: 'user', userId: 'real-owner-99' }, holdId: 'hold-1', activeSeconds: 2, pageId: 'other-terminal-page', driveId: 'd1', workspaceId: 'ws-1' },
    ]);
  });

  // KEY ACCEPTANCE TEST (issue #2260): a session whose driveId differs from the
  // caller's SURFACE drive must bill the SESSION's payer, not the surface's.
  // Fails on master's `withMachineBilling` (which resolved payerId from
  // `ctx.tenantId`/`ctx.agentPageId` — the caller's client-influenceable
  // surface — via `resolveSandboxPayerId`, ignoring the session entirely).
  it("bills the SESSION's payer, not the caller's surface drive/tenant, when a session hosts a conversation from a DIFFERENT drive than the one it was spawned in", async () => {
    const clock = makeMutableClock(new Date('2026-06-01T12:00:00.000Z').getTime());
    const sandbox = makeSandbox({
      runCommand: async () => {
        clock.advance(4000);
        return { exitCode: 0, stdout: 'ok', stderr: '' };
      },
    });
    const resolveChargeCalls: Array<{ driveId: string | null; ownerId: string; actorId: string }> = [];
    const { billing, gateCalls, trackUsageCalls } = makeBilling({
      // Mirrors the real resolveSessionPayer rule: drive owner when set.
      resolveCharge: async (input) => {
        resolveChargeCalls.push(input);
        return { kind: 'user', userId: input.driveId ? `owner-of-${input.driveId}` : 'unreachable' };
      },
    });
    const { deps } = makeDeps({
      billing,
      // The SESSION's own facts — a DIFFERENT drive than the surface the agent
      // is chatting through (ctx below), and a different owner entirely. This
      // is exactly the R0 scenario: one session hosts many conversations,
      // possibly from agents in other drives.
      resolveBillingSession: async () => ({
        workspaceId: 'shared-session-1',
        driveId: 'session-own-drive',
        ownerId: 'session-own-owner',
      }),
      reconnect: async () => sandbox,
      now: clock.now,
    });

    const result = await runBashInSandbox({
      command: 'echo hi',
      ctx: makeCtx({
        // The SURFACE the caller happens to be chatting from — deliberately
        // DIFFERENT from the session's own drive/owner above.
        tenantId: 'surface-tenant-should-never-be-billed',
        driveId: 'surface-drive-should-never-be-billed',
        agentPageId: 'surface-agent-page',
      }),
      deps,
    });

    expect(result).toMatchObject({ success: true });
    // The payer was resolved from the SESSION's driveId, never the surface's.
    expect(resolveChargeCalls).toEqual([{ driveId: 'session-own-drive', ownerId: 'session-own-owner', actorId: 'u1' }]);
    expect(gateCalls).toEqual([{ charge: { kind: 'user', userId: 'owner-of-session-own-drive' } }]);
    expect(trackUsageCalls).toEqual([
      {
        charge: { kind: 'user', userId: 'owner-of-session-own-drive' },
        holdId: 'hold-1',
        activeSeconds: 4,
        // Still descriptive of which surface agent page the call came
        // through — just never the PAYER source.
        pageId: 'surface-agent-page',
        driveId: 'session-own-drive',
        workspaceId: 'shared-session-1',
      },
    ]);
  });
});

describe('readSandboxFileForCopy', () => {
  // This runner exists because everything readSandboxFile does to make a file
  // safe for a MODEL corrupts bytes destined for STORAGE. Each case below pins
  // one of those three transforms as absent.

  const fileOf = (content: string) =>
    makeSandbox({ readFileToBuffer: async () => Buffer.from(content) });

  it('given a file longer than the read window, should return every line, not the first page', async () => {
    const long = Array.from({ length: DEFAULT_READ_LINES * 2 }, (_, i) => `line ${i + 1}`).join('\n') + '\n';
    const { deps } = makeDeps({ reconnect: async () => fileOf(long) });
    const result = await readSandboxFileForCopy({ path: 'long.ts', ctx: makeCtx(), deps });
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.content).toBe(long);
  });

  it('given a line longer than MAX_LINE_BYTES, should not clip it or staple on an elision marker', async () => {
    const longLine = 'x'.repeat(MAX_LINE_BYTES * 3);
    const { deps } = makeDeps({ reconnect: async () => fileOf(longLine) });
    const result = await readSandboxFileForCopy({ path: 'min.js', ctx: makeCtx(), deps });
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.content).toBe(longLine);
    expect(result.content).not.toContain(LINE_ELISION_MARKER);
  });

  it('given a screenOutput hook, should NOT annotate — a copy is not model-visible output', async () => {
    // readSandboxFile screens here on purpose. This path must not: the banner
    // would land inside the user's document.
    const { deps } = makeDeps({ screenOutput: async (t) => `[SCREENED]${t}` });
    const result = await readSandboxFileForCopy({ path: 'a.txt', ctx: makeCtx(), deps });
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.content).toBe('file-contents');
    expect(result.content).not.toContain('[SCREENED]');
  });

  it('given a file over the write cap, should refuse rather than return a short copy', async () => {
    const { deps } = makeDeps({ reconnect: async () => fileOf('y'.repeat(MAX_WRITE_BYTES + 1)) });
    const result = await readSandboxFileForCopy({ path: 'huge.bin', ctx: makeCtx(), deps });
    expect(result).toMatchObject({ success: false, reason: 'content_too_large' });
  });

  it('given a file exactly at the cap, should allow it', async () => {
    const { deps } = makeDeps({ reconnect: async () => fileOf('y'.repeat(MAX_WRITE_BYTES)) });
    const result = await readSandboxFileForCopy({ path: 'edge.bin', ctx: makeCtx(), deps });
    expect(result.success).toBe(true);
  });

  it('given a missing file, should deny not_found', async () => {
    const { deps } = makeDeps({ reconnect: async () => makeSandbox({ readFileToBuffer: async () => null }) });
    const result = await readSandboxFileForCopy({ path: 'nope.txt', ctx: makeCtx(), deps });
    expect(result).toMatchObject({ success: false, reason: 'not_found' });
  });

  it('given a traversal path, should deny path_escape before provisioning', async () => {
    let acquired = false;
    const { deps } = makeDeps({
      acquireSandbox: async () => {
        acquired = true;
        return { ok: true, sandboxId: 'sbx-1', resumed: false, workspaceId: 'ws-1' };
      },
    });
    const result = await readSandboxFileForCopy({ path: '/etc/passwd', ctx: makeCtx(), deps });
    expect(result).toMatchObject({ success: false, reason: 'path_escape' });
    expect(acquired).toBe(false);
  });

  it('given the kill switch off, should deny before touching a sandbox', async () => {
    const { deps } = makeDeps({ isEnabled: () => false });
    const result = await readSandboxFileForCopy({ path: 'a.txt', ctx: makeCtx(), deps });
    expect(result).toMatchObject({ success: false, reason: 'kill_switch_off' });
  });

  it('given a successful copy read, should release its slot and audit', async () => {
    const { deps, audits, slots } = makeDeps();
    await readSandboxFileForCopy({ path: 'a.txt', ctx: makeCtx(), deps });
    expect(audits[0]?.exitCode).toBe(0);
    expect(audits[0]?.code).toContain('copyRead');
    expect(slots.released).toBe(1);
  });

  it('given a binary file, should refuse rather than hand back a lossily-decoded copy', async () => {
    // 0xFF/0xFE are not valid UTF-8. toString('utf8') turns them into U+FFFD
    // without complaint, so a PNG would "copy" successfully and arrive corrupt.
    const binary = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xff, 0xfe, 0x00, 0x01]);
    const { deps } = makeDeps({
      reconnect: async () => makeSandbox({ readFileToBuffer: async () => binary }),
    });
    const result = await readSandboxFileForCopy({ path: 'logo.png', ctx: makeCtx(), deps });
    expect(result).toMatchObject({ success: false, reason: 'binary_content' });
    // The TEXT copy refuses; the refusal must name the copy that does work, or
    // the agent concludes binary files cannot reach the drive at all.
    if (!result.success) expect(result.error).toContain('new_file_page');
  });

  it('given valid multi-byte UTF-8, should NOT mistake it for binary', async () => {
    const { deps } = makeDeps({
      reconnect: async () => makeSandbox({ readFileToBuffer: async () => Buffer.from('héllo 😀 ünïcødé') }),
    });
    const result = await readSandboxFileForCopy({ path: 'u.txt', ctx: makeCtx(), deps });
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.content).toBe('héllo 😀 ünïcødé');
  });

  it('should measure the cap in BYTES, not characters', async () => {
    // A multi-byte file whose character count sits exactly at the cap is twice
    // that many bytes on disk, and must be refused.
    //
    // (Measuring the buffer rather than the decoded string is also more honest,
    // but it is not independently observable: anything that reaches the success
    // path round-trips, so the two lengths agree there by construction.)
    const overCap = Buffer.from('é'.repeat(MAX_WRITE_BYTES)); // 2 bytes each
    const { deps } = makeDeps({
      reconnect: async () => makeSandbox({ readFileToBuffer: async () => overCap }),
    });
    const result = await readSandboxFileForCopy({ path: 'big.txt', ctx: makeCtx(), deps });
    expect(result).toMatchObject({ success: false, reason: 'content_too_large' });
  });

  it('should report bytes as the file size on disk', async () => {
    const { deps } = makeDeps({
      reconnect: async () => makeSandbox({ readFileToBuffer: async () => Buffer.from('é') }),
    });
    const result = await readSandboxFileForCopy({ path: 'e.txt', ctx: makeCtx(), deps });
    if (!result.success) return;
    expect(result.bytes).toBe(2);
  });

  it('preserves bytes exactly — CRLF, tabs, trailing newline, unicode', async () => {
    const tricky = 'a\r\n\tb\n😀\n\n';
    const { deps } = makeDeps({ reconnect: async () => fileOf(tricky) });
    const result = await readSandboxFileForCopy({ path: 't.txt', ctx: makeCtx(), deps });
    if (!result.success) return;
    expect(result.content).toBe(tricky);
  });
});


/** Bytes no UTF-8 decoder round-trips: the copy is only honest if these arrive as-is. */
const PDF_BYTES = Uint8Array.from([0x25, 0x50, 0x44, 0x46, 0x2d, 0xff, 0xfe, 0x00, 0x01, 0x89, 0x0a]);

describe('resolveMaxBinaryCopyBytes', () => {
  it('given no override, should default to 250 MB', () => {
    expect(resolveMaxBinaryCopyBytes({})).toBe(250 * 1024 * 1024);
    expect(DEFAULT_MAX_BINARY_COPY_BYTES).toBe(250 * 1024 * 1024);
  });

  it('given a positive integer override, should use it', () => {
    expect(resolveMaxBinaryCopyBytes({ SANDBOX_MAX_BINARY_COPY_BYTES: '1048576' })).toBe(1048576);
  });

  it('given a malformed or non-positive override, should keep the default rather than open or close the cap by accident', () => {
    for (const raw of ['', 'abc', '-5', '0', '1.5', '10MB']) {
      expect(resolveMaxBinaryCopyBytes({ SANDBOX_MAX_BINARY_COPY_BYTES: raw }), raw).toBe(DEFAULT_MAX_BINARY_COPY_BYTES);
    }
  });

  it('the binary cap is far above the text cap, and the per-op timeout above the 30 s fs default', () => {
    expect(MAX_BINARY_COPY_BYTES).toBeGreaterThan(MAX_WRITE_BYTES);
    expect(BINARY_COPY_TIMEOUT_MS).toBeGreaterThan(30_000);
  });
});

describe('writeSandboxBinaryFile', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  /** A sandbox that records every fs write and command, so ordering is observable. */
  function recordingSandbox(over: Partial<ExecutableSandbox> = {}) {
    const events: Array<
      | { kind: 'write'; path: string; content: string | Uint8Array; timeoutMs?: number }
      | { kind: 'cmd'; cmd: string; args: string[] }
    > = [];
    const sandbox = makeSandbox({
      writeFiles: async (files, options) => {
        for (const f of files) events.push({ kind: 'write', path: f.path, content: f.content, timeoutMs: options?.timeoutMs });
      },
      runCommand: async ({ cmd, args = [] }) => {
        events.push({ kind: 'cmd', cmd, args });
        return { exitCode: 0, stdout: '', stderr: '' };
      },
      ...over,
    });
    return { sandbox, events };
  }

  it('given non-UTF-8 bytes, should hand the sandbox exactly those bytes', async () => {
    const { sandbox, events } = recordingSandbox();
    const { deps } = makeDeps({ reconnect: async () => sandbox });
    const result = await writeSandboxBinaryFile({ path: 'in/x.pdf', content: PDF_BYTES, ctx: makeCtx(), deps });
    expect(result).toEqual({ success: true, path: 'in/x.pdf', bytesWritten: PDF_BYTES.byteLength });
    const write = events.find((e) => e.kind === 'write');
    expect(write && write.kind === 'write' && Buffer.from(write.content as Uint8Array).equals(Buffer.from(PDF_BYTES))).toBe(true);
  });

  it('should write to a temp path in the same directory and rename it into place, never writing the target directly', async () => {
    const { sandbox, events } = recordingSandbox();
    const { deps } = makeDeps({ reconnect: async () => sandbox });
    await writeSandboxBinaryFile({ path: 'in/x.pdf', content: PDF_BYTES, ctx: makeCtx(), deps });

    const target = `${SANDBOX_ROOT}/in/x.pdf`;
    const writes = events.filter((e) => e.kind === 'write');
    expect(writes).toHaveLength(1);
    const tempPath = (writes[0] as { path: string }).path;
    expect(tempPath).not.toBe(target);
    expect(tempPath.startsWith(`${SANDBOX_ROOT}/in/`)).toBe(true);
    expect(tempPath.endsWith('.tmp')).toBe(true);

    // The rename comes AFTER the write, moves exactly temp -> target, and the
    // paths are positional data, never spliced into the script.
    const cmdIndex = events.findIndex((e) => e.kind === 'cmd');
    expect(cmdIndex).toBeGreaterThan(events.indexOf(writes[0]));
    const cmd = events[cmdIndex] as { cmd: string; args: string[] };
    expect(cmd.cmd).toBe('sh');
    expect(cmd.args.slice(-2)).toEqual([tempPath, target]);
    expect(cmd.args[1]).not.toContain(target);
    expect(cmd.args[1]).toContain('mv -f');
  });

  it('should bound the transfer with its own timeout, above the 30 s fs default', async () => {
    const { sandbox, events } = recordingSandbox();
    const { deps } = makeDeps({ reconnect: async () => sandbox });
    await writeSandboxBinaryFile({ path: 'x.pdf', content: PDF_BYTES, ctx: makeCtx(), deps });
    const write = events.find((e) => e.kind === 'write') as { timeoutMs?: number };
    expect(write.timeoutMs).toBe(BINARY_COPY_TIMEOUT_MS);
  });

  it('given a write that fails or times out, should never rename, should clean the temp file, and should report execution_failed', async () => {
    const commands: string[][] = [];
    const sandbox = makeSandbox({
      writeFiles: async () => {
        throw new Error('Sandbox filesystem write timed out after 90000ms');
      },
      runCommand: async ({ args = [] }) => {
        commands.push(args);
        return { exitCode: 0, stdout: '', stderr: '' };
      },
    });
    const { deps, audits, slots } = makeDeps({ reconnect: async () => sandbox });
    const result = await writeSandboxBinaryFile({ path: 'x.pdf', content: PDF_BYTES, ctx: makeCtx(), deps });
    expect(result).toMatchObject({ success: false, reason: 'execution_failed' });
    expect(commands.some((a) => a[1]?.includes('mv'))).toBe(false);
    expect(commands.some((a) => a[1]?.includes('rm -f'))).toBe(true);
    expect(audits[audits.length - 1]?.anomaly).toBe('nonzero_exit');
    expect(slots.released).toBe(1);
  });

  it('given a rename that fails, should clean the temp file and report execution_failed', async () => {
    const commands: string[][] = [];
    const sandbox = makeSandbox({
      runCommand: async ({ args = [] }) => {
        commands.push(args);
        const isMove = args[1]?.includes('mv -f');
        return { exitCode: isMove ? 1 : 0, stdout: '', stderr: isMove ? 'mv: cannot move' : '' };
      },
    });
    const { deps } = makeDeps({ reconnect: async () => sandbox });
    const result = await writeSandboxBinaryFile({ path: 'x.pdf', content: PDF_BYTES, ctx: makeCtx(), deps });
    expect(result).toMatchObject({ success: false, reason: 'execution_failed' });
    expect(commands.some((a) => a[1]?.includes('rm -f'))).toBe(true);
  });

  it('should ask the rename to report through the stdout sentinel, so it does not pay the exec socket tail', async () => {
    const seen: Array<string | undefined> = [];
    const sandbox = makeSandbox({
      runCommand: async ({ stdoutSentinel }) => {
        seen.push(stdoutSentinel);
        return { exitCode: 0, stdout: '', stderr: '' };
      },
    });
    const { deps } = makeDeps({ reconnect: async () => sandbox });
    await writeSandboxBinaryFile({ path: 'x.pdf', content: PDF_BYTES, ctx: makeCtx(), deps });
    expect(seen[0]).toBe(BINARY_COPY_SENTINEL);
  });

  it('given a traversal path, should deny path_escape before provisioning and audit a blocked_command', async () => {
    let acquired = false;
    const { deps, audits } = makeDeps({
      acquireSandbox: async () => {
        acquired = true;
        return { ok: true, sandboxId: 'sbx-1', resumed: false, workspaceId: 'ws-1' };
      },
    });
    const result = await writeSandboxBinaryFile({ path: '../../etc/passwd', content: PDF_BYTES, ctx: makeCtx(), deps });
    expect(result).toMatchObject({ success: false, reason: 'path_escape' });
    expect(audits[0]?.anomaly).toBe('blocked_command');
    expect(acquired).toBe(false);
  });

  it('given the kill switch off, should deny before touching a sandbox', async () => {
    const { deps } = makeDeps({ isEnabled: () => false });
    const result = await writeSandboxBinaryFile({ path: 'x.pdf', content: PDF_BYTES, ctx: makeCtx(), deps });
    expect(result).toMatchObject({ success: false, reason: 'kill_switch_off' });
  });

  it('given a body over the (env-overridden) binary cap, should refuse before provisioning, and accept one at the cap', async () => {
    vi.stubEnv('SANDBOX_MAX_BINARY_COPY_BYTES', '8');
    vi.resetModules();
    const runners = await import('../tool-runners');
    expect(runners.MAX_BINARY_COPY_BYTES).toBe(8);

    let acquired = 0;
    const { deps } = makeDeps({
      acquireSandbox: async () => {
        acquired += 1;
        return { ok: true, sandboxId: 'sbx-1', resumed: false, workspaceId: 'ws-1' };
      },
    });
    const over = await runners.writeSandboxBinaryFile({ path: 'x.bin', content: new Uint8Array(9), ctx: makeCtx(), deps });
    expect(over).toMatchObject({ success: false, reason: 'content_too_large' });
    expect(acquired).toBe(0);

    const at = await runners.writeSandboxBinaryFile({ path: 'x.bin', content: new Uint8Array(8), ctx: makeCtx(), deps });
    expect(at.success).toBe(true);
  });

  it('given a successful write, should audit it with its size and release the slot', async () => {
    const { deps, audits, slots } = makeDeps();
    await writeSandboxBinaryFile({ path: 'x.pdf', content: PDF_BYTES, ctx: makeCtx(), deps });
    expect(audits[audits.length - 1]).toMatchObject({ exitCode: 0, code: `binaryWrite x.pdf (${PDF_BYTES.byteLength} bytes)` });
    expect(slots.released).toBe(1);
  });
});

describe('copySandboxFile — a sandbox file to another sandbox file, without leaving the sandbox', () => {
  function cmdSandbox(result: { exitCode: number; stdout?: string }) {
    const calls: Array<{ cmd: string; args: string[]; stdoutSentinel?: string }> = [];
    const reads: string[] = [];
    const writes: string[] = [];
    const sandbox = makeSandbox({
      runCommand: async ({ cmd, args = [], stdoutSentinel }) => {
        calls.push({ cmd, args, stdoutSentinel });
        return { exitCode: result.exitCode, stdout: result.stdout ?? '', stderr: '' };
      },
      readFileToBuffer: async ({ path }) => {
        reads.push(path);
        return null;
      },
      writeFiles: async (files) => {
        writes.push(...files.map((f) => f.path));
      },
    });
    return { sandbox, calls, reads, writes };
  }

  it('copies in ONE exec — cp to a sibling temp file, then mv into place — with no bytes through the server', async () => {
    const { sandbox, calls, reads, writes } = cmdSandbox({ exitCode: 0, stdout: '1234\n' });
    const { deps } = makeDeps({ reconnect: async () => sandbox });
    const result = await copySandboxFile({ fromPath: 'a.png', toPath: 'out/b.png', ctx: makeCtx(), deps });
    expect(result).toEqual({ success: true, path: 'out/b.png', bytesWritten: 1234 });
    expect(calls).toHaveLength(1);
    expect(reads).toHaveLength(0);
    expect(writes).toHaveLength(0);
    const { args, stdoutSentinel } = calls[0];
    expect(stdoutSentinel).toBe(BINARY_COPY_SENTINEL);
    expect(args[1]).toContain('cp -f --');
    expect(args[1]).toContain('mv -f --');
    // Paths are positional data, never spliced into the script.
    const [src, dst, tmp] = args.slice(-3);
    expect([src, dst]).toEqual([`${SANDBOX_ROOT}/a.png`, `${SANDBOX_ROOT}/out/b.png`]);
    expect(tmp.startsWith(`${dst}.pagespace-copy-`)).toBe(true);
    expect(args[1]).not.toContain(dst);
  });

  it('given a missing source, should deny not_found', async () => {
    const { sandbox } = cmdSandbox({ exitCode: 44 });
    const { deps } = makeDeps({ reconnect: async () => sandbox });
    const result = await copySandboxFile({ fromPath: 'nope', toPath: 'b', ctx: makeCtx(), deps });
    expect(result).toMatchObject({ success: false, reason: 'not_found' });
  });

  it('given an empty source, should refuse rather than empty the destination', async () => {
    const { sandbox } = cmdSandbox({ exitCode: 45 });
    const { deps } = makeDeps({ reconnect: async () => sandbox });
    const result = await copySandboxFile({ fromPath: 'empty', toPath: 'b', ctx: makeCtx(), deps });
    expect(result).toMatchObject({ success: false, reason: 'empty_source' });
  });

  it('given a cp/mv failure, should report execution_failed and audit the anomaly', async () => {
    const { sandbox } = cmdSandbox({ exitCode: 1 });
    const { deps, audits, slots } = makeDeps({ reconnect: async () => sandbox });
    const result = await copySandboxFile({ fromPath: 'a', toPath: 'b', ctx: makeCtx(), deps });
    expect(result).toMatchObject({ success: false, reason: 'execution_failed' });
    expect(audits[audits.length - 1]?.anomaly).toBe('nonzero_exit');
    expect(slots.released).toBe(1);
  });

  it('given a traversal on either side, should deny path_escape before provisioning', async () => {
    let acquired = false;
    const { deps } = makeDeps({
      acquireSandbox: async () => {
        acquired = true;
        return { ok: true, sandboxId: 'sbx-1', resumed: false, workspaceId: 'ws-1' };
      },
    });
    expect(await copySandboxFile({ fromPath: '../../etc/passwd', toPath: 'b', ctx: makeCtx(), deps })).toMatchObject({ reason: 'path_escape' });
    expect(await copySandboxFile({ fromPath: 'a', toPath: '/etc/x', ctx: makeCtx(), deps })).toMatchObject({ reason: 'path_escape' });
    expect(acquired).toBe(false);
  });

  it('given the kill switch off, should deny before touching a sandbox', async () => {
    const { deps } = makeDeps({ isEnabled: () => false });
    expect(await copySandboxFile({ fromPath: 'a', toPath: 'b', ctx: makeCtx(), deps })).toMatchObject({ reason: 'kill_switch_off' });
  });
});

describe('readSandboxBinaryFileForCopy', () => {
  /** A sandbox whose `stat` reports `size` and whose fs read returns `buffer`. */
  function sizedSandbox({ size, buffer, statExit = 0 }: { size: number | string; buffer: Buffer | null; statExit?: number }) {
    const reads: Array<{ path: string; timeoutMs?: number }> = [];
    const sandbox = makeSandbox({
      runCommand: async () => ({ exitCode: statExit, stdout: statExit === 0 ? `${size}\n` : '', stderr: '' }),
      readFileToBuffer: async (args) => {
        reads.push(args);
        return buffer;
      },
    });
    return { sandbox, reads };
  }

  it('given a binary file, should return its bytes exactly — no UTF-8 decode', async () => {
    const buf = Buffer.from(PDF_BYTES);
    const { sandbox } = sizedSandbox({ size: buf.byteLength, buffer: buf });
    const { deps } = makeDeps({ reconnect: async () => sandbox });
    const result = await readSandboxBinaryFileForCopy({ path: 'out/x.png', maxBytes: 1024, ctx: makeCtx(), deps });
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(Buffer.compare(result.content, buf)).toBe(0);
    expect(result.bytes).toBe(buf.byteLength);
  });

  it('given a file over the caller cap by stat, should refuse WITHOUT reading it into memory', async () => {
    const { sandbox, reads } = sizedSandbox({ size: 2048, buffer: Buffer.alloc(2048) });
    const { deps, slots } = makeDeps({ reconnect: async () => sandbox });
    const result = await readSandboxBinaryFileForCopy({ path: 'big.bin', maxBytes: 1024, ctx: makeCtx(), deps });
    expect(result).toMatchObject({ success: false, reason: 'content_too_large' });
    expect(reads).toHaveLength(0);
    expect(slots.released).toBe(1);
  });

  it('given a caller cap above the binary cap, should still enforce the binary cap', async () => {
    const { sandbox, reads } = sizedSandbox({ size: MAX_BINARY_COPY_BYTES + 1, buffer: null });
    const { deps } = makeDeps({ reconnect: async () => sandbox });
    const result = await readSandboxBinaryFileForCopy({
      path: 'big.bin',
      maxBytes: MAX_BINARY_COPY_BYTES * 4,
      ctx: makeCtx(),
      deps,
    });
    expect(result).toMatchObject({ success: false, reason: 'content_too_large' });
    expect(reads).toHaveLength(0);
  });

  it('given a file that grew past the cap between stat and read, should still refuse', async () => {
    const { sandbox } = sizedSandbox({ size: 10, buffer: Buffer.alloc(2048) });
    const { deps } = makeDeps({ reconnect: async () => sandbox });
    const result = await readSandboxBinaryFileForCopy({ path: 'grow.bin', maxBytes: 1024, ctx: makeCtx(), deps });
    expect(result).toMatchObject({ success: false, reason: 'content_too_large' });
  });

  it('given a file stat cannot find, should deny not_found without a read', async () => {
    const { sandbox, reads } = sizedSandbox({ size: 0, buffer: null, statExit: 44 });
    const { deps } = makeDeps({ reconnect: async () => sandbox });
    const result = await readSandboxBinaryFileForCopy({ path: 'nope.bin', maxBytes: 1024, ctx: makeCtx(), deps });
    expect(result).toMatchObject({ success: false, reason: 'not_found' });
    expect(reads).toHaveLength(0);
  });

  it('should read with the binary copy timeout, above the 30 s fs default', async () => {
    const { sandbox, reads } = sizedSandbox({ size: 3, buffer: Buffer.from('abc') });
    const { deps } = makeDeps({ reconnect: async () => sandbox });
    await readSandboxBinaryFileForCopy({ path: 'a.bin', maxBytes: 1024, ctx: makeCtx(), deps });
    expect(reads[0]).toEqual({ path: `${SANDBOX_ROOT}/a.bin`, timeoutMs: BINARY_COPY_TIMEOUT_MS });
  });

  it('given a traversal path, should deny path_escape before provisioning', async () => {
    let acquired = false;
    const { deps } = makeDeps({
      acquireSandbox: async () => {
        acquired = true;
        return { ok: true, sandboxId: 'sbx-1', resumed: false, workspaceId: 'ws-1' };
      },
    });
    const result = await readSandboxBinaryFileForCopy({ path: '/etc/shadow', maxBytes: 1024, ctx: makeCtx(), deps });
    expect(result).toMatchObject({ success: false, reason: 'path_escape' });
    expect(acquired).toBe(false);
  });

  it('given a successful read, should audit it and release the slot', async () => {
    const { sandbox } = sizedSandbox({ size: 3, buffer: Buffer.from('abc') });
    const { deps, audits, slots } = makeDeps({ reconnect: async () => sandbox });
    await readSandboxBinaryFileForCopy({ path: 'a.bin', maxBytes: 1024, ctx: makeCtx(), deps });
    expect(audits[audits.length - 1]).toMatchObject({ exitCode: 0, code: 'binaryRead a.bin (3 bytes)' });
    // Two short sessions (probe, then read) — every slot taken is given back.
    expect(slots.acquired).toBe(2);
    expect(slots.released).toBe(2);
  });
});


describe('binary copies — review #3016', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  /**
   * A LOCAL environment's exec: ignores `stdoutSentinel` and returns the shell's
   * own exit code, which — the sentinel `echo` being the last command — is 0.
   * The helper's real status is only on the sentinel line.
   */
  function localExec(helperExit: number, stdout = '') {
    return async (): Promise<SandboxRunResult> => ({
      exitCode: 0,
      stdout: `${stdout}${BINARY_COPY_SENTINEL} ${helperExit}\n`,
      stderr: '',
    });
  }

  describe('#2: a target that is an existing directory', () => {
    it('writeSandboxBinaryFile refuses target_is_directory instead of moving the file INTO it, and removes the temp file', async () => {
      const scripts: string[] = [];
      const sandbox = makeSandbox({
        runCommand: async ({ args = [] }) => {
          scripts.push(args[1] ?? '');
          // The rename script answers 21 for a directory target.
          return { exitCode: args[1]?.includes('mv -f') ? 21 : 0, stdout: '', stderr: '' };
        },
      });
      const { deps } = makeDeps({ reconnect: async () => sandbox });
      const result = await writeSandboxBinaryFile({ path: 'exhibits', content: PDF_BYTES, ctx: makeCtx(), deps });
      expect(result).toMatchObject({ success: false, reason: 'target_is_directory' });
      expect(scripts[0]).toContain('[ -d "$2" ]');
      expect(scripts.some((sc) => sc.includes('rm -f'))).toBe(true);
    });

    it('copySandboxFile refuses a directory target the same way', async () => {
      const sandbox = makeSandbox({ runCommand: async () => ({ exitCode: 21, stdout: '', stderr: '' }) });
      const { deps } = makeDeps({ reconnect: async () => sandbox });
      const result = await copySandboxFile({ fromPath: 'a.pdf', toPath: 'exhibits', ctx: makeCtx(), deps });
      expect(result).toMatchObject({ success: false, reason: 'target_is_directory' });
    });
  });

  describe('#3: the helper status comes from the sentinel line, on every substrate', () => {
    it('a local env whose mv failed (sentinel 1, shell exit 0) is a FAILURE, not a success', async () => {
      const sandbox = makeSandbox({ runCommand: localExec(1) });
      const { deps } = makeDeps({ reconnect: async () => sandbox });
      const result = await writeSandboxBinaryFile({ path: 'x.pdf', content: PDF_BYTES, ctx: makeCtx(), deps });
      expect(result).toMatchObject({ success: false, reason: 'execution_failed' });
    });

    it('a local env whose rename succeeded (sentinel 0) is a success', async () => {
      const sandbox = makeSandbox({ runCommand: localExec(0) });
      const { deps } = makeDeps({ reconnect: async () => sandbox });
      const result = await writeSandboxBinaryFile({ path: 'x.pdf', content: PDF_BYTES, ctx: makeCtx(), deps });
      expect(result.success).toBe(true);
    });

    it('a local env reports a missing source through the sentinel (44) as not_found', async () => {
      const sandbox = makeSandbox({ runCommand: localExec(44) });
      const { deps } = makeDeps({ reconnect: async () => sandbox });
      const result = await readSandboxBinaryFileForCopy({ path: 'nope.pdf', maxBytes: 1024, ctx: makeCtx(), deps });
      expect(result).toMatchObject({ success: false, reason: 'not_found' });
    });

    it('a local env (macOS) gets its size through the portable probe, so the pre-read cap still applies', async () => {
      const reads: string[] = [];
      const scripts: string[] = [];
      const sandbox = makeSandbox({
        runCommand: async ({ args = [] }) => {
          scripts.push(args[1] ?? '');
          return { exitCode: 0, stdout: `4096\n${BINARY_COPY_SENTINEL} 0\n`, stderr: '' };
        },
        readFileToBuffer: async ({ path }) => {
          reads.push(path);
          return Buffer.alloc(4096);
        },
      });
      const { deps } = makeDeps({ reconnect: async () => sandbox });
      const result = await readSandboxBinaryFileForCopy({ path: 'big.pdf', maxBytes: 1024, ctx: makeCtx(), deps });
      expect(result).toMatchObject({ success: false, reason: 'content_too_large' });
      expect(reads).toHaveLength(0);
      // GNU first, BSD (`stat -f %z`) when that fails.
      expect(scripts[0]).toContain('stat -L -c %s');
      expect(scripts[0]).toContain('stat -L -f %z');
    });

    it('an unparseable size is an ERROR, not a skipped check', async () => {
      const reads: string[] = [];
      const sandbox = makeSandbox({
        runCommand: async () => ({ exitCode: 0, stdout: 'stat: illegal option -- c', stderr: '' }),
        readFileToBuffer: async ({ path }) => {
          reads.push(path);
          return Buffer.alloc(8);
        },
      });
      const { deps } = makeDeps({ reconnect: async () => sandbox });
      const result = await readSandboxBinaryFileForCopy({ path: 'a.pdf', maxBytes: 1024, ctx: makeCtx(), deps });
      expect(result).toMatchObject({ success: false, reason: 'execution_failed' });
      expect(reads).toHaveLength(0);
    });

    it('a local env that refuses an oversize read (grant denied: too_large) surfaces as content_too_large', async () => {
      const sandbox = makeSandbox({
        runCommand: localExec(0, '100\n'),
        readFileToBuffer: async () => {
          throw new LocalEnvGrantDeniedError('env-1', 'too_large');
        },
      });
      const { deps } = makeDeps({ reconnect: async () => sandbox });
      const result = await readSandboxBinaryFileForCopy({ path: 'a.pdf', maxBytes: 1024, ctx: makeCtx(), deps });
      expect(result).toMatchObject({ success: false, reason: 'content_too_large' });
    });
  });

  describe('#1: the read admits its probed size to the caller\'s byte budget before reading', () => {
    it('given a refusal from admit, should refuse copy_budget_exhausted WITHOUT reading', async () => {
      const reads: string[] = [];
      const admitted: number[] = [];
      const sandbox = makeSandbox({
        runCommand: async () => ({ exitCode: 0, stdout: '300\n', stderr: '' }),
        readFileToBuffer: async ({ path }) => {
          reads.push(path);
          return Buffer.alloc(300);
        },
      });
      const { deps } = makeDeps({ reconnect: async () => sandbox });
      const result = await readSandboxBinaryFileForCopy({
        path: 'a.pdf',
        maxBytes: 1024,
        admit: async (bytes) => {
          admitted.push(bytes);
          return false;
        },
        ctx: makeCtx(),
        deps,
      });
      expect(result).toMatchObject({ success: false, reason: 'copy_budget_exhausted' });
      expect(admitted).toEqual([300]);
      expect(reads).toHaveLength(0);
    });
  });

  describe('review #3016 round 2 (E): the budget wait holds no exec slot and no billing hold', () => {
    it('calls admit BETWEEN sessions — no slot held, no hold placed — and reads only after it grants', async () => {
      const holds = { placed: 0, released: 0, settled: 0 };
      const atAdmit: Array<{ slotsHeld: number; holdsOpen: number }> = [];
      const sandbox = makeSandbox({
        runCommand: async () => ({ exitCode: 0, stdout: '300\n', stderr: '' }),
        readFileToBuffer: async () => Buffer.alloc(300),
      });
      const { deps, slots } = makeDeps({
        reconnect: async () => sandbox,
        resolveBillingSession: async () => ({ workspaceId: 'ws-1', driveId: 'd1', ownerId: 'u1' }),
        billing: {
          resolveCharge: async () => ({ kind: 'user', userId: 'u1' }) as unknown as ComputeCharge,
          gate: async () => { holds.placed += 1; return { allowed: true, holdId: `h${holds.placed}` }; },
          trackUsage: async () => { holds.settled += 1; return { persisted: true } as never; },
          releaseHold: async () => { holds.released += 1; },
        },
      });
      const result = await readSandboxBinaryFileForCopy({
        path: 'a.pdf',
        maxBytes: 1024,
        admit: async () => {
          atAdmit.push({ slotsHeld: slots.acquired - slots.released, holdsOpen: holds.placed - holds.settled - holds.released });
          return true;
        },
        ctx: makeCtx(),
        deps,
      });
      expect(result.success).toBe(true);
      expect(atAdmit).toEqual([{ slotsHeld: 0, holdsOpen: 0 }]);
    });

    it('refuses a file that grew past the reserved (probed) size, even under the cap', async () => {
      const sandbox = makeSandbox({
        runCommand: async () => ({ exitCode: 0, stdout: '10\n', stderr: '' }),
        readFileToBuffer: async () => Buffer.alloc(500),
      });
      const { deps } = makeDeps({ reconnect: async () => sandbox });
      const result = await readSandboxBinaryFileForCopy({ path: 'a.pdf', maxBytes: 1024, admit: async () => true, ctx: makeCtx(), deps });
      expect(result).toMatchObject({ success: false, reason: 'execution_failed' });
    });
  });

  describe('#4: one deadline across the steps', () => {
    it('given a write that hangs, should return copy_deadline_exceeded AT the deadline, remove the temp file and never rename', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(NOW);
      const scripts: string[] = [];
      let writeTimeout: number | undefined;
      const sandbox = makeSandbox({
        writeFiles: (_files, options) => {
          writeTimeout = options?.timeoutMs;
          return new Promise<void>(() => {});
        },
        runCommand: async ({ args = [] }) => {
          scripts.push(args[1] ?? '');
          return { exitCode: 0, stdout: '', stderr: '' };
        },
      });
      const { deps } = makeDeps({ reconnect: async () => sandbox, now: () => new Date() });
      let result: Awaited<ReturnType<typeof writeSandboxBinaryFile>> | undefined;
      void writeSandboxBinaryFile({
        path: 'x.pdf',
        content: PDF_BYTES,
        deadlineAt: NOW.getTime() + 5_000,
        ctx: makeCtx(),
        deps,
      }).then((r) => {
        result = r;
      });
      await vi.advanceTimersByTimeAsync(4_999);
      expect(result).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      expect(result).toMatchObject({ success: false, reason: 'copy_deadline_exceeded' });
      // The driver's own budget was clipped to what was left, not the 90 s default.
      expect(writeTimeout).toBeLessThanOrEqual(5_000);
      expect(scripts.some((sc) => sc.includes('mv -f'))).toBe(false);
      expect(scripts.some((sc) => sc.includes('rm -f'))).toBe(true);
    });

    it('given a deadline already past, should refuse before provisioning', async () => {
      let acquired = false;
      const { deps } = makeDeps({
        acquireSandbox: async () => {
          acquired = true;
          return { ok: true, sandboxId: 'sbx-1', resumed: false, workspaceId: 'ws-1' };
        },
      });
      const result = await readSandboxBinaryFileForCopy({
        path: 'a.pdf',
        maxBytes: 1024,
        deadlineAt: NOW.getTime() - 1,
        ctx: makeCtx(),
        deps,
      });
      expect(result).toMatchObject({ success: false, reason: 'copy_deadline_exceeded' });
      expect(acquired).toBe(false);
    });

    it('given a read that hangs, should return copy_deadline_exceeded at the deadline', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(NOW);
      const sandbox = makeSandbox({
        runCommand: async () => ({ exitCode: 0, stdout: '10\n', stderr: '' }),
        readFileToBuffer: () => new Promise<Buffer | null>(() => {}),
      });
      const { deps } = makeDeps({ reconnect: async () => sandbox, now: () => new Date() });
      let result: Awaited<ReturnType<typeof readSandboxBinaryFileForCopy>> | undefined;
      void readSandboxBinaryFileForCopy({ path: 'a.pdf', maxBytes: 1024, deadlineAt: NOW.getTime() + 3_000, ctx: makeCtx(), deps }).then((r) => {
        result = r;
      });
      await vi.advanceTimersByTimeAsync(3_000);
      expect(result).toMatchObject({ success: false, reason: 'copy_deadline_exceeded' });
    });
  });
});

/**
 * Requirement 6: a caller who cannot tell "your machine is not connected" from
 * "your machine's owner denied you" debugs the wrong layer. Both the reason
 * word and the copy the agent actually reads are pinned here.
 */
describe('a LOCAL environment\'s two refusals stay distinguishable all the way to the agent', () => {
  it('should map not_connected and bind_policy to reasons of their own', () => {
    expect(localRefusalToToolDenial('not_connected')).toBe('local_not_connected');
    expect(localRefusalToToolDenial('bind_policy')).toBe('local_bind_denied');
    expect(localRefusalToToolDenial('not_connected')).not.toBe(localRefusalToToolDenial('bind_policy'));
  });

  it('should map server_denied to a reason of its own — PageSpace refused to sign, which neither the requester nor the machine fixes', () => {
    expect(localRefusalToToolDenial('server_denied')).toBe('local_server_denied');
    // The bind-time twin: a machine whose server policy allows nothing (GA wave 1) — same owner, same fix.
    expect(localRefusalToToolDenial('no_server_ops')).toBe('local_server_denied');
    expect(localRefusalToToolDenial('server_denied')).not.toBe(localRefusalToToolDenial('not_connected'));
    expect(localRefusalToToolDenial('server_denied')).not.toBe(localRefusalToToolDenial('bind_policy'));
  });

  it('given exec throws the typed LocalEnvServerDeniedError (the server refused to sign), the agent should receive local_server_denied — not execution_failed', async () => {
    const { deps } = makeDeps({
      reconnect: async () =>
        makeSandbox({
          runCommand: async () => {
            throw new LocalEnvServerDeniedError('env-1', 'server_denied');
          },
        }),
    });
    const result = await runBashInSandbox({ command: 'echo hi', ctx: makeCtx(), deps });
    expect(result).toEqual({ success: false, reason: 'local_server_denied', error: DENIAL_MESSAGES.local_server_denied });
  });

  it.each([
    ['writeSandboxFile', (deps: SandboxRunDeps) => writeSandboxFile({ path: 'a.txt', content: 'hi', ctx: makeCtx(), deps })],
    ['readSandboxFile', (deps: SandboxRunDeps) => readSandboxFile({ path: 'a.txt', ctx: makeCtx(), deps })],
    ['readSandboxFileForCopy', (deps: SandboxRunDeps) => readSandboxFileForCopy({ path: 'a.txt', ctx: makeCtx(), deps })],
    ['editSandboxFile (read leg)', (deps: SandboxRunDeps) => editSandboxFile({ path: 'a.txt', oldString: 'x', newString: 'y', ctx: makeCtx(), deps })],
  ] as const)('given the server policy excludes the op, %s should answer local_server_denied — not execution_failed (Codex P2: every runner, not only bash)', async (_name, run) => {
    const denied = async () => {
      throw new LocalEnvServerDeniedError('env-1', 'server_denied');
    };
    const { deps } = makeDeps({ reconnect: async () => makeSandbox({ writeFiles: denied, readFileToBuffer: denied }) });
    const result = await run(deps);
    expect(result).toEqual({ success: false, reason: 'local_server_denied', error: DENIAL_MESSAGES.local_server_denied });
  });

  it('GA wave 2 · leaf 5: given the MACHINE answers ask_pending:<id> (frozen for the owner\'s click), bash should answer local_approval_required carrying the challengeId — never execution_failed', async () => {
    const { deps } = makeDeps({
      reconnect: async () =>
        makeSandbox({
          runCommand: async () => {
            throw new LocalEnvGrantDeniedError('env-1', 'ask_pending:ch_42');
          },
        }),
    });
    const result = await runBashInSandbox({ command: 'git status', ctx: makeCtx(), deps });
    expect(result).toMatchObject({ success: false, reason: 'local_approval_required', challengeId: 'ch_42' });
    expect((result as { error: string }).error).toContain('ch_42');
    expect((result as { error: string }).error).toContain('request_env_approval');
  });

  it.each([
    ['writeSandboxFile', (deps: SandboxRunDeps) => writeSandboxFile({ path: 'a.txt', content: 'hi', ctx: makeCtx(), deps })],
    ['readSandboxFile', (deps: SandboxRunDeps) => readSandboxFile({ path: 'a.txt', ctx: makeCtx(), deps })],
    ['readSandboxFileForCopy', (deps: SandboxRunDeps) => readSandboxFileForCopy({ path: 'a.txt', ctx: makeCtx(), deps })],
    ['editSandboxFile (read leg)', (deps: SandboxRunDeps) => editSandboxFile({ path: 'a.txt', oldString: 'x', newString: 'y', ctx: makeCtx(), deps })],
  ] as const)('GA wave 2 · leaf 5: %s answers local_approval_required with the challengeId when the machine froze the request', async (_name, run) => {
    const pending = async () => {
      throw new LocalEnvGrantDeniedError('env-1', 'ask_pending:ch_7');
    };
    const { deps } = makeDeps({ reconnect: async () => makeSandbox({ writeFiles: pending, readFileToBuffer: pending }) });
    expect(await run(deps)).toMatchObject({ success: false, reason: 'local_approval_required', challengeId: 'ch_7' });
  });

  it('GA wave 2 · leaf 5: a machine answer that is not a policy word stays execution_failed (with the word), and a bare or malformed ask_pending carries no id', async () => {
    const { deps } = makeDeps({ reconnect: async () => makeSandbox({ runCommand: async () => { throw new LocalEnvGrantDeniedError('env-1', 'declined'); } }) });
    expect(await runBashInSandbox({ command: 'x', ctx: makeCtx(), deps })).toEqual({
      success: false,
      reason: 'execution_failed',
      error: `${DENIAL_MESSAGES.execution_failed} The computer reported: declined`,
    });
    expect(pendingChallengeIdOf('ask_pending:')).toBeNull();
    expect(pendingChallengeIdOf('approval_mismatch')).toBeNull();
    expect(pendingChallengeIdOf('ask_pending:ch_1')).toBe('ch_1');
  });

  it('sends the owner to Desktop permissions when local Desktop consent refuses a command', async () => {
    const { deps } = makeDeps({ reconnect: async () => makeSandbox({
      runCommand: async () => { throw new LocalEnvGrantDeniedError('env-1', 'desktop_permission_denied'); },
    }) });
    const result = await runBashInSandbox({ command: 'pwd', ctx: makeCtx(), deps });
    expect(result).toMatchObject({ success: false, reason: 'local_machine_denied' });
    expect((result as { error: string }).error).toContain('Edit permissions');
    expect((result as { error: string }).error).not.toContain('env-policy.json');
  });

  it('given the MACHINE refuses because the user is not a principal in its policy file, bash should answer local_machine_denied naming the word and the fix — not execution_failed', async () => {
    const { deps } = makeDeps({ reconnect: async () => makeSandbox({ runCommand: async () => { throw new LocalEnvGrantDeniedError('env-1', 'principal_not_allowed'); } }) });
    const result = await runBashInSandbox({ command: 'pwd', ctx: makeCtx(), deps });
    expect(result).toMatchObject({ success: false, reason: 'local_machine_denied' });
    const { error } = result as { error: string };
    expect(error).toContain('principal_not_allowed');
    expect(error).toContain('"principals"');
    expect(error).toContain('pagespace env policy');
    expect(error).toContain('Retrying will not help');
  });

  it.each([
    ['readSandboxFile', (deps: SandboxRunDeps) => readSandboxFile({ path: 'a.txt', ctx: makeCtx(), deps })],
    ['writeSandboxFile', (deps: SandboxRunDeps) => writeSandboxFile({ path: 'a.txt', content: 'hi', ctx: makeCtx(), deps })],
  ] as const)('given the MACHINE refuses a path outside its roots, %s should answer local_machine_denied pointing at "roots"', async (_name, run) => {
    const denied = async () => {
      throw new LocalEnvGrantDeniedError('env-1', 'path_denied');
    };
    const { deps } = makeDeps({ reconnect: async () => makeSandbox({ writeFiles: denied, readFileToBuffer: denied }) });
    const result = await run(deps);
    expect(result).toMatchObject({ success: false, reason: 'local_machine_denied' });
    expect((result as { error: string }).error).toContain('"roots"');
  });

  it('machineDenialMessage answers only for words the policy file decides: a write error, a file-count cap, the server\'s allow-set or the approval flow are not', () => {
    expect(machineDenialMessage('no_policy')).toContain('pagespace env enroll');
    expect(machineDenialMessage('policy_deny')).toContain('"mode"');
    expect(machineDenialMessage('machine_denied')).toContain('"ops"');
    expect(machineDenialMessage('too_many_files:9>8')).toBeNull();
    expect(machineDenialMessage('fs_write_failed')).toBeNull();
    expect(machineDenialMessage('server_denied')).toBeNull();
    expect(machineDenialMessage('approval_expired')).toBeNull();
    expect(machineDenialMessage('malformed')).toBeNull();
    expect(machineDenialMessage('op_not_advertised')).toBeNull();
    expect(machineDenialMessage('toString')).toBeNull();
  });

  it('given the MACHINE answers server_denied (its own re-check of the server allow-set), bash should answer local_server_denied — the settings page fixes it, not the policy file', async () => {
    const { deps } = makeDeps({ reconnect: async () => makeSandbox({ runCommand: async () => { throw new LocalEnvGrantDeniedError('env-1', 'server_denied'); } }) });
    expect(await runBashInSandbox({ command: 'x', ctx: makeCtx(), deps })).toEqual({ success: false, reason: 'local_server_denied', error: DENIAL_MESSAGES.local_server_denied });
  });

  it('given the MACHINE answers approval_expired, bash should stay execution_failed with the word — not blame the policy file', async () => {
    const { deps } = makeDeps({ reconnect: async () => makeSandbox({ runCommand: async () => { throw new LocalEnvGrantDeniedError('env-1', 'approval_expired'); } }) });
    expect(await runBashInSandbox({ command: 'x', ctx: makeCtx(), deps })).toEqual({
      success: false,
      reason: 'execution_failed',
      error: `${DENIAL_MESSAGES.execution_failed} The computer reported: approval_expired`,
    });
  });

  it('given the server policy allows reading but not WRITING, editSandboxFile should read fine and answer local_server_denied on the write leg', async () => {
    const { deps } = makeDeps({
      reconnect: async () =>
        makeSandbox({
          readFileToBuffer: async () => Buffer.from('hello x'),
          writeFiles: async () => {
            throw new LocalEnvServerDeniedError('env-1', 'server_denied');
          },
        }),
    });
    const result = await editSandboxFile({ path: 'a.txt', oldString: 'x', newString: 'y', ctx: makeCtx(), deps });
    expect(result).toEqual({ success: false, reason: 'local_server_denied', error: DENIAL_MESSAGES.local_server_denied });
  });

  it('given exec throws an ORDINARY error, the agent should still receive execution_uncertain (the typed mapping is narrow)', async () => {
    const { deps } = makeDeps({
      reconnect: async () =>
        makeSandbox({
          runCommand: async () => {
            throw new Error('socket closed');
          },
        }),
    });
    const result = await runBashInSandbox({ command: 'echo hi', ctx: makeCtx(), deps });
    expect(result).toMatchObject({ success: false, reason: 'execution_uncertain' });
  });

  it('local_server_denied copy should name the settings page and say retrying will not help; never the same sentence as its siblings', () => {
    const serverDenied = DENIAL_MESSAGES.local_server_denied;
    expect(serverDenied).toContain('settings');
    expect(serverDenied).toContain('Retrying will not help');
    expect(serverDenied).not.toBe(DENIAL_MESSAGES.local_not_connected);
    expect(serverDenied).not.toBe(DENIAL_MESSAGES.local_bind_denied);
    expect(serverDenied).not.toBe(DENIAL_MESSAGES.provision_failed);
  });

  it.each(['flag_disabled', 'code_exec_denied', 'not_local', 'revoked', 'substrate_unsupported', undefined])(
    'should leave %s to the caller\'s generic provisioning fault — the requester can do nothing about it',
    (refusal) => {
      expect(localRefusalToToolDenial(refusal)).toBeNull();
    },
  );

  it('should give each one COPY that names who can fix it, and never the same sentence twice', () => {
    const notConnected = DENIAL_MESSAGES.local_not_connected;
    const denied = DENIAL_MESSAGES.local_bind_denied;

    expect(notConnected).toContain('pagespace env connect');
    expect(denied).toContain('owner');
    expect(denied).toContain('Retrying will not help');
    expect(notConnected).not.toBe(denied);
    expect(notConnected).not.toBe(DENIAL_MESSAGES.provision_failed);
    expect(denied).not.toBe(DENIAL_MESSAGES.provision_failed);
  });

  it.each(['local_not_connected', 'local_bind_denied', 'checkpoint_unsupported'] as const)(
    'given acquire answers %s, the agent should receive that reason with its own message',
    async (reason) => {
      const { deps } = makeDeps({ acquireSandbox: async () => ({ ok: false, reason }) });
      const result = await runBashInSandbox({ command: 'echo hi', ctx: makeCtx(), deps });

      expect(result).toEqual({ success: false, reason, error: DENIAL_MESSAGES[reason] });
    },
  );
});

describe('runBashInSandbox — a run that is cut off', () => {
  /** A run that takes `seconds` and then fails with `error`. */
  function failingAfter(seconds: number, error: Error, over: Parameters<typeof makeBilling>[0] = {}) {
    let now = NOW.getTime();
    const billed = makeBilling(over);
    const sandbox = makeSandbox({
      runCommand: async () => {
        now += seconds * 1000;
        throw error;
      },
    });
    const { deps } = makeDeps({
      billing: billed.billing,
      resolveBillingSession: makeBillingSession({ ownerId: 'owner-42', driveId: 'd1', workspaceId: 'ws-1' }),
      reconnect: async () => sandbox,
      now: () => new Date(now),
    });
    return { ...billed, run: () => runBashInSandbox({ command: 'sleep 999', ctx: makeCtx(), deps }) };
  }

  it.each([
    ['its time limit', new SandboxCommandTimeoutError(120_000, true), 'execution_timeout'],
    ['its output limit', new SandboxOutputLimitError(1024), 'output_limit'],
  ])('at %s, is charged once from its start until the cut, on the hold it already has', async (_limit, error, reason) => {
    const { run, trackUsageCalls, releaseHoldCalls } = failingAfter(120, error);
    expect(await run()).toMatchObject({ success: false, reason });
    expect(trackUsageCalls).toEqual([
      { charge: { kind: 'user', userId: 'owner-42' }, holdId: 'hold-1', activeSeconds: 120, pageId: undefined, driveId: 'd1', workspaceId: 'ws-1' },
    ]);
    expect(releaseHoldCalls).toEqual([]);
  });

  it.each([
    ['whose time ran out before it started', new SandboxCommandTimeoutError(120_000, false), 'execution_timeout'],
    ['whose connection was lost', new Error('socket closed'), 'execution_uncertain'],
  ])('%s, is not charged and its hold is released', async (_what, error, reason) => {
    const { run, trackUsageCalls, releaseHoldCalls } = failingAfter(120, error);
    expect(await run()).toMatchObject({ success: false, reason });
    expect(trackUsageCalls).toEqual([]);
    expect(releaseHoldCalls).toEqual(['hold-1']);
  });

  it('refused because too many runs are open, says that and not that credits are missing', async () => {
    const { run } = failingAfter(0, new Error('never runs'), { gate: async () => ({ allowed: false, reason: 'too_many_in_flight' }) });
    expect(await run()).toMatchObject({ success: false, reason: 'concurrency_limit', error: TOO_MANY_RUNS_MESSAGE });
  });
});
