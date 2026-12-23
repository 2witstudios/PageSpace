import { getViewer } from '@/imago/lib/auth/get-viewer';
import { CalendarMiddle } from '@/imago/ui/tools/calendar/calendar-middle';
import { UserCalendarMiddle } from '@/imago/ui/tools/user-calendar/user-calendar-middle';
import { SectionScoped } from '@/imago/ui/frame/drives/section-scoped';

export default async function Page({ params }: { readonly params: Promise<{ readonly driveId: string }> }) {
  const { driveId } = await params;
  await getViewer();
  return <SectionScoped driveId={driveId} all={<UserCalendarMiddle />} drive={<CalendarMiddle driveId={driveId} />} />;
}
