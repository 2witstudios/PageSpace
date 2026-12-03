import { redirect } from 'next/navigation';
import { getViewer } from '@/lib/auth/get-viewer';
import { webAppOrigin } from '@/lib/auth/sign-in-url';

export default async function Page({ searchParams }: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  await getViewer();
  const destination = new URL('/settings/agent-accounts', webAppOrigin());
  for (const [key, value] of Object.entries(await searchParams)) {
    if (value === undefined) continue;
    for (const item of Array.isArray(value) ? value : [value]) {
      destination.searchParams.append(key, item);
    }
  }
  redirect(destination.href);
}
