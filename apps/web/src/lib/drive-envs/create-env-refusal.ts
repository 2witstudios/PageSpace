import type { CreateDriveEnvResult } from '@pagespace/lib/services/drive-envs/drive-envs';
import { isFreeHomeComputeEnabled } from '@pagespace/lib/billing/sandbox-eligibility';

/** Why an environment was not created, in words for a person: one wording for the API route and the assistant's tool. */
export function createEnvRefusalMessage(refusal: Extract<CreateDriveEnvResult, { ok: false }>): string {
  switch (refusal.reason) {
    case 'drive_not_found':
      return 'Drive not found';
    case 'name_taken':
      return 'An environment with this name already exists';
    case 'org_policy':
    case 'org_lapsed':
    case 'member_cap_reached':
      return refusal.message;
    case 'quota_exceeded':
      if (refusal.denial !== 'tier_ineligible') return 'Environment limit reached for this plan';
      return isFreeHomeComputeEnabled()
        ? 'The Free plan includes your Home environment. Creating another one requires a Pro plan or above.'
        : 'Environments are not available on this plan';
  }
}
