'use client';

import React, { useId } from 'react';
import { BookOpen, Pin, PinOff } from 'lucide-react';
import { Badge } from '@/imago/retained/components/ui/badge';
import { Button } from '@/imago/retained/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/imago/retained/components/ui/card';
import { Checkbox } from '@/imago/retained/components/ui/checkbox';
import { ScrollArea } from '@/imago/retained/components/ui/scroll-area';
import { Switch } from '@/imago/retained/components/ui/switch';
import { MAX_PINNED_SKILLS } from '@pagespace/lib/commands/skill-access';
import type { CommandScope } from '@pagespace/lib/commands/command-core';

export interface SelectableSkillOption {
  name: string;
  description: string;
  scope: CommandScope;
  /** Built-ins only: the agent needs at least one of these tools. */
  requiredTools?: string[];
}

export interface AgentSkillsCardProps {
  availableSkills: readonly SelectableSkillOption[];
  /** null = every skill the agent's tools support. */
  enabledSkills: readonly string[] | null;
  pinnedSkills: readonly string[];
  /** The skills and pins last saved: one the viewer cannot see keeps its row, and its pin button, until the next save. */
  savedSkills: readonly string[];
  savedPins: readonly string[];
  /** The agent's tool selection; null = every tool, [] = none. */
  enabledTools: readonly string[] | null;
  onEnabledSkillsChange: (next: string[] | null) => void;
  onPinnedSkillsChange: (next: string[]) => void;
}

const SCOPE_LABEL: Record<CommandScope, string> = {
  builtin: 'Built-in',
  user: 'Personal',
  drive: 'Drive',
};

/** Whether the agent's tools support a skill. Pure. */
export function skillSupportedByTools(
  skill: Pick<SelectableSkillOption, 'requiredTools'>,
  enabledTools: readonly string[] | null
): boolean {
  if (!skill.requiredTools || enabledTools === null) return true;
  return skill.requiredTools.some((tool) => enabledTools.includes(tool));
}

/** Toggle a pin, keeping pin order and the cap. Pure. */
export function togglePin(pinned: readonly string[], name: string): string[] {
  if (pinned.includes(name)) return pinned.filter((pin) => pin !== name);
  if (pinned.length >= MAX_PINNED_SKILLS) return [...pinned];
  return [...pinned, name];
}

/** Select or deselect a skill; a deselected skill loses its pin. Pure. */
export function toggleSkill(
  selection: readonly string[],
  pinned: readonly string[],
  name: string,
  checked: boolean
): { enabledSkills: string[]; pinnedSkills: string[] } {
  if (checked) {
    return {
      enabledSkills: selection.includes(name) ? [...selection] : [...selection, name],
      pinnedSkills: [...pinned],
    };
  }
  return {
    enabledSkills: selection.filter((skill) => skill !== name),
    pinnedSkills: pinned.filter((pin) => pin !== name),
  };
}

/** Names, last saved or in the form, with no skill to show: deleted, renamed, or another editor's personal skill. Pure. */
export function unavailableSkills(
  availableSkills: readonly Pick<SelectableSkillOption, 'name'>[],
  enabledSkills: readonly string[] | null,
  pinnedSkills: readonly string[],
  savedSkills: readonly string[] = []
): string[] {
  const available = new Set(availableSkills.map((skill) => skill.name));
  return [...new Set([...savedSkills, ...pinnedSkills, ...(enabledSkills ?? [])])].filter((name) => !available.has(name));
}

