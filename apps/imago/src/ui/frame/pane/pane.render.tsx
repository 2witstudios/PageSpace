import type { ReactNode } from 'react';
import type { SlotLayout, WorkspaceSlot } from '../shell/workspace-layout';
import { paneClass } from './pane-class';

/** The outgoing pane is painted while inert, so its controls immediately leave tab order. */
export function renderPane({ layout, slot, raised, content }: {
  readonly layout: SlotLayout;
  readonly slot: WorkspaceSlot;
  readonly raised: boolean;
  readonly content: ReactNode;
}): ReactNode {
  return (
    <div
      className={paneClass(raised)}
      data-slot={slot}
      data-placement={layout.placement}
      style={{ left: layout.left, right: layout.right }}
      inert={!layout.interactive}
      aria-hidden={layout.interactive ? undefined : true}
      tabIndex={-1}
    >
      {content}
    </div>
  );
}
