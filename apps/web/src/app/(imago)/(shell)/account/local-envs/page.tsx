import { getViewer } from '@/imago/lib/auth/get-viewer';
import { SettingsScreen } from '@/imago/ui/settings/settings-screen/settings-screen';
import { AssistantEnvironments } from '@/imago/ui/settings/assistant-environments/assistant-environments';

/** `?env=<id>` names one computer (the desktop menu's "Edit permissions"): its row is brought into view. */
export default async function Page({ searchParams }: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  await getViewer();
  const { env } = await searchParams;
  return (
    <SettingsScreen title="Local environments">
      <AssistantEnvironments localOnly focusEnvId={typeof env === 'string' ? env : undefined} />
    </SettingsScreen>
  );
}