export function AgentSkillsCard({
  availableSkills,
  enabledSkills,
  pinnedSkills,
  savedSkills,
  savedPins,
  enabledTools,
  onEnabledSkillsChange,
  onPinnedSkillsChange,
}: AgentSkillsCardProps) {
  const id = useId();
  const limited = enabledSkills !== null;
  const isAllowed = (name: string) => enabledSkills === null || enabledSkills.includes(name);
  const pinsFull = pinnedSkills.length >= MAX_PINNED_SKILLS;
  const unavailable = unavailableSkills(availableSkills, enabledSkills, pinnedSkills, [...savedPins, ...savedSkills]);

  const setLimited = (next: boolean) => {
    if (!next) {
      onEnabledSkillsChange(null);
      return;
    }
    // Start from what the agent can use today, so limiting changes nothing
    // until the owner unticks something.
    onEnabledSkillsChange([
      ...availableSkills.filter((skill) => skillSupportedByTools(skill, enabledTools)).map((skill) => skill.name),
      ...unavailableSkills(availableSkills, null, pinnedSkills),
    ]);
  };

  const setSkill = (name: string, checked: boolean) => {
    const next = toggleSkill(enabledSkills ?? [], pinnedSkills, name, checked);
    onEnabledSkillsChange(next.enabledSkills);
    if (next.pinnedSkills.length !== pinnedSkills.length) onPinnedSkillsChange(next.pinnedSkills);
  };

  const allowedCount = availableSkills.filter(
    (skill) => isAllowed(skill.name) && skillSupportedByTools(skill, enabledTools)
  ).length;

  return (
    <Card>
      <CardHeader>
        <div className="flex items-start justify-between gap-4">
          <div className="flex items-center gap-2">
            <BookOpen className="h-5 w-5" />
            <div>
              <CardTitle className="text-lg">Skills</CardTitle>
              <CardDescription>
                Playbooks this agent may load. It never receives a skill outside this list.
              </CardDescription>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <label htmlFor={`${id}-limit`} className="text-sm text-muted-foreground">
              Only selected skills
            </label>
            <Switch id={`${id}-limit`} checked={limited} onCheckedChange={setLimited} />
          </div>
        </div>
      </CardHeader>
      <CardContent>
        <p className="text-sm text-muted-foreground mb-4">
          {limited
            ? 'The agent may use only the ticked skills (and only those its tools support).'
            : 'The agent may use every skill its tools support, including your personal skills and this drive’s skills.'}{' '}
          Pinned skills load into every turn: at most {MAX_PINNED_SKILLS}, and only as much as fits a small share of
          the model&apos;s context.
        </p>
        {availableSkills.length === 0 && unavailable.length === 0 ? (
          <p className="rounded-md border border-dashed p-4 text-sm text-muted-foreground">No skills are available.</p>
        ) : (
          <ScrollArea className="h-64">
            <div className="space-y-2">
              {availableSkills.map((skill) => {
                const supported = skillSupportedByTools(skill, enabledTools);
                const allowed = isAllowed(skill.name);
                const pinned = pinnedSkills.includes(skill.name);
                const rowId = `${id}-${skill.scope}-${skill.name}`;
                return (
                  <div key={rowId} className="flex items-start gap-3 rounded-lg p-2 hover:bg-muted/50">
                    {limited && (
                      <Checkbox
                        id={rowId}
                        checked={allowed}
                        onCheckedChange={(checked) => setSkill(skill.name, checked === true)}
                        className="mt-1"
                        aria-label={`Allow ${skill.name}`}
                      />
                    )}
                    <div className="flex-1 min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <label htmlFor={limited ? rowId : undefined} className="text-sm font-medium">
                          {skill.name}
                        </label>
                        <Badge variant="outline" className="text-[10px]">
                          {SCOPE_LABEL[skill.scope]}
                        </Badge>
                        {!supported && (
                          <Badge variant="secondary" className="text-[10px]">
                            Needs {skill.requiredTools?.join(' or ')}
                          </Badge>
                        )}
                      </div>
                      <p className="text-xs text-muted-foreground line-clamp-2">{skill.description}</p>
                    </div>
                    <Button
                      type="button"
                      variant={pinned ? 'secondary' : 'ghost'}
                      size="sm"
                      disabled={!pinned && (pinsFull || !allowed || !supported)}
                      onClick={() => onPinnedSkillsChange(togglePin(pinnedSkills, skill.name))}
                      aria-pressed={pinned}
                      aria-label={pinned ? `Unpin ${skill.name}` : `Pin ${skill.name}`}
                      title={pinned ? 'Unpin' : pinsFull ? `At most ${MAX_PINNED_SKILLS} pinned skills` : 'Pin: load every turn'}
                    >
                      {pinned ? <PinOff className="h-4 w-4" /> : <Pin className="h-4 w-4" />}
                    </Button>
                  </div>
                );
              })}
              {unavailable.map((name) => (
                <div key={`${id}-unavailable-${name}`} className="flex items-start gap-3 rounded-lg p-2 hover:bg-muted/50">
                  {limited && (
                    <Checkbox
                      checked={isAllowed(name)}
                      onCheckedChange={(checked) => setSkill(name, checked === true)}
                      className="mt-1"
                      aria-label={`Allow ${name}`}
                    />
                  )}
                  <div className="flex-1 min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-sm font-medium">{name}</span>
                      <Badge variant="secondary" className="text-[10px]">
                        Not available to you
                      </Badge>
                    </div>
                    <p className="text-xs text-muted-foreground">
                      It may have been removed, or be someone else&apos;s personal skill.
                    </p>
                  </div>
                  {(pinnedSkills.includes(name) || savedPins.includes(name)) && (
                    <Button
                      type="button"
                      variant={pinnedSkills.includes(name) ? 'secondary' : 'ghost'}
                      size="sm"
                      disabled={!pinnedSkills.includes(name) && (pinsFull || !isAllowed(name))}
                      onClick={() => onPinnedSkillsChange(togglePin(pinnedSkills, name))}
                      aria-pressed={pinnedSkills.includes(name)}
                      aria-label={pinnedSkills.includes(name) ? `Unpin ${name}` : `Pin ${name}`}
                      title={pinnedSkills.includes(name) ? 'Unpin' : 'Pin: load every turn'}
                    >
                      {pinnedSkills.includes(name) ? <PinOff className="h-4 w-4" /> : <Pin className="h-4 w-4" />}
                    </Button>
                  )}
                </div>
              ))}
            </div>
          </ScrollArea>
        )}
        <p className="text-xs text-muted-foreground mt-2">
          {allowedCount} of {availableSkills.length} skills usable · {pinnedSkills.length} of {MAX_PINNED_SKILLS} pinned
        </p>
      </CardContent>
    </Card>
  );
}
