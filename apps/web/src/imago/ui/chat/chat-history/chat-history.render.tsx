import { PanelLeftClose, Plus, Search } from 'lucide-react';
import type { ReactNode } from 'react';
import { renderButton } from '../../components/button/button.render';
import { ObjectMenu } from '../../components/object-menu/object-menu';
import { ObjectMenuRow } from '../../components/object-menu/object-menu-row';
import { objectMenuLabel, type ObjectMenuGroups } from '../../components/object-menu/object-menu-model';
import { renderListGroup } from '../../components/list-group/list-group.render';
import { ListBody } from '../../frame/list-pane/list-body';
import { listBodyClassFor, listPaneClass } from '../../frame/list-pane/list-pane-class';
import { paneControlClass } from '../../frame/pane/pane-class';
import { renderPaneHeader } from '../../frame/pane/pane-header';
import { chatHistoryFilterClass, chatHistoryItemClass, chatHistoryNoteClass, chatHistoryRowClass, chatHistoryTimeClass, chatHistoryTitleClass } from './chat-history-class';
import type { HistoryDay } from './history-days';

/** The history's rows, or why there are none. */
export type ChatHistoryList =
  | { readonly status: 'loading' }
  | { readonly status: 'error' }
  | {
      readonly status: 'ready';
      readonly days: readonly HistoryDay[];
      /** The route has older chats than those loaded. */
      readonly hasMore: boolean;
      readonly loadingMore: boolean;
    };

export type ChatHistoryRenderProps = {
  readonly scope?: ReactNode;
  readonly list: ChatHistoryList;
  /** The chat the pane shows; null while a new chat is open. */
  readonly activeId: string | null;
  /** Void action: shows a past chat in the pane. */
  readonly selectConversation: (conversationId: string) => void;
  /** Void action: opens an empty thread. */
  readonly startNewChat: () => void;
  /** Void action: hides the history so the chat takes the frame; none on a phone, whose list is a screen. */
  readonly hide?: () => void;
  /** Ahead of the title: the phone screen's Open sidebar. */
  readonly leading?: ReactNode;
  /** Last in the head: the phone screen's Ask. */
  readonly trailing?: ReactNode;
  readonly loadMore: () => void;
  readonly retry: () => void;
  /** "Search chats": filters the loaded rows by title. */
  readonly filter: string;
  readonly onFilter: (value: string) => void;
  /** A row's time beside its title: now, 9:40, Sun, Oct 8. */
  readonly timeOf: (iso: string) => string;
  /** The list under the phone drawer's section rows: "Recent chats", with no Close sidebar. */
  readonly drawer?: boolean;
  /** A row's menu (Rename, Delete; IMX-6.5); a row with no entries draws no ⋯. */
  readonly menuFor?: (conversation: { readonly id: string; readonly title: string }) => ObjectMenuGroups;
};

/** lucide at stroke 1.5 / 16px (DEC-8); the control carries the name. */
const icon = { size: 16, strokeWidth: 1.5, 'aria-hidden': true } as const;

const renderNote = (text: string, role?: 'status' | 'alert'): ReactNode => (
  <p role={role} className={chatHistoryNoteClass}>
    {text}
  </p>
);

const renderDay = ({ label, conversations }: HistoryDay, props: ChatHistoryRenderProps): ReactNode => (
  <div key={label}>
    {renderListGroup({
      label,
      children: conversations.map((conversation) => {
        const selected = conversation.id === props.activeId;
        const row = (
          <button
            type="button"
            className={chatHistoryRowClass(selected)}
            aria-current={selected ? 'page' : undefined}
            onClick={() => props.selectConversation(conversation.id)}
          >
            <span className={chatHistoryTitleClass}>{conversation.title}</span>
            <span className={chatHistoryTimeClass}>{props.timeOf(conversation.updatedAt)}</span>
          </button>
        );
        const groups = props.menuFor?.(conversation) ?? [];
        if (groups.length === 0) return <li key={conversation.id}>{row}</li>;
        // The row opens its menu from its ⋯, right-click, long-press, Shift+F10 and the menu key.
        return (
          <ObjectMenuRow key={conversation.id} as="li" className={chatHistoryItemClass}>
            {row}
            <ObjectMenu label={objectMenuLabel(conversation.title)} groups={groups} />
          </ObjectMenuRow>
        );
      }),
    })}
  </div>
);

const renderRows = (props: ChatHistoryRenderProps): ReactNode => {
  const { list } = props;
  if (list.status === 'loading') return renderNote('Loading chats…', 'status');
  if (list.status === 'error') {
    return (
      <>
        {renderNote('Could not load chats.', 'alert')}
        {renderButton({ variant: 'ghost', onClick: props.retry, children: 'Try again' })}
      </>
    );
  }
  if (list.days.length === 0) return renderNote(props.filter.trim() === '' ? 'No chats yet.' : 'No chats match.');
  return (
    <>
      {list.days.map((day) => renderDay(day, props))}
      {list.hasMore
        ? renderButton({ variant: 'ghost', onClick: props.loadMore, disabled: list.loadingMore, children: 'Show older chats' })
        : null}
    </>
  );
};

/**
 * The chat's own list: the current agent's past chats, filed under the day
 * they were last active. A row switches the one chat beside every stage
 * rather than navigating, so it is a button and the open chat marks itself
 * current. Like every left pane it collapses with Close sidebar (SPEC v3.2); in the phone drawer,
 * on the Chat row, it is "Recent chats" and the drawer closes instead.
 */
export function renderChatHistory(props: ChatHistoryRenderProps): ReactNode {
  const drawer = props.drawer === true;
  return (
    <section className={listPaneClass(drawer ? 'drawer' : 'list')} aria-label="Chat history">
      {renderPaneHeader({
        title: drawer ? 'Recent chats' : 'Chats',
        drawer,
        leading: props.leading,
        scope: props.scope,
        actions: (
          <>
            <button type="button" aria-label="New chat" className={paneControlClass} onClick={props.startNewChat}>
              <Plus {...icon} />
            </button>
            {drawer || props.hide === undefined ? null : (
              <button type="button" aria-label="Close sidebar" title="Close sidebar" className={paneControlClass} onClick={props.hide}>
                <PanelLeftClose {...icon} />
              </button>
            )}
            {props.trailing}
          </>
        ),
      })}
      <ListBody className={listBodyClassFor(drawer ? 'drawer' : 'list')}>
        <label className={chatHistoryFilterClass}>
          <Search {...icon} />
          <input
            aria-label="Search chats"
            placeholder="Search chats"
            value={props.filter}
            onChange={(event) => props.onFilter(event.target.value)}
            className="min-w-0 flex-1 border-0 bg-transparent text-sm text-ink outline-none"
          />
        </label>
        {renderRows(props)}
      </ListBody>
    </section>
  );
}
