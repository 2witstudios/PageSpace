// @vitest-environment jsdom
import { beforeEach, describe, test, vi } from 'vitest';
import { assert } from 'riteway/vitest';
import { renderHook } from '@testing-library/react';
import { createElement, type ReactNode } from 'react';
import { SWRConfig } from 'swr';

const mocks = vi.hoisted(() => ({
  capacitor: { isIOS: false, isReady: false, capabilities: { storeKit: false } },
  billingEnabled: true,
  pluginAvailable: (_name: string): boolean => false,
}));

vi.mock('@/hooks/useCapacitor', () => ({ useCapacitor: () => mocks.capacitor }));
vi.mock('@/lib/deployment-mode', () => ({ isBillingEnabled: () => mocks.billingEnabled }));
vi.mock('@/lib/capacitor-bridge', () => ({ isNativePluginAvailable: (name: string) => mocks.pluginAvailable(name) }));

import { useBillingVisibility } from './useBillingVisibility';

const platform = ({ isIOS, isReady }: { isIOS: boolean; isReady: boolean }) => ({
  isIOS,
  isReady,
  capabilities: { storeKit: isReady && isIOS },
});

const visibility = (me?: Record<string, unknown>) =>
  renderHook(() => useBillingVisibility(), {
    wrapper: ({ children }: { children: ReactNode }) => createElement(SWRConfig, { value: { fallback: me ? { '/api/auth/me': me } : {} } }, children),
  }).result.current;

describe('useBillingVisibility (Imago)', () => {
  beforeEach(() => {
    mocks.billingEnabled = true;
    mocks.pluginAvailable = () => false;
  });

  test('an AI agent account in the iOS app', () => {
    mocks.capacitor = platform({ isIOS: true, isReady: true });
    mocks.pluginAvailable = () => true;
    const seen = [
      { accountType: 'agent', agent: { ownerUserId: null } },
      { accountType: 'agent', agent: { ownerUserId: 'owner-1' } },
      { accountType: 'human' },
    ].map((me) => visibility(me));

    assert({
      given: 'an unclaimed agent, a claimed agent and a person',
      should: 'offer purchases to the person alone, and keep the Apple channel for all: it syncs what Apple already sold',
      actual: seen.map(({ showPurchases, channel }) => [showPurchases, channel]),
      expected: [[false, 'apple'], [false, 'apple'], [true, 'apple']],
    });
  });

  test('iOS binary with the PageSpaceStore plugin', () => {
    mocks.capacitor = platform({ isIOS: true, isReady: true });
    mocks.pluginAvailable = (name) => name === 'PageSpaceStore';
    const result = visibility();

    assert({
      given: 'the iOS app whose binary registered PageSpaceStore',
      should: 'sell through Apple, as classic does',
      actual: result.channel,
      expected: 'apple',
    });
    assert({
      given: 'the Apple channel',
      should: 'show purchase surfaces but keep every Stripe surface hidden',
      actual: { showPurchases: result.showPurchases, showBilling: result.showBilling, hideBilling: result.hideBilling },
      expected: { showPurchases: true, showBilling: false, hideBilling: true },
    });
  });

  test('iOS binary without the plugin', () => {
    mocks.capacitor = platform({ isIOS: true, isReady: true });
    const result = visibility();

    assert({
      given: 'an older iOS binary that predates PageSpaceStore',
      should: 'sell nothing at all',
      actual: { channel: result.channel, showPurchases: result.showPurchases, showBilling: result.showBilling },
      expected: { channel: 'none', showPurchases: false, showBilling: false },
    });
  });

  test('before platform detection finishes', () => {
    mocks.capacitor = platform({ isIOS: false, isReady: false });
    mocks.pluginAvailable = () => true;
    const result = visibility();

    assert({
      given: 'detection still pending (the server-matching first render)',
      should: 'offer nothing and not redirect',
      actual: { channel: result.channel, showPurchases: result.showPurchases, hideBilling: result.hideBilling },
      expected: { channel: 'none', showPurchases: false, hideBilling: false },
    });
  });

  test('web and Android', () => {
    mocks.capacitor = platform({ isIOS: false, isReady: true });
    const result = visibility();

    assert({
      given: 'a browser or the Android app',
      should: 'sell through Stripe',
      actual: { channel: result.channel, showBilling: result.showBilling, showPurchases: result.showPurchases },
      expected: { channel: 'stripe', showBilling: true, showPurchases: true },
    });
  });

  test('billing-disabled deployments (onprem, tenant)', () => {
    mocks.billingEnabled = false;
    mocks.capacitor = platform({ isIOS: true, isReady: true });
    mocks.pluginAvailable = () => true;
    const result = visibility();

    assert({
      given: 'isBillingEnabled() false, even on iOS with the plugin',
      should: 'sell nothing through either store',
      actual: { channel: result.channel, showPurchases: result.showPurchases, showBilling: result.showBilling },
      expected: { channel: 'none', showPurchases: false, showBilling: false },
    });
  });
});
