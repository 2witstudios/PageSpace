import type { ReactNode } from 'react';
import type { Stage } from '../stage/stage';
import { phoneMainClass, phoneShellClass } from './phone-shell-class';

export type PhoneShellRenderProps = {
  readonly stage: Stage;
  readonly hydrated: boolean;
  /** The one screen in view: the Files tree, a page, a list or Imago. */
  readonly screen: ReactNode;
  /** The left drawer of sections, drawn over the screen while it is open. */
  readonly drawer: ReactNode;
  readonly palette: ReactNode;
};

/**
 * The phone frame: one column to the bottom edge, no spine, no tab bar and no bottom bar. The
 * shell hands it the screen the URL names; each screen's head opens the drawer, which holds the
 * sections. The other columns are not mounted.
 */
export function renderPhoneShell({ stage, hydrated, screen, drawer, palette }: PhoneShellRenderProps): ReactNode {
  return (
    <div
      className={phoneShellClass}
      data-tier="phone"
      data-section={stage.section}
      data-object={stage.object?.kind}
      data-hydrated={hydrated ? '' : undefined}
    >
      <main className={phoneMainClass}>{screen}</main>
      {drawer}
      {palette}
    </div>
  );
}
