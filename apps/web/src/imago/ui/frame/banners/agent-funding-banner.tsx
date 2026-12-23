'use client';

import useSWR from 'swr';
import Link from '@/imago/routing/link';
import { ME, profileFrom } from '../avatar-menu/avatar-menu';
import { ACCOUNT_PROFILE_PATH } from '../avatar-menu/avatar-menu.render';
import { bannerActionClass } from './banner-slot.render';
import { bannerPriority, type Banner } from './banner-registry';

/**
 * What an AI agent account sees where a person is asked to verify an email: until a human claims
 * it, an agent has no AI credits. The link opens its identity card, which makes the claim link.
 * Null for a person, for a claimed agent, and while the profile is unknown.
 */
export function useAgentFundingBanner(): Banner | null {
  const { data } = useSWR<unknown>(ME);
  if (profileFrom(data).agent?.claimed !== false) return null;
  return {
    id: 'agentFunding',
    priority: bannerPriority.agentFunding,
    tone: 'warning',
    message: 'This agent has no AI credits. Share your claim link to get funded.',
    actions: (
      <Link href={`${ACCOUNT_PROFILE_PATH}#agent-identity`} className={bannerActionClass}>
        Get claim link
      </Link>
    ),
  };
}
