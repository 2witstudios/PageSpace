/** Side by side with the copy from this width; keep in step with landing.css. */
export const HERO_SPLIT_MIN = 1100;
/** Up to this width the window takes Imago's phone layout; keep in step with landing.css. */
export const HERO_PHONE_MAX = 640;

const SPLIT_DESIGN_WIDTH = 960;
const STACKED_DESIGN_WIDTH = 760;

/**
 * How the hero window fits its box: laid out at a design width and scaled down,
 * or null when it is drawn at its natural size.
 */
export function appWindowScale({ viewport, available }: { viewport: number; available: number }): {
  designWidth: number;
  scale: number;
} | null {
  if (viewport <= HERO_PHONE_MAX || available <= 0) return null;
  const designWidth = viewport >= HERO_SPLIT_MIN ? SPLIT_DESIGN_WIDTH : STACKED_DESIGN_WIDTH;
  return available < designWidth ? { designWidth, scale: available / designWidth } : null;
}
