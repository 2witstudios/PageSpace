export function readLocalPairingLink(raw: string, scheme: string): string | null {
  const prefix = `${scheme}//connect-computer?request=`;
  if (!raw.startsWith(prefix)) return null;
  const requestId = raw.slice(prefix.length);
  return /^[A-Za-z0-9_-]{43}$/.test(requestId) ? requestId : null;
}
