import { isCapacitorApp, isIOS } from '@/imago/retained/lib/capacitor-bridge';
import { POINTER_CAPABILITY_SCRIPT } from '@/imago/retained/lib/pointer-capability';

/**
 * Whether the page runs in the Capacitor iOS app (apps/ios). The retained code keys iOS-app
 * behaviour off `html.capacitor-ios` (the toaster's status-bar offset, the fixed body that stops
 * the document rubber-banding, 16px fields so focus never zooms), the class classic's
 * useIOSKeyboardInit added.
 */
export const detectCapacitorIOS = (): boolean => isCapacitorApp() && isIOS();

/**
 * Hand-minified copy of {@link detectCapacitorIOS}. Capacitor injects `window.Capacitor` at
 * document start, so the class is on <html> before first paint instead of a frame later from an
 * effect. native-prepaint.test.ts holds the two to the same answer on every device.
 */
const CAPACITOR_IOS_SCRIPT = `(function(){try{var C=window.Capacitor;if(C&&C.isNativePlatform&&C.isNativePlatform()&&C.getPlatform&&C.getPlatform()==='ios'){document.documentElement.classList.add('capacitor-ios');}}catch(e){}})();`;

/**
 * The root layout's first inline script (it carries the request nonce): stamps
 * `data-pointer="coarse"` (the retained `touch:` variant and the reveal-on-touch backstop) and
 * `capacitor-ios` on <html> before anything paints, as classic's root layout and Layout did.
 */
export const NATIVE_PREPAINT_SCRIPT = `${POINTER_CAPABILITY_SCRIPT}${CAPACITOR_IOS_SCRIPT}`;
