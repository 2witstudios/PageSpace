/**
 * WCAG AA for the signed-out pages, computed from the real token values in globals.css for the
 * light and dark themes (system resolves to one of them). Production once showed near-black
 * labels on black buttons here (IMX-1.11).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { cn } from '@/lib/utils';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { buttonVariants } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  V3_ERROR_TEXT,
  V3_ICON_BOX_DANGER,
  V3_ICON_BOX_SUCCESS,
  V3_LINK,
  V3_PRIMARY_BUTTON,
  V3_SECONDARY_BUTTON,
  authControlClass,
  authPrimaryClass,
} from '../auth-v3-styles';

type Rgb = [number, number, number];
interface Color {
  rgb: Rgb;
  alpha: number;
}

const css = readFileSync(join(__dirname, '../../../app/globals.css'), 'utf8');

function tokensOf(selector: string): Map<string, string> {
  const start = css.indexOf(`\n${selector} {`);
  const block = css.slice(start, css.indexOf('\n}', start));
  return new Map([...block.matchAll(/--([\w-]+):\s*(oklch\([^)]*\))/g)].map((m) => [m[1], m[2]]));
}

const light = tokensOf(':root');
const THEMES = { light, dark: new Map([...light, ...tokensOf('.dark')]) };

const toSrgb = (x: number) => (x <= 0.0031308 ? 12.92 * x : 1.055 * x ** (1 / 2.4) - 0.055);
const toLinear = (x: number) => (x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4);

function parse(value: string): Color {
  const [l, c, h, alpha = 1] = value.replace(/oklch\(|\)|\//g, ' ').trim().split(/\s+/).map(Number);
  const a = c * Math.cos((h * Math.PI) / 180);
  const b = c * Math.sin((h * Math.PI) / 180);
  const L = (l + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const M = (l - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const S = (l - 0.0894841775 * a - 1.291485548 * b) ** 3;
  const linear = [
    4.0767416621 * L - 3.3077115913 * M + 0.2309699292 * S,
    -1.2684380046 * L + 2.6097574011 * M - 0.3413193965 * S,
    -0.0041960863 * L - 0.7034186147 * M + 1.707614701 * S,
  ];
  return { rgb: linear.map((x) => toSrgb(Math.min(1, Math.max(0, x)))) as Rgb, alpha };
}

/** `name` or `name/NN`; a translucent colour is painted over `surface`, the card by default. */
function paint(theme: keyof typeof THEMES, token: string, surface = 'auth-card'): Rgb {
  const [name, percent] = token.split('/');
  const value = THEMES[theme].get(name);
  if (!value) throw new Error(`--${name} is not defined in globals.css`);
  const { rgb, alpha } = parse(value);
  const opacity = percent ? Number(percent) / 100 : alpha;
  if (opacity === 1) return rgb;
  const under = paint(theme, surface);
  return rgb.map((x, i) => x * opacity + under[i] * (1 - opacity)) as Rgb;
}

