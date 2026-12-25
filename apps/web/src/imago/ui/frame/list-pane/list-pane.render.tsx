import type { ReactNode } from 'react';
import { renderPaneHeader } from '../pane/pane-header';
import { ListBody } from './list-body';
import { listBodyClassFor, listPaneClass, type PaneVariant } from './list-pane-class';

export type ListPaneRenderProps = {
  /** `list` is the 300px stage-2 pane; `tree` the 260px one beside an object or a nav; `drawer` the phone drawer's list. */
  readonly variant: PaneVariant;
  readonly title: string;
  /** Ahead of the title: the phone screen's Open sidebar. */
  readonly leading?: ReactNode;
  /** After the section's actions: the phone screen's Ask. */
  readonly trailing?: ReactNode;
  /** The section's own head actions (Files' New page), ahead of Close sidebar. */
  readonly actions?: ReactNode;
  /** Close sidebar: the left pane collapses, it never closes with × (SPEC v3.2). */
  readonly close: ReactNode;
  /** The section's scope switch beside the title, when the section has one. */
  readonly scope?: ReactNode;
  readonly children: ReactNode;
};

/**
 * A section's left pane: its 48px head (title, actions, Close sidebar) and a scrolling body. As a
 * phone screen its head also carries Open sidebar and Ask; in the drawer it has neither, nor Close
 * sidebar.
 */
export function renderListPane(props: ListPaneRenderProps): ReactNode {
  const { variant, title, leading = null, trailing = null, actions = null, close, scope = null, children } = props;
  return (
    <section className={listPaneClass(variant)} aria-label={title}>
      {renderPaneHeader({
        title,
        scope,
        leading,
        drawer: variant === 'drawer',
        actions: (
          <span className="flex flex-none items-center gap-1">
            {actions}
            {variant === 'drawer' ? null : close}
            {trailing}
          </span>
        ),
      })}
      <ListBody className={listBodyClassFor(variant)}>{children}</ListBody>
    </section>
  );
}
