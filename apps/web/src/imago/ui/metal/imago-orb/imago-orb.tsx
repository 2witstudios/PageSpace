'use client';

import { useEffect, useRef, useState, type ReactNode } from 'react';
import { getMetalEngine, type OrbMode } from '../metal-engine';
import { renderImagoOrb } from './imago-orb.render';
import type { MetalMood } from '../metal-mood';
import type { OrbSize, OrbSurface, OrbTint } from './imago-orb-class';

export type ImagoOrbProps = {
  readonly size: OrbSize;
  /**
   * Live where Imago is present (the chat head, the empty chat, the thinking glyph, the Ask
   * buttons): it moves with Imago's mood. Still everywhere else, alive for a moment on hover.
   */
  readonly live?: boolean;
  readonly label?: string;
  readonly className?: string;
  /** A surface darker than the page (the spine): lit as on a dark page, so its rim reads bright. */
  readonly surface?: OrbSurface;
  /** The metal's colour: Imago's silver when omitted; nothing is drawn while an agent's is `pending`. */
  readonly color?: OrbTint;
  /** A live orb's own mood, from the chat it is shown in; the mood of Imago's own chat when omitted. */
  readonly mood?: MetalMood;
};

/** Imago, drawn as its liquid-metal orb wherever it shows up. Any other agent is an AgentOrb. */
export function ImagoOrb({ size, live = false, label, className, surface, color = 'silver', mood }: ImagoOrbProps): ReactNode {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [fallback, setFallback] = useState(false);
  const mode: OrbMode = live ? 'live' : 'still';
  useEffect(() => {
    const element = canvas.current;
    const engine = getMetalEngine();
    if (element === null || color === 'pending') return;
    if (engine === null) {
      setFallback(true);
      return;
    }
    return engine.register(element, mode, setFallback);
  }, [mode, color]);
  useEffect(() => {
    if (canvas.current !== null) getMetalEngine()?.setMood(canvas.current, mood ?? null);
  }, [mode, color, mood]);
  return renderImagoOrb({ size, fallback, label, className, surface, color, canvasRef: canvas });
}
