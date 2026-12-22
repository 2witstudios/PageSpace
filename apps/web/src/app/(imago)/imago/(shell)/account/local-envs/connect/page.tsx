import { getViewer } from '@/imago/lib/auth/get-viewer';
import { SettingsScreen } from '@/imago/ui/settings/settings-screen/settings-screen';
import { ComputerPairingSettings } from '@/imago/ui/settings/assistant-environments/computer-pairing-settings';

export default async function Page() {
  await getViewer();
  return (
    <SettingsScreen title="Connect this computer" lede="Confirm the connection in your browser. Choose the project folder and review permissions in PageSpace Desktop on Windows or macOS 15.4 or later.">
      <ComputerPairingSettings />
    </SettingsScreen>
  );
}
