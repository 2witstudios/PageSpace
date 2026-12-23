import { describe, expect, it } from 'vitest';
import { appWindowScale } from '../app-window-scale';

describe('appWindowScale', () => {
  it('should scale the 1280px desktop down to its column beside the copy', () => {
    expect(appWindowScale({ viewport: 1280, available: 860 })).toEqual({ designWidth: 1280, scale: 860 / 1280 });
  });

  it('should scale the narrower stacked window on a tablet', () => {
    expect(appWindowScale({ viewport: 768, available: 720 })).toEqual({ designWidth: 1100, scale: 720 / 1100 });
  });

  it('should never enlarge the window', () => {
    expect(appWindowScale({ viewport: 2560, available: 1400 })).toEqual({ designWidth: 1280, scale: 1 });
  });

  it('should leave a phone alone: Imago has its own phone layout, which needs no scaling', () => {
    expect(appWindowScale({ viewport: 390, available: 358 })).toBeNull();
    expect(appWindowScale({ viewport: 700, available: 652 })).toBeNull();
  });

  it('should not scale to nothing before the box has been measured', () => {
    expect(appWindowScale({ viewport: 1280, available: 0 })).toBeNull();
  });
});
