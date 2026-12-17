import { describe, it, expect } from 'vitest';
import { filterPermittedSkills } from '../skill-permissions-seam';

const skill = (trigger: string) => ({ trigger, description: `${trigger} description`, examples: [] });
const candidates = [skill('spreadsheets'), skill('canvas-websites'), skill('plan')];

describe('filterPermittedSkills', () => {
  it('keeps only skills the permission function returned', () => {
    const permitted = [{ name: 'spreadsheets', pinned: false }, { name: 'plan', pinned: false }];
    expect(filterPermittedSkills(candidates, permitted).map((s) => s.trigger)).toEqual(['spreadsheets', 'plan']);
  });

  it('drops pinned skills: they are already in the stable prompt', () => {
    const permitted = [{ name: 'spreadsheets', pinned: true }, { name: 'plan', pinned: false }];
    expect(filterPermittedSkills(candidates, permitted).map((s) => s.trigger)).toEqual(['plan']);
  });

  it('routes nothing when the agent is permitted no skills', () => {
    expect(filterPermittedSkills(candidates, [])).toEqual([]);
  });

  it('keeps every candidate while no permitted list is supplied', () => {
    expect(filterPermittedSkills(candidates, undefined)).toEqual(candidates);
  });
});
