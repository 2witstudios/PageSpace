import type { ReactNode } from 'react';
import type { SlotLayout, WorkspaceSlot } from '../shell/workspace-layout';
import { floatingSheetClass, paneClass } from './pane-class';
import { Shown } from './shown';

/** The outgoing pane is painted while inert, so its controls immediately leave tab order. */
export function renderPane({ layout, slot, raised, middle, floating, content }: {
  readonly layout: SlotLayout;
  readonly slot: WorkspaceSlot;
  readonly raised: boolean;
  readonly middle?: boolean;
  readonly floating?: 'open' | 'closing';
  readonly content: ReactNode;
}): ReactNode {
  return (
    <div
      className={paneClass(raised, floating)}
      data-slot={slot}
      data-placement={layout.placement}
      data-pane-overlay={raised ? '' : undefined}
      style={{ left: layout.left, right: layout.right }}
      inert={!layout.interactive}
      aria-hidden={layout.interactive ? undefined : true}
      tabIndex={-1}
    >
      <Shown when={layout.placement !== 'hidden'}>
        {middle ? <div className={floating === undefined ? 'contents' : floatingSheetClass}>{content}</div> : content}
      </Shown>
    </div>
  );
}
