import { getViewer } from '@/lib/auth/get-viewer';
import { SettingsScreen } from '@/ui/settings/settings-screen/settings-screen';
import { AssistantEnvironments } from '@/ui/settings/assistant-environments/assistant-environments';

export default async function Page() {
  await getViewer();
  return (
    <SettingsScreen title="Local environments">
      <AssistantEnvironments localOnly />
    </SettingsScreen>
  );
}
