'use client';

import { useState, type ReactNode } from 'react';
import { useSWRConfig } from 'swr';
import { AGENT_ORB_COLORS, isAgentOrbColor, type AgentOrbColor } from '@pagespace/lib/agents/orb-color';
import { markColorName } from '@pagespace/lib/avatars/avatar-core';
import { useApiClient } from '@/imago/api/swr-provider';
import { ApiError } from '@/imago/api/errors';
import { automaticButtonClass, orbSwatchClass } from './agent-appearance-class';
import { AgentOrb } from '../../metal/agent-orb/agent-orb';
import { ImagoOrb } from '../../metal/imago-orb/imago-orb';
import { ORB_COLORS_KEY, type ChosenColors, useAgentOrbColor, useChosenColors } from '../../metal/agent-orb/use-agent-orb-color';
import { appearanceGroupClass, appearanceRowClass, swatchesClass } from '../drive-appearance/drive-appearance-class';
import { settingsNoticeClass } from '../settings-screen/settings-screen-class';
import { SettingsGroup, SettingsSection } from '../settings-screen/settings-screen';

const OFFLINE = 'The color could not be saved. Try again.';
const UNREADABLE = "This agent's color could not be loaded. Reload the page to change it.";

/**
 * The colour of an agent's orb, for whoever may edit the agent. A pick is saved at once, apart from
 * the settings form below it, and shows on every orb of this agent while it saves.
 */
export function AgentAppearanceSection({ agentId }: { readonly agentId: string }): ReactNode {
  const client = useApiClient();
  const { mutate } = useSWRConfig();
  const { chosen, failed } = useChosenColors();
  const isImago = useAgentOrbColor(agentId) === 'silver';
  const [pending, setPending] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);
  const stored = chosen?.[agentId];
  const color = isAgentOrbColor(stored) ? stored : null;
  const automatic = chosen !== undefined && color === null;
  const notice = refusal ?? (failed ? UNREADABLE : null);

  const pick = async (next: AgentOrbColor | null): Promise<void> => {
    if (next === color) return;
    const withPick = (current: ChosenColors | undefined): ChosenColors => ({ ...current, [agentId]: next });
    setPending(true);
    setRefusal(null);
    try {
      await mutate(
        ORB_COLORS_KEY,
        async (current: ChosenColors | undefined) => {
          await client.apiFetch<unknown>(`/api/pages/${encodeURIComponent(agentId)}/agent-config`, { method: 'PATCH', json: { orbColor: next } });
          return withPick(current);
        },
        { optimisticData: withPick, rollbackOnError: true, revalidate: false },
      );
    } catch (error) {
      setRefusal(error instanceof ApiError ? error.message : OFFLINE);
    } finally {
      setPending(false);
    }
  };

  // Imago is always silver.
  if (isImago) return null;

  return (
    <SettingsSection title="Appearance" description="The color of this agent's orb, for everyone who can see it.">
      <SettingsGroup>
        <div className={appearanceGroupClass}>
          <div className={appearanceRowClass}>
            <AgentOrb agentId={agentId} size="hero" live />
            <div className="flex min-w-0 flex-1 flex-col items-start gap-3">
              <ul aria-label="Orb color" className={swatchesClass}>
                {AGENT_ORB_COLORS.map((option) => (
                  <li key={option}>
                    <button
                      type="button"
                      aria-label={markColorName(option)}
                      aria-pressed={color === option}
                      title={markColorName(option)}
                      disabled={pending || chosen === undefined}
                      className={orbSwatchClass(color === option)}
                      onClick={() => void pick(option)}
                    >
                      <ImagoOrb size="row" color={option} />
                    </button>
                  </li>
                ))}
              </ul>
              <button
                type="button"
                aria-pressed={automatic}
                disabled={pending || chosen === undefined || automatic}
                className={automaticButtonClass}
                onClick={() => void pick(null)}
              >
                {automatic ? 'Using its automatic color' : 'Use automatic color'}
              </button>
            </div>
          </div>
          {notice === null ? null : <p role="alert" className={settingsNoticeClass}>{notice}</p>}
        </div>
      </SettingsGroup>
    </SettingsSection>
  );
}
