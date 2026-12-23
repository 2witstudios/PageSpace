// @vitest-environment jsdom
import { afterEach, describe, test } from 'vitest';
import { assert } from 'riteway/vitest';
import { NATIVE_PREPAINT_SCRIPT, detectCapacitorIOS } from './native-prepaint';
import { detectCoarsePointer } from '@/imago/retained/lib/pointer-capability';

type Device = {
  readonly name: string;
  readonly capacitor?: { readonly isNativePlatform: () => boolean; readonly getPlatform: () => string };
  readonly coarse: boolean;
  readonly maxTouchPoints: number;
  readonly userAgent: string;
};

const MAC_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15';
const IPHONE_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15';

const native = (platform: string) => ({ isNativePlatform: () => true, getPlatform: () => platform });

const DEVICES: readonly Device[] = [
  { name: 'the iOS app on an iPhone', capacitor: native('ios'), coarse: true, maxTouchPoints: 5, userAgent: IPHONE_UA },
  { name: 'the iOS app on a desktop-class iPad', capacitor: native('ios'), coarse: false, maxTouchPoints: 5, userAgent: MAC_UA },
  { name: 'the Android app', capacitor: native('android'), coarse: true, maxTouchPoints: 5, userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) Mobile' },
  { name: 'iPhone Safari', coarse: true, maxTouchPoints: 5, userAgent: IPHONE_UA },
  { name: 'desktop-class iPad Safari', coarse: false, maxTouchPoints: 5, userAgent: MAC_UA },
  { name: 'a Mac', coarse: false, maxTouchPoints: 0, userAgent: MAC_UA },
  { name: 'Capacitor web fallback (not native)', capacitor: { isNativePlatform: () => false, getPlatform: () => 'web' }, coarse: false, maxTouchPoints: 0, userAgent: MAC_UA },
];

const reset = () => {
  document.documentElement.removeAttribute('data-pointer');
  document.documentElement.className = '';
  delete (window as Window & { Capacitor?: unknown }).Capacitor;
};

const stage = (device: Device) => {
  reset();
  if (device.capacitor) (window as Window & { Capacitor?: unknown }).Capacitor = device.capacitor;
  window.matchMedia = ((query: string) => ({ matches: query === '(pointer: coarse)' && device.coarse })) as unknown as typeof window.matchMedia;
  Object.defineProperty(navigator, 'maxTouchPoints', { value: device.maxTouchPoints, configurable: true });
  Object.defineProperty(navigator, 'userAgent', { value: device.userAgent, configurable: true });
};

// The script runs before any bundle, so it is a hand-written copy of the detectors: these
// run it for real on every device and hold it to the functions it mirrors.
const runScript = () => new Function(NATIVE_PREPAINT_SCRIPT)();

describe('the native pre-paint script', () => {
  afterEach(reset);

  for (const device of DEVICES) {
    test(device.name, () => {
      stage(device);
      const expected = {
        pointer: detectCoarsePointer() ? 'coarse' : null,
        capacitorIOS: detectCapacitorIOS(),
      };
      runScript();
      assert({
        given: `${device.name}, before first paint`,
        should: 'stamp data-pointer and the capacitor-ios class exactly as the bundle detectors decide',
        actual: {
          pointer: document.documentElement.getAttribute('data-pointer'),
          capacitorIOS: document.documentElement.classList.contains('capacitor-ios'),
        },
        expected,
      });
    });
  }

  test('the iOS app is detected', () => {
    stage(DEVICES[0]);
    assert({
      given: 'the Capacitor iOS shell',
      should: 'be the iOS app',
      actual: detectCapacitorIOS(),
      expected: true,
    });
  });

  test('a throwing bridge never breaks the page', () => {
    reset();
    (window as Window & { Capacitor?: unknown }).Capacitor = {
      isNativePlatform: () => {
        throw new Error('bridge not ready');
      },
    };
    let threw = false;
    try {
      runScript();
    } catch {
      threw = true;
    }
    assert({
      given: 'a Capacitor bridge that throws',
      should: 'swallow the error rather than abort the document’s first script',
      actual: threw,
      expected: false,
    });
  });
});
