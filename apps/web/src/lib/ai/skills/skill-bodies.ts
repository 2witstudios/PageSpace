/**
 * Code-shipped skill bodies, keyed by builtin trigger (Universal Commands
 * registry, kind: 'skill'). Server-only: bodies are markdown instruction
 * packs sized for on-demand loading (guard-tested < 500 lines / < 20k chars
 * each), and live here rather than in @pagespace/lib so client bundles that
 * import command-core never carry them.
 *
 * Registry ↔ body parity is enforced by skill-bodies.test.ts: every
 * BUILTIN_SKILLS trigger has a body here and vice versa.
 */

import { CANVAS_WEBSITES_SKILL_BODY } from './bodies/canvas-websites';
import { SPREADSHEETS_SKILL_BODY } from './bodies/spreadsheets';
import { TASK_MANAGEMENT_SKILL_BODY } from './bodies/task-management';
import { BUILD_WHAT_YOU_LACK_SKILL_BODY } from './bodies/build-what-you-lack';
import { SKILL_AUTHORING_SKILL_BODY } from './bodies/skill-authoring';
import { WRITING_DOCUMENTS_SKILL_BODY } from './bodies/writing-documents';
import { SANDBOX_ENVIRONMENT_SKILL_BODY } from './bodies/sandbox-environment';
import { GITHUB_WORKFLOW_SKILL_BODY } from './bodies/github-workflow';
import { LOCAL_COMPUTER_SKILL_BODY } from './bodies/local-computer';
import { AGENT_HANDOFF_SKILL_BODY } from './bodies/agent-handoff';
import { AUTOMATION_SCHEDULING_SKILL_BODY } from './bodies/automation-scheduling';
import { PAGESPACE_WORLD_MODEL_SKILL_BODY } from './bodies/pagespace-world-model';
import { DEFERRED_TOOL_CALLING_SKILL_BODY } from './bodies/deferred-tool-calling';
import { CHECK_BEFORE_REFUSING_SKILL_BODY } from './bodies/check-before-refusing';
import { VERIFY_BEFORE_DONE_SKILL_BODY } from './bodies/verify-before-done';
import { SAFE_PAGE_EDITING_SKILL_BODY } from './bodies/safe-page-editing';
import { FIND_ANYTHING_SKILL_BODY } from './bodies/find-anything';
// User paths: Knowledge, Work/ops and Personal.
import { COURSE_OR_LEARNING_DRIVE_SKILL_BODY } from './bodies/course-or-learning-drive';
import { RESEARCH_DRIVE_SKILL_BODY } from './bodies/research-drive';
import { KNOWLEDGE_BASE_UPKEEP_SKILL_BODY } from './bodies/knowledge-base-upkeep';
import { DOCUMENTS_AND_FILE_ANALYSIS_SKILL_BODY } from './bodies/documents-and-file-analysis';
import { CRM_AND_LEADS_SKILL_BODY } from './bodies/crm-and-leads';
import { CONTENT_PIPELINE_SKILL_BODY } from './bodies/content-pipeline';
import { AUTOMATION_PIPELINES_SKILL_BODY } from './bodies/automation-pipelines';
import { MEETING_NOTES_SKILL_BODY } from './bodies/meeting-notes';
import { COMPUTER_OPS_SKILL_BODY } from './bodies/computer-ops';
import { PERSONAL_ADMIN_SKILL_BODY } from './bodies/personal-admin';
import { EMAIL_SKILL_BODY } from './bodies/email';

const SKILL_BODIES: Readonly<Record<string, string>> = {
  'canvas-websites': CANVAS_WEBSITES_SKILL_BODY,
  spreadsheets: SPREADSHEETS_SKILL_BODY,
  'task-management': TASK_MANAGEMENT_SKILL_BODY,
  'build-what-you-lack': BUILD_WHAT_YOU_LACK_SKILL_BODY,
  'skill-authoring': SKILL_AUTHORING_SKILL_BODY,
  'writing-documents': WRITING_DOCUMENTS_SKILL_BODY,
  'sandbox-environment': SANDBOX_ENVIRONMENT_SKILL_BODY,
  'github-workflow': GITHUB_WORKFLOW_SKILL_BODY,
  'local-computer': LOCAL_COMPUTER_SKILL_BODY,
  'agent-handoff': AGENT_HANDOFF_SKILL_BODY,
  'automation-scheduling': AUTOMATION_SCHEDULING_SKILL_BODY,
  'pagespace-world-model': PAGESPACE_WORLD_MODEL_SKILL_BODY,
  'deferred-tool-calling': DEFERRED_TOOL_CALLING_SKILL_BODY,
  'check-before-refusing': CHECK_BEFORE_REFUSING_SKILL_BODY,
  'verify-before-done': VERIFY_BEFORE_DONE_SKILL_BODY,
  'safe-page-editing': SAFE_PAGE_EDITING_SKILL_BODY,
  'find-anything': FIND_ANYTHING_SKILL_BODY,
  'course-or-learning-drive': COURSE_OR_LEARNING_DRIVE_SKILL_BODY,
  'research-drive': RESEARCH_DRIVE_SKILL_BODY,
  'knowledge-base-upkeep': KNOWLEDGE_BASE_UPKEEP_SKILL_BODY,
  'documents-and-file-analysis': DOCUMENTS_AND_FILE_ANALYSIS_SKILL_BODY,
  'crm-and-leads': CRM_AND_LEADS_SKILL_BODY,
  'content-pipeline': CONTENT_PIPELINE_SKILL_BODY,
  'automation-pipelines': AUTOMATION_PIPELINES_SKILL_BODY,
  'meeting-notes': MEETING_NOTES_SKILL_BODY,
  'computer-ops': COMPUTER_OPS_SKILL_BODY,
  'personal-admin': PERSONAL_ADMIN_SKILL_BODY,
  email: EMAIL_SKILL_BODY,
};

/** The instruction body for a builtin skill trigger, or null when unknown. */
export function getSkillBody(trigger: string): string | null {
  return SKILL_BODIES[trigger] ?? null;
}
