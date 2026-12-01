/**
 * `admitFirstWrite` — whether a first write may reach the vault, from the caller's fence check
 * (`PutInput.admitFirstWrite`, a model key's cleanup ref, ADR 0009). An open ref admits it; a fenced ref refuses it
 * as `fenced` (the sweep took it over). A check that could not run (a database error, a missing grant) refuses it as
 * `store_unavailable`: nothing is written, and the caller is told the store is out, never that the write was fenced,
 * which web shows the person as "another change to your key is in progress".
 */
export type FirstWriteAdmission = { readonly admitted: true } | { readonly admitted: false; readonly reason: 'fenced' | 'store_unavailable' };

export async function admitFirstWrite(check: (() => Promise<boolean>) | undefined): Promise<FirstWriteAdmission> {
  if (check === undefined) return { admitted: true };
  const open = await check().then(
    (admitted) => admitted,
    () => null,
  );
  if (open === null) return { admitted: false, reason: 'store_unavailable' };
  return open ? { admitted: true } : { admitted: false, reason: 'fenced' };
}
