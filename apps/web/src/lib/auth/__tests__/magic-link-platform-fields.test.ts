// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const device = vi.hoisted(() => vi.fn());
vi.mock('@/lib/desktop-auth', () => ({ getDesktopDeviceInfo: device }));

import { getMagicLinkPlatformFields } from '../magic-link-platform-fields';

const withVariant = (appVariant?: string) =>
  Object.defineProperty(window, 'electron', { configurable: true, value: { appVariant } });

beforeEach(() => device.mockResolvedValue({ deviceId: 'dev_1', deviceName: 'Mac' }));
afterEach(() => {
  Reflect.deleteProperty(window, 'electron');
});

describe('getMagicLinkPlatformFields in a desktop app', () => {
  it.each(['pagespace', 'coder'])('says the link was asked for in %s', async (variant) => {
    withVariant(variant);
    expect(await getMagicLinkPlatformFields()).toEqual({
      platform: 'desktop',
      deviceId: 'dev_1',
      deviceName: 'Mac',
      shell: variant,
    });
  });

  it.each([undefined, 'other'])('names no app when the desktop app says %j', async (variant) => {
    withVariant(variant);
    expect(await getMagicLinkPlatformFields()).not.toHaveProperty('shell');
  });
});
