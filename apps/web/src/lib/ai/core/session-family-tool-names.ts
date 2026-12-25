/**
 * The SESSION + SHELL families — the agent-session orchestration surface
 * (spawn/send/read/kill workers; spawn/send/read/kill PTY shells in the
 * caller's own session's sandbox). `buildPageSpaceTools` registers the
 * chat-only session subfamily unconditionally (sessions are free on every
 * plan and every deployment) and the shell subfamily alongside bash/git
 * behind the CODE_EXECUTION kill-switch; the tools resolve the caller's
 * SESSION from its conversation at call time, so there is no binding to
 * gate registration on.
 *
 * Exported for the read-only DRIFT GUARD in tool-filtering's tests: every mutating
 * member must appear in `WRITE_TOOLS` (or a read-only agent could spawn a shell
 * and write through it, defeating the read-only promise), and every read verb
 * must NOT (or a read-only agent could not even observe its own sessions). A
 * tenth tool added to the family without a matching WRITE_TOOLS decision fails
 * that test rather than silently picking the wrong default.
 */
export const SESSION_FAMILY_TOOL_NAMES: readonly string[] = [
  'list_sessions',
  'spawn_session',
  'send_session',
  'read_session',
  'kill_session',
  'spawn_shell',
  'send_shell',
  'read_shell',
  'kill_shell',
  'rename_workspace',
];
