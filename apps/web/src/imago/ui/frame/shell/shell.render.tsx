import type { FocusEventHandler, MouseEventHandler, ReactNode, Ref } from 'react';
import type { Stage } from '../stage/stage';
import { Pane } from '../pane/pane';
import type { ViewportTier } from '../viewport/viewport-tier';
import { phoneMainClass, phoneShellClass } from '../phone/phone-shell-class';
import type { KeyboardFrameBox } from '../viewport/keyboard-frame';
import { columnsRowClass, desktopBezelClass, railClass, scrimClass, shellClass, stageSheetClass } from './shell-class';
import type { layoutFor } from './workspace-layout';

export type ShellRenderProps = {
  readonly stage: Stage;
  readonly workspace: ReturnType<typeof layoutFor>;
  readonly missing?: boolean;
  readonly tier: ViewportTier;
  readonly hydrated: boolean;
  readonly desktopFrame?: boolean;
  /** The page moves the desktop window itself, because macOS may refuse to (window-move.ts). */
  readonly pageMovesWindow?: boolean;
  /**
   * With the on-screen keyboard up (any tier): the visible part of the screen, which the frame
   * shrinks to (from 100dvh) so its foot sits on the keyboard. Null or omitted fills 100dvh.
   */
  readonly keyboardFrame?: KeyboardFrameBox | null;
  readonly rail: ReactNode;
  readonly banner: ReactNode;
  readonly tabBar: ReactNode;
  readonly list: ReactNode;
  readonly object: ReactNode;
  readonly chat: ReactNode;
  readonly empty: ReactNode;
  readonly palette: ReactNode;
  readonly drawer?: ReactNode;
  readonly onDismissImago?: () => void;
  readonly onRowClick?: MouseEventHandler<HTMLDivElement>;
  readonly leftHandle?: ReactNode;
  readonly imagoHandle?: ReactNode;
  readonly columnsRowRef?: Ref<HTMLDivElement>;
  readonly frameRef?: Ref<HTMLDivElement>;
  readonly onFocusCapture?: FocusEventHandler<HTMLDivElement>;
};

export function renderShell(props: ShellRenderProps): ReactNode {
  const { stage, workspace, tier, hydrated, rail, banner, tabBar, list, object, chat, empty, palette } = props;
  const phone = tier === 'phone';
  const { slots } = workspace;
  const middle = (active: boolean) => phone ? 'phone' : active ? 'sheet' : 'plain';
  const keyboard = props.keyboardFrame ?? null;
  return (
    <div
      ref={props.frameRef}
      onFocusCapture={props.onFocusCapture}
      // Above a phone the frame insets itself from the iOS app's status bar and home indicator
      // (frame-safe-area); the phone frame pads with its own phone-safe-* utilities.
      className={phone ? phoneShellClass : `${shellClass} frame-safe-area`}
      style={keyboard === null ? undefined : { top: keyboard.top, height: keyboard.height }}
      data-section={stage.section}
      data-list={workspace.list.list}
      data-list-hidden={workspace.list.listHidden}
      data-object={stage.object?.kind}
      data-imago={workspace.columns.imago}
      data-tier={tier}
      data-hydrated={hydrated ? '' : undefined}
      data-desktop-frame={props.desktopFrame ? '' : undefined}
      data-page-moves-window={props.pageMovesWindow ? '' : undefined}
      data-keyboard={keyboard === null ? undefined : ''}
    >
      {props.desktopFrame && !phone ? <div className={desktopBezelClass} data-desktop-drag="" aria-hidden="true" /> : null}
      <nav
        aria-label="Sections"
        aria-hidden={workspace.rail ? undefined : true}
        inert={!workspace.rail}
        className={workspace.rail ? `${railClass} pane-motion` : `${railClass} pane-motion overflow-clip`}
        style={{ width: workspace.railWidth }}
        data-slot="rail"
        data-desktop-drag=""
        tabIndex={-1}
      >
        {rail}
      </nav>
      <div
        className={phone ? phoneMainClass : stageSheetClass}
        data-slot="stage"
        role={phone ? 'main' : undefined}
        inert={workspace.drawer}
      >
        {banner}
        {phone ? null : tabBar}
        <div
          ref={props.columnsRowRef}
          className={columnsRowClass}
          data-columns=""
          onClick={props.onRowClick}
          data-docked-left={workspace.docked.left === null ? undefined : ''}
          data-docked-right={workspace.docked.imago === null ? undefined : ''}
        >
          {workspace.chatOverlay ? (
            <button type="button" className={scrimClass} style={{ left: slots.object.left }} data-pane-focus-owner="chat" aria-label="Dismiss Imago overlay" onClick={props.onDismissImago} />
          ) : null}
          <Pane layout={slots.list} slot="list" retain={!props.missing}>{list}</Pane>
          {props.leftHandle}
          <Pane layout={slots.object} slot="object" middle={middle(slots.object.placement === 'inline')} retain={!props.missing}>{object}</Pane>
          {props.imagoHandle}
          <Pane layout={slots.chat} slot="chat" middle={middle(workspace.columns.imago === 'ground')}>{chat}</Pane>
          <Pane layout={slots.empty} slot="empty" middle={middle(slots.empty.placement === 'inline')}>{empty}</Pane>
        </div>
      </div>
      {props.drawer}
      {palette}
    </div>
  );
}
