'use client';

import Link from '@/imago/routing/link';
import type { ReactNode } from 'react';
import { renderIcon } from '../../components/icon/icon.render';
import { AgentOrb } from '../../metal/agent-orb/agent-orb';
import { ImagoOrb } from '../../metal/imago-orb/imago-orb';
import type { StreamingPhase } from '../chat-plugin';
import { headControlClass } from '../../frame/controls/controls-class';
import { useDisclosure } from '../../frame/disclosure/use-disclosure';
import type { AgentMenu } from '../chat-agents/chat-agents';
import {
  pickerFooterClass,
  pickerGroupLabelClass,
  pickerHeadClass,
  pickerPopoverClass,
  pickerRowClass,
  pickerTriggerClass,
} from './agent-picker-class';

export type AgentPickerProps = {
  /** The agent the conversation is with. */
  readonly agentName: string;
  /** Imago (the global agent) is the one talking. */
  readonly imago: boolean;
  /** Where the chosen agent's turn is, for its orb in the head; Imago's follows its own chat. */
  readonly phase?: StreamingPhase | null;
  readonly agents: AgentMenu;
  readonly selectAgent: (value: string) => void;
  /** Imago's model picker; shown only while Imago is picked. */
  readonly model: ReactNode;
  /** The drive's agents screen and the new-page flow, for the footer; null without a drive. */
  readonly allAgentsHref: string | null;
  readonly onNewAgent: (() => void) | null;
};

/** Every agent is its liquid-metal orb, alive in the head: Imago's silver, any other in its colour. */
const agentMark = (imago: boolean, agentId: string, size: 'head' | 'row', phase: StreamingPhase | null = null): ReactNode => {
  const orb = { size: size === 'head' ? 'tile' : 'row', live: size === 'head' } as const;
  return imago ? <ImagoOrb {...orb} /> : <AgentOrb {...orb} agentId={agentId} phase={phase} />;
};

/**
 * Who Imago's column talks to (C-Chat-AgentPicker): "Choose agent: <name>" opens a non-modal
 * "Choose agent" popover headed "Talk to": Imago first ("Global · your chosen model"), then the
 * drive's agents with their model and folder. With Imago picked, its Model section sits under
 * the list; an agent page fixes its own model. The footer reaches all agents and a new one.
 */
export function AgentPicker(props: AgentPickerProps): ReactNode {
  const { agentName, imago, agents, selectAgent, model, allAgentsHref, onNewAgent, phase = null } = props;
  const { open, setOpen, ref } = useDisclosure();
  const pick = (value: string) => {
    selectAgent(value);
    setOpen(false);
  };
  return (
    <details ref={ref} className="relative" open={open} onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary className={pickerTriggerClass} aria-label={`Choose agent: ${agentName}`}>
        {agentMark(imago, agents.value, 'head', phase)}
        <span className="truncate">{agentName}</span>
        {renderIcon({ name: 'chevronDown', size: 11 })}
      </summary>
      <div role="dialog" aria-label="Choose agent" className={pickerPopoverClass}>
        <div className={pickerHeadClass}>
          <span>Talk to</span>
          <button type="button" className={headControlClass} aria-label="Close agent picker" onClick={() => setOpen(false)}>
            {renderIcon({ name: 'close', size: 12 })}
          </button>
        </div>
        <div role="radiogroup" aria-label="Agent" className="flex flex-col">
          {agents.groups.map((group) => (
            <div key={group.label} className="flex flex-col">
              {group.options.some((option) => option.imago === true) ? null : <div className={pickerGroupLabelClass}>{group.label}</div>}
              {group.options.map((option) => {
                const checked = option.value === agents.value;
                return (
                  <button
                    key={option.value}
                    type="button"
                    role="radio"
                    aria-checked={checked}
                    disabled={option.disabled}
                    className={pickerRowClass(checked, option.disabled)}
                    onClick={() => pick(option.value)}
                  >
                    {agentMark(option.imago === true, option.value, 'row')}
                    <span className="flex min-w-0 flex-1 flex-col">
                      <span className="truncate text-sm font-medium text-ink">{option.title}</span>
                      {option.meta === undefined ? null : <span className="truncate text-xs text-ink-muted">{option.meta}</span>}
                    </span>
                    {checked ? <span className="text-xs font-medium text-accent-deep">Active</span> : null}
                  </button>
                );
              })}
            </div>
          ))}
        </div>
        {imago && model !== null ? (
          <div className="flex flex-col gap-1 border-t border-hairline px-3 py-2">
            <div className="text-2xs font-medium tracking-wide text-ink-muted uppercase">Model</div>
            {model}
          </div>
        ) : null}
        <div className={pickerFooterClass}>
          <span className="flex-1">Agents are pages in your drive.</span>
          {allAgentsHref === null ? null : (
            <Link href={allAgentsHref} prefetch={true} onClick={() => setOpen(false)}>
              All agents
            </Link>
          )}
          {onNewAgent === null ? null : (
            <button type="button" className="cursor-pointer border-0 bg-transparent p-0 text-xs text-accent" onClick={() => { setOpen(false); onNewAgent(); }}>
              New agent
            </button>
          )}
        </div>
      </div>
    </details>
  );
}
