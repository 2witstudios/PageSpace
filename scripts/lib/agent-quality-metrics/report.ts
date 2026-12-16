/**
 * Markdown rendering of a metrics report. Pure: no I/O.
 */
import { compareReports, type GroupMetrics, type GroupRates, type MetricDelta, type Report } from './aggregate';

interface MetricSpec {
  key: keyof GroupRates;
  label: string;
  /** Rates render as percentages; per-conversation counts as decimals. */
  kind: 'percent' | 'perConversation';
  higherIsBetter?: boolean;
  definition: string;
}

export const METRICS: readonly MetricSpec[] = [
  { key: 'toolErrorRate', label: 'Tool error rate', kind: 'percent', definition: 'Tool calls that errored (output-error, or an output with `error` / `success: false`) ÷ all tool calls.' },
  { key: 'executeWithoutSelectRate', label: 'execute_tool without select', kind: 'percent', definition: 'execute_tool calls whose inner tool had not been loaded by an earlier successful tool_search in the conversation ÷ all execute_tool calls.' },
  { key: 'emptyArgRate', label: 'Empty-arg calls', kind: 'percent', definition: 'Rejected calls whose effective arguments were empty (`{}`, or execute_tool with no `tool_name`/`parameters`) ÷ all tool calls. Zero-arg tools that succeed are not counted.' },
  { key: 'identicalRetryConversationRate', label: 'Identical-retry streaks', kind: 'percent', definition: `Conversations with ≥3 consecutive identical calls (same tool, same arguments) ÷ conversations.` },
  { key: 'capabilityDenialsPerConversation', label: 'Capability denial, tool present', kind: 'perConversation', definition: 'Assistant sentences denying a capability ("I can\'t…", "I don\'t have access to…") for which the conversation used, or the agent has enabled, a matching tool, per conversation.' },
  { key: 'claimWithoutWritePerConversation', label: 'Claim without a write', kind: 'perConversation', definition: 'Turns where the assistant claims a change ("I\'ve created…", "Done") with no successful write-capable call in that turn, per conversation.' },
  { key: 'writeBeforeReadRate', label: 'Write before read', kind: 'percent', definition: 'Line/cell/file edits (replace_lines, insert_lines, delete_lines, edit_sheet_cells, editFile) on a target not read (or created) earlier in the conversation ÷ all such edits.' },
  { key: 'duplicateCreatePagePerConversation', label: 'Duplicate create_page', kind: 'perConversation', definition: 'Successful create_page calls repeating a title under the same parent, per conversation.' },
  { key: 'userCorrectionRate', label: 'User-correction rate', kind: 'percent', definition: 'Conversations where a follow-up user message corrects the agent ("no,", "that\'s not", "try again", "wtf", "you have…") ÷ conversations.' },
  { key: 'loadSkillRate', label: 'load_skill rate', kind: 'percent', higherIsBetter: true, definition: 'Conversations with at least one load_skill call ÷ conversations.' },
  { key: 'capabilityGapBuiltShare', label: 'Gap → built (vs gave up)', kind: 'percent', higherIsBetter: true, definition: 'Of conversations where the assistant named a missing tool/integration, the share that then reached for a way to build or bridge it (create_command, create_workflow, http_request, bash, sandbox files, spawn_session, …) rather than stopping.' },
];

function format(value: number | null, kind: MetricSpec['kind']): string {
  if (value === null) return '—';
  return kind === 'percent' ? `${(value * 100).toFixed(1)}%` : value.toFixed(2);
}

/**
 * A value made safe for one markdown table cell. Backslashes first, so the
 * escape added for a pipe cannot itself be undone by a backslash in the input;
 * line breaks would end the row, so they become spaces.
 */
function escapeCell(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/[\r\n]+/g, ' ');
}

function groupTable(groups: GroupMetrics[]): string {
  const header = `| Group | Convs | Tool calls | ${METRICS.map((m) => m.label).join(' | ')} |`;
  const divider = `|${' --- |'.repeat(METRICS.length + 3)}`;
  const rows = groups.map(
    (g) => `| ${escapeCell(g.key)} | ${g.conversations} | ${g.totals.toolCalls} | ${METRICS.map((m) => format(g.rates[m.key], m.kind)).join(' | ')} |`,
  );
  return [header, divider, ...rows].join('\n');
}

