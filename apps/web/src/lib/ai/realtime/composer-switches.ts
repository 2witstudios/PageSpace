import { useAssistantSettingsStore } from '@/stores/useAssistantSettingsStore';
import type { VoiceConnectDeps } from './connect';

export type ComposerSwitches = NonNullable<VoiceConnectDeps['toolSwitches']>;

/** What the composer would send with a message now. */
export const composerSwitches = (): ComposerSwitches => {
  const { writeMode, webSearchEnabled, imageGenEnabled } = useAssistantSettingsStore.getState();
  return { isReadOnly: !writeMode, webSearchEnabled, imageGenEnabled };
};

/**
 * A call's tools are settled when it starts, and a running call has no way to take new ones. What to tell someone whose
 * switches no longer match their call, or null when they do.
 */
export function switchesDuringCallNotice(started: ComposerSwitches, now: ComposerSwitches): string | null {
  if (now.isReadOnly && !started.isReadOnly) {
    return 'Read-only applies from your next call. In this call the agent can still make changes. To stop that now, end the call.';
  }
  const isSame = started.isReadOnly === now.isReadOnly && started.webSearchEnabled === now.webSearchEnabled && started.imageGenEnabled === now.imageGenEnabled;
  return isSame ? null : 'This call keeps the tools it started with. The change applies from your next call.';
}
