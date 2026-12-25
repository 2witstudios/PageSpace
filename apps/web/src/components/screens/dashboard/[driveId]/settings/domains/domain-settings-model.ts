/** A custom domain's state as the list route reports it. */
export type DomainStatus = 'pending' | 'verified' | 'failed' | 'dns_failed' | 'provisioning' | 'active' | 'cert_failed';

/** The row's state label: "Secure" once the certificate is live, "DNS not found" until the records resolve. */
export const domainStatusLabel = (status: DomainStatus): string => {
  switch (status) {
    case 'active':
      return 'Secure';
    case 'provisioning':
      return 'Provisioning SSL';
    case 'verified':
      return 'DNS verified';
    case 'dns_failed':
    case 'failed':
      return 'DNS failed';
    case 'cert_failed':
      return 'SSL failed';
    case 'pending':
      return 'DNS not found';
  }
};

/** Whether a domain row still needs its DNS records (so the record table opens by default). */
export const needsDnsRecords = (status: DomainStatus): boolean =>
  status === 'pending' || status === 'failed' || status === 'dns_failed';

/** What to do about the record table: its first line and its last, naming the button that row shows. */
export const dnsRecordsCopy = (
  status: DomainStatus,
  { count, waitingOnOwnership }: { readonly count: number; readonly waitingOnOwnership: boolean },
): { readonly intro: string; readonly next: string } => {
  if (needsDnsRecords(status) || waitingOnOwnership) {
    return {
      intro: count > 1 ? 'Add these records at your DNS provider:' : 'Add this record at your DNS provider:',
      next: waitingOnOwnership
        ? 'Once the TXT record propagates, click Check SSL. The certificate cannot be issued until it resolves.'
        : `Once the records propagate, click ${status === 'pending' ? 'Verify DNS' : 'Re-check DNS'}. SSL is then set up automatically.`,
    };
  }
  const intro = 'Keep these records at your DNS provider:';
  switch (status) {
    case 'verified':
      return { intro, next: 'Your DNS is set. Click Provision SSL to finish.' };
    case 'provisioning':
      return { intro, next: 'Your DNS is set and the certificate is being issued. Click Check SSL to see if it is ready.' };
    case 'cert_failed':
      return { intro, next: 'Your DNS is set, but the certificate could not be issued. Click Retry SSL to try again.' };
    default:
      return { intro, next: 'Your domain is live.' };
  }
};

/** "2 of 3 on your plan", shown only when billing is enabled and the plan has a limit. */
export const domainCountLabel = (count: number, limit: number): string => `${count} of ${limit} on your plan`;

/**
 * Inline validation for an image URL field (default share image, favicon): empty is allowed
 * (it clears the setting), anything else must be a full http or https address.
 */
export const imageUrlError = (value: string): string | null => {
  const trimmed = value.trim();
  if (trimmed === '') return null;
  try {
    const url = new URL(trimmed);
    if (url.protocol === 'http:' || url.protocol === 'https:') return null;
  } catch {
    // fall through to the message below
  }
  return 'Enter a full address that starts with https://';
};
