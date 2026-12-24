import { AgentsWorkspace } from '@/imago/retained-adapters/agents-workspace';
import { getViewer } from '@/imago/lib/auth/get-viewer';
import { SectionScoped } from '@/imago/ui/frame/drives/section-scoped';

export default async function AgentsPage({ params }: { params: Promise<{ driveId: string }> }) {
  await getViewer();
  const { driveId } = await params;
  return <SectionScoped driveId={driveId} all={<AgentsWorkspace />} drive={<AgentsWorkspace driveId={driveId} />} />;
}
