// @vitest-environment jsdom
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, test, vi } from 'vitest';
import { assert } from 'riteway/vitest';
import { mount, unmountAll } from '../../test-support/dom';
import { useChatErrorStore } from '@/imago/retained/stores/useChatErrorStore';
import type { AIErrorCause } from '@/imago/retained/lib/ai/shared/aiErrorCause';
import { monthlyCreditsPhrase } from '@/imago/retained/lib/subscription/credits';
import { OUT_OF_CREDITS_COPY, OutOfCreditsAlert, PLAN_HREF, UPGRADE_TO_PRO_LABEL } from './out-of-credits';

const cause = (code: AIErrorCause['code'], message = ''): AIErrorCause => ({ code, httpStatus: null, message, retryable: false });

const billing = vi.hoisted(() => ({ channel: 'stripe' as 'stripe' | 'apple' | 'none' }));

vi.mock('@/imago/retained/hooks/useBillingVisibility', () => ({
  useBillingVisibility: () => ({
    channel: billing.channel,
    showBilling: billing.channel === 'stripe',
    showPurchases: billing.channel !== 'none',
  }),
}));

vi.mock('@/imago/retained/components/billing/BuyCreditsButton', () => ({
  BuyCreditsButton: () => <button type="button">Buy credits</button>,
}));

vi.mock('@/imago/retained-adapters/link', () => ({
  default: (props: { href: string; className?: string; children?: ReactNode }) => (
    <a href={`/imago${props.href}`} className={props.className}>{props.children}</a>
  ),
}));

const CONVERSATION = 'conv-1';

beforeEach(() => {
  billing.channel = 'stripe';
  useChatErrorStore.setState({ byConversationId: {} });
});

afterEach(unmountAll);

describe('OutOfCreditsAlert (IMC-10.10)', () => {
  test('a 402 out_of_credits turn shows the alert with the board copy and Buy credits', () => {
    useChatErrorStore.getState().setError(CONVERSATION, cause('out_of_credits', 'web copy'));
    const root = mount(<OutOfCreditsAlert conversationId={CONVERSATION} />);
    const alert = root.querySelector('[role="alert"]');
    assert({
      given: 'an out_of_credits cause for the shown conversation',
      should: 'render a role=alert with the board copy and the Buy credits action',
      actual: [alert?.textContent?.includes(OUT_OF_CREDITS_COPY) ?? false, alert?.textContent?.includes('Buy credits') ?? false],
      expected: [true, true],
    });
  });

  test('the copy tells the rollover truth', () => {
    assert({
      given: 'the alert copy',
      should: 'offer a top-up or the next allowance, since the balance rolls over',
      actual: OUT_OF_CREDITS_COPY,
      expected: "You're out of credits. Add credits, or more arrive with your next monthly allowance.",
    });
  });

  test('other causes and other conversations render nothing', () => {
    useChatErrorStore.getState().setError(CONVERSATION, cause('rate_limit', 'slow down'));
    const other = mount(<OutOfCreditsAlert conversationId="conv-2" />);
    const shown = mount(<OutOfCreditsAlert conversationId={CONVERSATION} />);
    assert({
      given: 'a rate_limit cause here and an out_of_credits cause only on another conversation',
      should: 'show no out-of-credits alert',
      actual: [other.querySelector('[role="alert"]'), shown.querySelector('[role="alert"]')],
      expected: [null, null],
    });
  });

  test('the Pro upsell reads the plan constants and opens the plan page on cloud billing', () => {
    useChatErrorStore.getState().setError(CONVERSATION, cause('out_of_credits'));
    const root = mount(<OutOfCreditsAlert conversationId={CONVERSATION} />);
    const link = root.querySelector('a');
    assert({
      given: 'billing enabled and an out-of-credits turn',
      should: 'offer the Pro upsell with the plan allowance, linking to the Imago plan page',
      actual: [link?.textContent, link?.getAttribute('href')],
      expected: [UPGRADE_TO_PRO_LABEL, `/imago${PLAN_HREF}`],
    });
  });

  test('the upsell label comes from the Pro allowance', () => {
    assert({
      given: 'the plan constants',
      should: 'state Pro as 900 credits/month',
      actual: UPGRADE_TO_PRO_LABEL,
      expected: `Upgrade to Pro — ${monthlyCreditsPhrase('pro')}`,
    });
  });

  test('the iOS app with StoreKit keeps the upsell', () => {
    billing.channel = 'apple';
    useChatErrorStore.getState().setError(CONVERSATION, cause('out_of_credits'));
    const root = mount(<OutOfCreditsAlert conversationId={CONVERSATION} />);
    assert({
      given: 'the Apple billing channel, where the plan page sells Pro through In-App Purchase',
      should: 'offer the Pro upsell to the plan page',
      actual: root.querySelector('a')?.getAttribute('href'),
      expected: `/imago${PLAN_HREF}`,
    });
  });

  test('no upsell on an iOS binary without StoreKit', () => {
    billing.channel = 'none';
    useChatErrorStore.getState().setError(CONVERSATION, cause('out_of_credits'));
    const root = mount(<OutOfCreditsAlert conversationId={CONVERSATION} />);
    assert({
      given: 'a cloud build in the iOS app where no store may sell (App Store guideline 3.1.1)',
      should: 'keep the alert but offer no upgrade',
      actual: [root.querySelector('[role="alert"]') !== null, root.querySelector('a')],
      expected: [true, null],
    });
  });

  test('no upsell when billing is disabled (tenant, on-prem)', () => {
    billing.channel = 'none';
    useChatErrorStore.getState().setError(CONVERSATION, cause('out_of_credits'));
    const root = mount(<OutOfCreditsAlert conversationId={CONVERSATION} />);
    assert({
      given: 'billing disabled',
      should: 'keep the alert but hide the Pro upsell',
      actual: [root.querySelector('[role="alert"]') !== null, root.querySelector('a')],
      expected: [true, null],
    });
  });
});