function overallTable(overall: GroupMetrics): string {
  const t = overall.totals;
  const counts: Record<keyof GroupRates, string> = {
    toolErrorRate: `${t.toolErrors} / ${t.toolCalls}`,
    executeWithoutSelectRate: `${t.executeWithoutSelect} / ${t.executeToolCalls}`,
    emptyArgRate: `${t.emptyArgCalls} / ${t.toolCalls}`,
    identicalRetryConversationRate: `${t.conversationsWithStreak} / ${overall.conversations} (${t.identicalRetryStreaks} streaks)`,
    capabilityDenialsPerConversation: `${t.capabilityDenialsWithToolPresent}`,
    claimWithoutWritePerConversation: `${t.claimsWithoutWrite}`,
    writeBeforeReadRate: `${t.writesBeforeRead} / ${t.lineEdits}`,
    duplicateCreatePagePerConversation: `${t.duplicateCreatePage}`,
    userCorrectionRate: `${t.conversationsWithCorrection} / ${overall.conversations}`,
    loadSkillRate: `${t.conversationsWithLoadSkill} / ${overall.conversations} (${t.loadSkillCalls} calls)`,
    capabilityGapBuiltShare: `${t.capabilityGapBuilt} built / ${t.capabilityGapGaveUp} gave up`,
  };
  const rows = METRICS.map((m) => `| ${m.label} | ${format(overall.rates[m.key], m.kind)} | ${counts[m.key]} |`);
  return ['| Metric | Value | Count |', '| --- | --- | --- |', ...rows].join('\n');
}

function deltaTable(deltas: MetricDelta[]): string {
  const rows = deltas.map((d) => {
    const spec = METRICS.find((m) => m.key === d.metric);
    if (!spec) return '';
    const better = d.delta === null || d.delta === 0 ? '' : (d.delta < 0) !== Boolean(spec.higherIsBetter) ? ' ✅' : ' ⚠️';
    const delta = d.delta === null ? '—' : `${d.delta > 0 ? '+' : ''}${spec.kind === 'percent' ? `${(d.delta * 100).toFixed(1)} pts` : d.delta.toFixed(2)}`;
    return `| ${spec.label} | ${format(d.baseline, spec.kind)} | ${format(d.current, spec.kind)} | ${delta}${better} |`;
  });
  return ['| Metric | Baseline | Current | Change |', '| --- | --- | --- | --- |', ...rows.filter(Boolean)].join('\n');
}

/** Conversation ids worth reading for each failure, so a number leads to evidence. */
function evidence(report: Report, limit = 5): string {
  const picks: Array<[string, (r: Report['conversations'][number]) => number]> = [
    ['Most tool errors', (r) => r.toolErrors],
    ['execute_tool without select', (r) => r.executeWithoutSelect],
    ['Identical-retry streaks', (r) => r.maxIdenticalRun >= 3 ? r.maxIdenticalRun : 0],
    ['Capability denial with tool present', (r) => r.capabilityDenialsWithToolPresent],
    ['Claim without a write', (r) => r.claimsWithoutWrite],
    ['Write before read', (r) => r.writesBeforeRead],
    ['Gave up on a capability gap', (r) => (r.capabilityGap === 'gaveUp' ? 1 : 0)],
  ];
  return picks
    .map(([label, score]) => {
      const top = report.conversations.filter((r) => score(r) > 0).sort((a, b) => score(b) - score(a)).slice(0, limit);
      if (top.length === 0) return `- **${label}:** none`;
      return `- **${label}:** ${top.map((r) => `\`${r.id}\` (${escapeCell(r.agentKey)}, ${score(r)})`).join(', ')}`;
    })
    .join('\n');
}

export function renderMarkdown(report: Report, options: { baseline?: Report; maxAgents?: number } = {}): string {
  const maxAgents = options.maxAgents ?? 25;
  const sections = [
    '# Agent quality metrics',
    '',
    `Generated ${report.generatedAt} from ${report.overall.conversations} conversations (${report.overall.totals.toolCalls} tool calls).`,
    Object.keys(report.options).length > 0 ? `Options: \`${JSON.stringify(report.options)}\`` : '',
    '',
  ];
  if (options.baseline) {
    sections.push(
      '## Change vs baseline',
      '',
      `Baseline: ${options.baseline.generatedAt}, ${options.baseline.overall.conversations} conversations. ✅ = moved the right way.`,
      '',
      deltaTable(compareReports(options.baseline, report)),
      '',
    );
  }
  sections.push(
    '## Overall',
    '',
    overallTable(report.overall),
    '',
    '## By model',
    '',
    groupTable(report.byModel),
    '',
    '## By source',
    '',
    groupTable(report.bySource),
    '',
    `## By agent${report.byAgent.length > maxAgents ? ` (top ${maxAgents} by conversations)` : ''}`,
    '',
    groupTable(report.byAgent.slice(0, maxAgents)),
    '',
    '## Evidence (conversation ids to read)',
    '',
    evidence(report),
    '',
    '## Definitions',
    '',
    ...METRICS.map((m) => `- **${m.label}:** ${m.definition}`),
    '',
    'All detectors are heuristics over the transcript text and tool parts; compare runs of the same script version rather than reading one number in isolation.',
    '',
  );
  return sections.join('\n');
}

