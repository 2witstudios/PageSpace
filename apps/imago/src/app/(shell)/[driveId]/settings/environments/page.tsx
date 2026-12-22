import { getViewer } from '@/lib/auth/get-viewer';
import { SettingsScreen } from '@/ui/settings/settings-screen/settings-screen';
import { DriveEnvironments } from '@/ui/settings/drive-environments/drive-environments';

/** Every environment in the drive. Any member can open it: the owner of a computer manages theirs here. */
export default async function Page({ params }: { params: Promise<{ driveId: string }> }) {
  await getViewer();
  const { driveId } = await params;
  return (
    <SettingsScreen title="Environments" lede="Where this drive’s sessions run, and what PageSpace may ask a connected computer to do.">
      <DriveEnvironments driveId={driveId} />
    </SettingsScreen>
  );
}