function contrast(theme: keyof typeof THEMES, fg: string, bg: string, surface?: string): number {
  const luminance = (token: string) => {
    const [r, g, b] = paint(theme, token, surface).map(toLinear);
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const [low, high] = [luminance(fg), luminance(bg)].sort((x, y) => x - y);
  return (high + 0.05) / (low + 0.05);
}

const PAIRS: [label: string, fg: string, bg: string, minimum: number, surface?: string][] = [
  ['primary button', 'auth-action-foreground', 'auth-action', 4.5],
  ['primary button, hover', 'auth-action-foreground', 'auth-action-hover', 4.5],
  ['headings, Google and Apple buttons', 'foreground', 'auth-card', 4.5],
  ['Google and Apple buttons, hover', 'accent-foreground', 'accent', 4.5],
  ['Google and Apple buttons, dark shared-Button hover', 'accent-foreground', 'input/50', 4.5],
  ['body, fine print and "AI agent?"', 'muted-foreground', 'auth-card', 4.5],
  ['footer links', 'muted-foreground', 'background', 4.5],
  ['footer links over the glow', 'muted-foreground', 'auth-glow', 4.5, 'background'],
  ['links and the email-link button', 'auth-link', 'auth-card', 4.5],
  ['badge and invite banner accent', 'auth-link', 'primary-soft', 4.5],
  ['error text', 'auth-danger', 'auth-card', 4.5],
  ['status pill and inset lists', 'foreground', 'background', 4.5],
  ['danger icon', 'auth-danger', 'auth-danger/10', 3],
  ['success icon', 'auth-success', 'auth-success/15', 3],
  ['disabled button', 'muted-foreground', 'muted', 4.5],
  ['neutral icon', 'muted-foreground', 'muted', 3],
];

describe.each(['light', 'dark'] as const)('signed-out page contrast, %s theme', (theme) => {
  it.each(PAIRS)('given the %s, should meet WCAG AA (%s on %s, at least %s:1)', (_label, fg, bg, minimum, surface) => {
    expect(contrast(theme, fg, bg, surface)).toBeGreaterThanOrEqual(minimum);
  });
});

describe('the Quiet card tokens', () => {
  it('given either theme, should keep the approved primary button: white on oklch(0.5 0.16 235)', () => {
    for (const theme of ['light', 'dark'] as const) {
      expect(parse(THEMES[theme].get('auth-action') ?? '')).toEqual(parse('oklch(0.5 0.16 235)'));
      expect(parse(THEMES[theme].get('auth-action-foreground') ?? '')).toEqual(parse('oklch(1 0 0)'));
    }
  });

  it('given either theme, should raise the card above the page surface', () => {
    const lightness = (theme: 'light' | 'dark', token: string) => Number(THEMES[theme].get(token)?.match(/[\d.]+/)?.[0]);
    for (const theme of ['light', 'dark'] as const) {
      expect(lightness(theme, 'auth-card')).toBeGreaterThan(lightness(theme, 'background'));
    }
  });

  it('given the new tokens, should define a dark value for each', () => {
    const dark = tokensOf('.dark');
    for (const token of ['auth-card', 'auth-border-strong', 'auth-glow', 'auth-link']) {
      expect(light.has(token) && dark.has(token), token).toBe(true);
    }
  });
});

describe('signed-out controls use the measured tokens', () => {
  afterEach(() => vi.unstubAllEnvs());
  const classes = (value: string) => value.split(/\s+/);

  it('given the primary buttons, should pin foreground, background and hover', () => {
    vi.stubEnv('NEXT_PUBLIC_IMAGO_V3_AUTH', 'true');
    const shared = cn(buttonVariants({ variant: 'default' }), authPrimaryClass());
    for (const button of [V3_PRIMARY_BUTTON, shared]) {
      expect(classes(button)).toEqual(
        expect.arrayContaining(['bg-auth-action', 'text-auth-action-foreground', 'hover:bg-auth-action-hover']),
      );
      expect(classes(button)).not.toContain('bg-primary');
      expect(classes(button)).not.toContain('text-primary-foreground');
    }
  });

  it('given the Google and Apple buttons, should name both colours instead of inheriting the text', () => {
    vi.stubEnv('NEXT_PUBLIC_IMAGO_V3_AUTH', 'true');
    const shared = cn(buttonVariants({ variant: 'outline' }), authControlClass());
    for (const button of [V3_SECONDARY_BUTTON, shared]) {
      expect(classes(button)).toEqual(expect.arrayContaining(['bg-auth-card', 'text-foreground']));
    }
    // The shared outline Button sets its own dark surface; the measured one has to win there too.
    expect(classes(shared)).toContain('dark:bg-auth-card');
    expect(classes(shared)).not.toContain('dark:bg-input/30');
  });

  it('given a text input in dark mode, should keep the focus and invalid borders over the resting one', () => {
    vi.stubEnv('NEXT_PUBLIC_IMAGO_V3_AUTH', 'true');
    const html = renderToStaticMarkup(createElement(Input, { className: authControlClass() }));
    expect(classes(html.match(/class="([^"]*)"/)?.[1] ?? '')).toEqual(
      expect.arrayContaining(['dark:border-auth-border-strong', 'dark:focus-visible:border-ring', 'dark:aria-invalid:border-destructive']),
    );
  });

  it('given a disabled button, should turn grey at full opacity instead of fading its label', () => {
    vi.stubEnv('NEXT_PUBLIC_IMAGO_V3_AUTH', 'true');
    const primary = cn(buttonVariants({ variant: 'default' }), authPrimaryClass());
    const outline = cn(buttonVariants({ variant: 'outline' }), authControlClass());
    for (const button of [V3_PRIMARY_BUTTON, V3_SECONDARY_BUTTON, primary, outline]) {
      expect(classes(button)).toEqual(
        expect.arrayContaining(['disabled:bg-muted', 'disabled:text-muted-foreground', 'disabled:opacity-100']),
      );
      expect(classes(button)).not.toContain('disabled:opacity-50');
    }
  });

  it('given links, errors and status icons, should use the measured tokens', () => {
    expect(classes(V3_LINK)).toEqual(expect.arrayContaining(['text-auth-link', 'underline']));
    expect(classes(V3_ERROR_TEXT)).toContain('text-auth-danger');
    expect(classes(V3_ICON_BOX_DANGER)).toContain('text-auth-danger');
    expect(classes(V3_ICON_BOX_SUCCESS)).toContain('text-auth-success');
  });

  it('given classic, should leave the shared controls alone', () => {
    vi.stubEnv('NEXT_PUBLIC_IMAGO_V3_AUTH', undefined);
    expect(authPrimaryClass()).toBe('');
    expect(authControlClass()).toBe('');
  });
});
