import { describe, expect, it } from 'vitest';
import { appWindowScale } from '../app-window-scale';

describe('appWindowScale', () => {
  it('should scale the 960px window down to its column beside the copy', () => {
    expect(appWindowScale({ viewport: 1280, available: 748 })).toEqual({ designWidth: 960, scale: 748 / 960 });
  });

  it('should scale the 760px window down on a tablet', () => {
    expect(appWindowScale({ viewport: 700, available: 636 })).toEqual({ designWidth: 760, scale: 636 / 760 });
  });

  it('should never enlarge the window', () => {
    expect(appWindowScale({ viewport: 1920, available: 1100 })).toBeNull();
    expect(appWindowScale({ viewport: 1000, available: 936 })).toBeNull();
  });

  it('should leave a phone alone: Imago has its own phone layout, which needs no scaling', () => {
    expect(appWindowScale({ viewport: 390, available: 358 })).toBeNull();
    expect(appWindowScale({ viewport: 640, available: 576 })).toBeNull();
  });

  it('should not scale to nothing before the box has been measured', () => {
    expect(appWindowScale({ viewport: 1280, available: 0 })).toBeNull();
  });
});
