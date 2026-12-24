/**
 * Why whoever pays cannot fund starting a machine, and what the person is told: the one list every surface that can
 * refuse a start reads, so a paused wallet is never called an empty one.
 */

import { ORG_COMPUTE_REFUSAL_MESSAGES } from './compute-charge';
import { SANDBOX_NO_CREDITS_MESSAGE } from './sandbox-eligibility';

/** Why an organization's pool can fund nothing right now. */
export type OrgPoolRefusal = 'org_wallet_unavailable' | 'org_wallet_paused' | 'org_wallet_empty';

export type MachineFundingRefusal = 'no_credits' | OrgPoolRefusal;

export const MACHINE_FUNDING_MESSAGES: Readonly<Record<MachineFundingRefusal, string>> = Object.freeze({
  no_credits: SANDBOX_NO_CREDITS_MESSAGE,
  org_wallet_unavailable: ORG_COMPUTE_REFUSAL_MESSAGES.org_wallet_unavailable,
  org_wallet_paused: ORG_COMPUTE_REFUSAL_MESSAGES.org_wallet_paused,
  org_wallet_empty: ORG_COMPUTE_REFUSAL_MESSAGES.org_wallet_empty,
});

export const isMachineFundingRefusal = (reason: string | undefined): reason is MachineFundingRefusal =>
  reason !== undefined && Object.keys(MACHINE_FUNDING_MESSAGES).includes(reason);
