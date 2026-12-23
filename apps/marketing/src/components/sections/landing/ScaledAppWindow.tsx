"use client";

import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { appWindowScale } from "./app-window-scale";

/**
 * Keeps the hero app window whole on every screen: laid out at a design width,
 * then scaled down to the box landing.css reserves for it, so a 13" laptop and a
 * tablet both show the full product rather than a window cut off at the chat. On
 * a phone it is left alone and takes Imago's own phone layout. The CSS
 * reservation means the server HTML already has the final height; this component
 * only adds the scale.
 */
export function ScaledAppWindow({ children }: { children: ReactNode }) {
  const outerRef = useRef<HTMLDivElement>(null);
  const [fit, setFit] = useState<ReturnType<typeof appWindowScale>>(null);

  useEffect(() => {
    const outer = outerRef.current;
    if (!outer) return;
    const observer = new ResizeObserver(() => {
      setFit(appWindowScale({ viewport: window.innerWidth, available: outer.clientWidth }));
    });
    observer.observe(outer);
    return () => observer.disconnect();
  }, []);

  return (
    <div ref={outerRef} className="appwin-outer" data-fitted={fit ? true : undefined}>
      <div
        className="appwin-inner"
        style={fit ? ({ width: fit.designWidth, "--fit": fit.scale } as CSSProperties) : undefined}
      >
        {children}
      </div>
    </div>
  );
}
