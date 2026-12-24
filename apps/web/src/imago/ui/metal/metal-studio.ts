// What Imago's orb reflects (docs/imago/liquid-metal-engine.md §D3): the `--metal-*` colour tokens
// resolved for the current theme, plus the per-theme gains. Custom properties come back from
// getComputedStyle unresolved, and light-dark() only resolves through a real property, so each
// token goes through a hidden probe's `color` and then a 1px canvas for its sRGB bytes.

export type Rgb = readonly [number, number, number];

export type Studio = {
  readonly sky: Rgb;
  readonly room: Rgb;
  readonly warm: Rgb;
  readonly flag: Rgb;
  readonly rim: Rgb;
  readonly key: Rgb;
  /** The page itself, where reflected rays leave the viewport. */
  readonly floor: Rgb;
  readonly keyGain: number;
  readonly pageGain: number;
  /** Head-on reflectance: on a white page the metal needs more to read as silver, not faded. */
  readonly reflect: number;
  /** The contact shadow; gone in dark, where the house elevation goes flat. */
  readonly shadow: number;
};

/** sRGB bytes (0..255) to linear light. */
export const linearOf = (bytes: readonly [number, number, number]): Rgb =>
  [bytes[0], bytes[1], bytes[2]].map((b) => Math.pow(b / 255, 2.2)) as unknown as Rgb;

/** Whether a page colour, in linear light, is a dark theme's. */
export const isDarkPage = (floor: Rgb): boolean => 0.2126 * floor[0] + 0.7152 * floor[1] + 0.0722 * floor[2] < 0.18;

/** The numbers each theme's studio uses; colours come from tokens, these from here. */
export const studioGains = (dark: boolean): Pick<Studio, 'keyGain' | 'pageGain' | 'reflect' | 'shadow'> =>
  dark ? { keyGain: 2.2, pageGain: 1.15, reflect: 0.6, shadow: 0 } : { keyGain: 2.2, pageGain: 1, reflect: 0.86, shadow: 0.2 };

/** How much of the colour each part of the studio takes: the bands most, the softboxes least. */
const TINT = { sky: 0.94, room: 0.9, warm: 0.9, rim: 0.5, key: 0.3 } as const;

/**
 * Light added to an orb's depths in its colour. Silver's near-black bands are what makes it
 * chrome, but at 16px they left a coloured orb mostly black and one colour much like the next.
 */
const DEPTH = { room: 0.3, flag: 0.06 } as const;

/**
 * A studio in an agent's colour, as anodised metal shows one: the colour multiplies what the metal
 * reflects, so the bands and the depths take it, and the softboxes stay near white and still read
 * as light on metal. `color` is scaled to its brightest channel, so a deep colour keeps its hue
 * without dimming the orb.
 */
export const tintStudio = (studio: Studio, color: Rgb): Studio => {
  const peak = Math.max(...color, 1e-4);
  const tinted = (part: keyof typeof TINT): Rgb =>
    studio[part].map((value, i) => value * (1 - TINT[part] + (TINT[part] * (color[i] ?? 0)) / peak)) as unknown as Rgb;
  const lifted = (part: Rgb, depth: number): Rgb => part.map((value, i) => value + (depth * (color[i] ?? 0)) / peak) as unknown as Rgb;
  return {
    ...studio,
    sky: tinted('sky'),
    room: lifted(tinted('room'), DEPTH.room),
    flag: lifted(studio.flag, DEPTH.flag),
    warm: tinted('warm'),
    rim: tinted('rim'),
    key: tinted('key'),
    // Silver dims on a dark page to stay calm; a colour that dim turns to brown and navy.
    reflect: Math.max(studio.reflect, studioGains(false).reflect),
  };
};

const TOKENS = ['--metal-sky', '--metal-room', '--metal-warm', '--metal-flag', '--metal-rim', '--metal-key', '--background'] as const;

/**
 * Reads the studio from the document's current theme, or, given a `color-scheme`, from that
 * scheme's tokens: an orb on a surface darker than its page (the spine) is lit as on a dark page.
 */
export const readStudio = (doc: Document, colorScheme?: string): Studio => {
  const [sky, room, warm, flag, rim, key, floor] = readTokens(doc, TOKENS, colorScheme) as unknown as readonly [Rgb, Rgb, Rgb, Rgb, Rgb, Rgb, Rgb];
  return { sky, room, warm, flag, rim, key, floor, ...studioGains(isDarkPage(floor)) };
};

/** An agent's colour in linear light, from its mark palette token. */
export const readMarkColor = (doc: Document, color: string): Rgb => readTokens(doc, [`--mark-${color}`])[0] ?? [1, 1, 1];

const readTokens = (doc: Document, tokens: readonly string[], colorScheme?: string): readonly Rgb[] => {
  const probe = doc.createElement('span');
  probe.style.display = 'none';
  if (colorScheme !== undefined) probe.style.colorScheme = colorScheme;
  doc.body.appendChild(probe);
  const pixel = doc.createElement('canvas');
  pixel.width = 1;
  pixel.height = 1;
  const ctx = pixel.getContext('2d', { willReadFrequently: true });
  const read = (token: string): Rgb => {
    probe.style.color = `var(${token})`;
    const css = doc.defaultView?.getComputedStyle(probe).color ?? '#000';
    if (ctx === null) return [0, 0, 0];
    ctx.clearRect(0, 0, 1, 1);
    ctx.fillStyle = '#000';
    ctx.fillStyle = css;
    ctx.fillRect(0, 0, 1, 1);
    const [r = 0, g = 0, b = 0] = ctx.getImageData(0, 0, 1, 1).data;
    return linearOf([r, g, b]);
  };
  const colors = tokens.map(read);
  probe.remove();
  return colors;
};
