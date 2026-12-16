import { describe, it, expect } from 'vitest';
import { FULL_SKILL_ACCESS } from '@pagespace/lib/commands/skill-access';
import { gateCommandPlansForAgent } from '../agent-skill-gate';
import type { CommandExecutionPlan } from '../command-processor';

const inject = (trigger: string, scope: 'builtin' | 'user' | 'drive'): CommandExecutionPlan => ({
  kind: 'inject',
  injection: {
    commandId: scope === 'builtin' ? `builtin:${trigger}` : `cmd-${trigger}`,
    trigger,
    label: trigger,
    scope,
    description: 'desc',
    entryPage: null,
    children: [],
  },
});

describe('gateCommandPlansForAgent', () => {
  it('given full access, should pass every plan through', () => {
    const plans = [inject('spreadsheets', 'builtin'), inject('release-checklist', 'user')];

    expect(gateCommandPlansForAgent(plans, FULL_SKILL_ACCESS)).toEqual(plans);
  });

  it('given a chip for a skill the owner did not select, should skip it as not allowed', () => {
    const settings = { enabledSkills: ['spreadsheets'], pinnedSkills: [] };

    expect(gateCommandPlansForAgent([inject('release-checklist', 'drive'), inject('canvas-websites', 'builtin')], settings)).toEqual([
      { kind: 'skip', commandId: 'cmd-release-checklist', label: 'release-checklist', reason: 'not_allowed' },
      { kind: 'skip', commandId: 'builtin:canvas-websites', label: 'canvas-websites', reason: 'not_allowed' },
    ]);
  });

  it('given a selected skill chip, should keep it', () => {
    const plans = [inject('spreadsheets', 'builtin')];

    expect(gateCommandPlansForAgent(plans, { enabledSkills: ['spreadsheets'], pinnedSkills: [] })).toEqual(plans);
  });

  it('given /help, which is not a skill, should keep it even with no skills selected', () => {
    const plans = [inject('help', 'builtin')];

    expect(gateCommandPlansForAgent(plans, { enabledSkills: [], pinnedSkills: [] })).toEqual(plans);
  });
});
