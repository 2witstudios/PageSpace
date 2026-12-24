import { getViewer } from '@/imago/lib/auth/get-viewer';
import { OwnedAgentsPanel } from '@/imago/retained/components/settings/agents/OwnedAgentsPanel';
import { SettingsScreen } from '@/imago/ui/settings/settings-screen/settings-screen';

/** The AI agents with their own PageSpace account that the viewer claimed (ADR 0008). Not the Agents console. */
export default async function Page() {
  await getViewer();
  return (
    <SettingsScreen title="Claimed agents" lede="AI agents you have claimed. You pay for their AI usage at your plan.">
      <OwnedAgentsPanel />
    </SettingsScreen>
  );
}
