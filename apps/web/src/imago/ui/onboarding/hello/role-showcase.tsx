'use client';

import { useEffect, useState, type ReactNode } from 'react';
import { ImagoOrb } from '../../metal/imago-orb/imago-orb';
import { ROLES } from './hello-content';
import { roleClass, roleLineClass, roleOrbsClass, rolePanelClass, rolesClass, roleTitleClass, roleUseClass, roleUsesClass, showcaseClass } from './hello-class';

export const ROLE_MS = 3500;

const reducedMotion = (): boolean => window.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true;

/**
 * What Imago can be: a role at a time, each with an orb in its own colour. It moves on by
 * itself until the person does anything (`paused`, or a role picked), and not at all with
 * reduced motion on. Hidden from nobody: the roles are ordinary buttons.
 */
export function RoleShowcase({ paused }: { readonly paused: boolean }): ReactNode {
  const [index, setIndex] = useState(0);
  const [picked, setPicked] = useState(false);
  const still = paused || picked;
  useEffect(() => {
    if (still || reducedMotion()) return;
    const timer = window.setInterval(() => setIndex((current) => (current + 1) % ROLES.length), ROLE_MS);
    return () => window.clearInterval(timer);
  }, [still]);
  const role = ROLES[index] ?? ROLES[0]!;
  return (
    <section aria-label="What Imago can be" className={showcaseClass} onFocusCapture={() => setPicked(true)} data-hello-showcase="">
      <div className={rolesClass}>
        {ROLES.map(({ tab }, at) => (
          <button
            key={tab}
            type="button"
            aria-pressed={at === index}
            className={roleClass(at === index)}
            onClick={() => {
              setPicked(true);
              setIndex(at);
            }}
          >
            {tab}
          </button>
        ))}
      </div>
      <div className={rolePanelClass}>
        <div className={roleOrbsClass} aria-hidden="true">
          {/* Keyed by place, so one orb changes colour rather than being replaced. */}
          {role.colors.map((color, at) => <ImagoOrb key={at} size={role.colors.length > 1 ? 'team' : 'hero'} live color={color} mood="idle" />)}
        </div>
        <h3 className={roleTitleClass}>{role.title}</h3>
        <p className={roleLineClass}>{role.line}</p>
        <ul className={roleUsesClass} aria-label="Works with">
          {role.uses.map((use) => <li key={use} className={roleUseClass}>{use}</li>)}
        </ul>
      </div>
    </section>
  );
}
