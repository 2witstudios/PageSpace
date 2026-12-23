import { exchangeCodeShell } from '@pagespace/lib/auth/exchange-codes';
import { DesktopExchange } from '@/components/auth/DesktopExchange';
import { desktopShellOrDefault } from '@/lib/auth/desktop-shell';

/**
 * The page an emailed sign-in link ends on when a desktop app asked for it. This browser can't
 * tell which app that was, and its address can be changed, so the server's record says.
 */
export default async function DesktopExchangePage({
  searchParams,
}: {
  searchParams: Promise<{ code?: string | string[] }>;
}) {
  const { code } = await searchParams;
  // The first one, as the browser half reads it.
  const recorded = await exchangeCodeShell(Array.isArray(code) ? code[0] : code);
  return <DesktopExchange shell={desktopShellOrDefault(recorded)} />;
}
