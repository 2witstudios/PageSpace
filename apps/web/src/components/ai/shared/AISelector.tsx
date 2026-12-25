'use client';

import React from 'react';
import { AgentOrb } from '@/imago/ui/metal/agent-orb/agent-orb';
import { ImagoOrb } from '@/imago/ui/metal/imago-orb/imago-orb';
import { useImagoPageId } from '@/imago/ui/chat/use-chat-data/use-chat-data';
import { ChevronDown, Loader2 } from 'lucide-react';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Button } from '@/components/ui/button';
import { usePageAgents, type AgentSummary } from '@/hooks/page-agents';
import { type AgentInfo } from '@/stores/page-agents';
import { cn } from '@/lib/utils';

/** A minimal, already-scoped agent — for a caller that has its own list rather than a drive to fetch. */
export interface AISelectorAgentOption {
  id: string;
  title: string;
  /**
   * Set only for a cross-drive list (a global-assistant session's switcher
   * spans every accessible drive) — page titles aren't unique, so two drives
   * can hold identically-titled agents that would otherwise be
   * indistinguishable in the dropdown.
   */
  driveName?: string;
}

interface AISelectorProps {
  selectedAgent: AgentInfo | null;
  onSelectAgent: (agent: AgentInfo | null) => void;
  driveId?: string;
  disabled?: boolean;
  className?: string;
  /**
   * A pre-resolved, already-scoped agent list — when provided, replaces the
   * internal cross-drive fetch entirely. `driveId` alone cannot express "no
   * drive" (an absent `driveId` means "every drive" to `usePageAgents`), so a
   * caller scoped to a single session — which may own no drive at all, in
   * the global-assistant case — supplies its own list instead.
   */
  agents?: readonly AISelectorAgentOption[];
  /** Loading state for `agents`, when provided. */
  agentsLoading?: boolean;
  /** Whether Imago (no agent page) is offerable. Defaults to true (existing behavior). */
  canPickAssistant?: boolean;
}

/**
 * Agent selector dropdown for switching between Imago and custom AI agents.
 *
 * - Shows "Imago" as the first option, unless the list offers its own page
 * - Groups agents by drive when showing multiple drives
 * - Filters to single drive when driveId is provided
 */
