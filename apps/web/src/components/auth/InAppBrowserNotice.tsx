/** The v3 notice that Google's web sign-in is blocked in an in-app browser; sits under the heading. */
export function InAppBrowserNotice({ appLabel, browserName }: { appLabel: string; browserName: string }) {
  return (
    <div
      role="alert"
      className="mt-5 rounded-[10px] border border-warning/40 bg-warning/10 px-3.5 py-3 text-[13px] leading-normal text-foreground"
    >
      <div className="font-semibold">Google sign-in is blocked in {appLabel}</div>
      <div>Use a magic link below, or open this page in {browserName} to sign in with Google.</div>
    </div>
  );
}
