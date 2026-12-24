'use client';

import type { ReactNode } from 'react';
import { CloseSidebar } from '../controls/controls';
import type { HideableSection } from '../stage/stage';
import type { PaneVariant } from './list-pane-class';
import { renderListPane } from './list-pane.render';

export type ListPaneProps = {
  readonly section: HideableSection;
  readonly variant: PaneVariant;
  readonly title: string;
  /** The phone screen's Open sidebar, ahead of the title. */
  readonly leading?: ReactNode;
  /** The phone screen's Ask, last in the head. */
  readonly trailing?: ReactNode;
  /** The section's own head actions, ahead of Close sidebar. */
  readonly actions?: ReactNode;
  /** The section's scope switch beside the title. */
  readonly scope?: ReactNode;
  readonly children?: ReactNode;
};

/** Binds the pane's Close sidebar to the store: hiding is per section, never a route. */
export function ListPane({ section, variant, title, leading = null, trailing = null, actions = null, scope = null, children = null }: ListPaneProps) {
  return renderListPane({ variant, title, leading, trailing, actions, scope, close: <CloseSidebar section={section} />, children });
}
