export const CORE_TOOL_NAMES = new Set([
  'list_drives',
  'list_pages',
  'read_page',
  'show_page',
  'open_page_in_tab',
  'get_page_details',
  'create_page',
  'replace_lines',
  'insert_content',
  // Core because its value is being reached for INSTEAD of a tool the model
  // already knows: in search exposure a hidden copy_content just means the
  // model falls back to re-transcribing the content by hand.
  'copy_content',
  'regex_search',
  'multi_drive_search',
  // The capability loader: always upfront so the skill catalog's "call
  // load_skill" instruction is actionable in every exposure mode.
  'load_skill',
]);

/**
 * Tools always sent with their full schema, never deferred behind execute_tool in search mode.
 *
 * - `web_search`: needed often enough to be worth its schema. For a page agent the saved allowlist
 *   decides it like any other tool; for Imago, the Web search switch in Settings.
 * - `generate_image`: a composer toggle adds it AFTER the saved allowlist is applied
 *   (`selectPageAgentTools`), so execute_tool, which re-checks that allowlist, would reject it
 *   precisely when it was toggled on.
 *
 * Not `web_fetch`: it is deferred like any other non-core tool.
 */
export const ALWAYS_UPFRONT_TOOLS: ReadonlySet<string> = new Set(['web_search', 'generate_image']);