export function AISelector({
  selectedAgent,
  onSelectAgent,
  driveId,
  disabled = false,
  className,
  agents: allAgentsOverride,
  agentsLoading = false,
  canPickAssistant = true,
}: AISelectorProps) {
  const usingOverride = allAgentsOverride !== undefined;
  const { agentsByDrive: allAgentsByDrive, isLoading: fetchedIsLoading, toAgentInfo } = usePageAgents(driveId, {
    enabled: !usingOverride,
  });

  // Imago is offered once. Its own page (listed in Home) stands for it, except while
  // the assistant without a page is the one in use: that row is then the active one.
  const imagoPageId = useImagoPageId();
  const usingAssistant = canPickAssistant && selectedAgent === null;
  const isListed = (agent: { id: string }) => !usingAssistant || agent.id !== imagoPageId;
  const agentsOverride = allAgentsOverride?.filter(isListed);
  const agentsByDrive = allAgentsByDrive.map((drive) => ({ ...drive, agents: drive.agents.filter(isListed) }));
  const imagoPageListed = (agentsOverride ?? agentsByDrive.flatMap((drive) => drive.agents)).some((agent) => agent.id === imagoPageId);
  const offersAssistant = canPickAssistant && !imagoPageListed;
  // A chat on Imago's own page is a chat with Imago, also where the list does not hold that page.
  const assistantActive = selectedAgent === null || selectedAgent.id === imagoPageId;

  const isLoading = usingOverride ? agentsLoading : fetchedIsLoading;
  const hasAgents = agentsOverride !== undefined
    ? agentsOverride.length > 0
    : agentsByDrive.some(drive => drive.agents.length > 0);
  const showDriveLabels = !usingOverride && !driveId && agentsByDrive.length > 1;

  const handleSelectGlobal = () => {
    onSelectAgent(null);
  };

  const handleSelectAgent = (agent: AgentSummary) => {
    onSelectAgent(toAgentInfo(agent));
  };

  const handleSelectOverrideAgent = (agent: AISelectorAgentOption) => {
    onSelectAgent({ id: agent.id, title: agent.title, driveId: driveId ?? '', driveName: '' });
  };

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild disabled={disabled}>
        <Button
          variant="ghost"
          className={cn(
            'flex items-center gap-2 px-2 py-1 h-auto font-semibold text-lg hover:bg-accent/50',
            className
          )}
        >
          {/* Always truncating, not just for an agent title: the button is
              allowed to shrink below its intrinsic width (see the header in
              GlobalAssistantView), so a label with nowhere to go must end in
              an ellipsis rather than spill over its neighbours. */}
          <span className="truncate min-w-0">
            {selectedAgent ? selectedAgent.title : 'Imago'}
          </span>
          <ChevronDown className="h-4 w-4 opacity-50" />
        </Button>
      </DropdownMenuTrigger>

      <DropdownMenuContent align="start" className="w-[280px]">
        {/* Imago - always first, when offerable */}
        {offersAssistant && (
          <DropdownMenuItem
            onClick={handleSelectGlobal}
            className={cn(
              'flex items-center gap-2 cursor-pointer',
              assistantActive && 'bg-primary-soft'
            )}
            aria-current={assistantActive ? 'true' : undefined}
          >
            <ImagoOrb size="glyph" className="size-4 shrink-0" />
            <span className="font-medium">Imago</span>
            {assistantActive && (
              <span className="ml-auto text-xs text-muted-foreground">Active</span>
            )}
          </DropdownMenuItem>
        )}

        {/* Agents section */}
        {isLoading ? (
          <>
            <DropdownMenuSeparator />
            <div className="flex items-center justify-center py-4 text-muted-foreground">
              <Loader2 className="h-4 w-4 animate-spin mr-2" />
              <span className="text-sm">Loading agents...</span>
            </div>
          </>
        ) : hasAgents ? (
          <>
            <DropdownMenuSeparator />

            {agentsOverride !== undefined ? (
              <DropdownMenuGroup>
                {agentsOverride.map((agent) => {
                  const isSelected = selectedAgent?.id === agent.id;

                  return (
                    <DropdownMenuItem
                      key={agent.id}
                      onClick={() => handleSelectOverrideAgent(agent)}
                      className={cn(
                        'flex items-center gap-2 cursor-pointer',
                        isSelected && 'bg-primary-soft'
                      )}
                      aria-current={isSelected ? 'true' : undefined}
                    >
                      <AgentOrb agentId={agent.id} size="glyph" className="size-4 shrink-0" />
                      <span className="truncate">{agent.title || 'Unnamed Agent'}</span>
                      {agent.driveName && (
                        <span className="shrink-0 truncate text-xs text-muted-foreground">{agent.driveName}</span>
                      )}
                      {isSelected && (
                        <span className="ml-auto text-xs text-muted-foreground">Active</span>
                      )}
                    </DropdownMenuItem>
                  );
                })}
              </DropdownMenuGroup>
            ) : (
              agentsByDrive.map((drive) => {
                if (drive.agents.length === 0) return null;

                return (
                  <DropdownMenuGroup key={drive.driveId}>
                    {showDriveLabels && (
                      <DropdownMenuLabel className="text-xs text-muted-foreground">
                        {drive.driveName}
                      </DropdownMenuLabel>
                    )}

                    {drive.agents.map((agent) => {
                      const isSelected = selectedAgent?.id === agent.id;

                      return (
                        <DropdownMenuItem
                          key={agent.id}
                          onClick={() => handleSelectAgent(agent)}
                          className={cn(
                            'flex items-center gap-2 cursor-pointer',
                            isSelected && 'bg-primary-soft'
                          )}
                          aria-current={isSelected ? 'true' : undefined}
                        >
                          <AgentOrb agentId={agent.id} size="glyph" className="size-4 shrink-0" />
                          <span className="truncate">{agent.title || 'Unnamed Agent'}</span>
                          {isSelected && (
                            <span className="ml-auto text-xs text-muted-foreground">Active</span>
                          )}
                        </DropdownMenuItem>
                      );
                    })}
                  </DropdownMenuGroup>
                );
              })
            )}
          </>
        ) : driveId ? (
          <>
            <DropdownMenuSeparator />
            <div className="px-2 py-4 text-center text-muted-foreground text-sm">
              <p>No agents in this drive</p>
              <p className="text-xs mt-1">Create an AI agent to see it here</p>
            </div>
          </>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
