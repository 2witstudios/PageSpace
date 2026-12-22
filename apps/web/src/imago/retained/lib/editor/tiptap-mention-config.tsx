import { ReactRenderer } from '@tiptap/react';
import { useDriveStore } from '@/imago/retained/hooks/useDrive';
import { MentionSuggestion, PageMentionData } from '@/imago/retained/types/mentions';
import tippy, { Instance } from 'tippy.js';
import React, { forwardRef, useEffect, useImperativeHandle, useState } from 'react';
import { fetchWithAuth } from '@/imago/retained/lib/auth/auth-fetch';
import { cn } from '@/imago/retained/lib/utils';
import { Tabs, TabsList, TabsTrigger } from '@/imago/retained/components/ui/tabs';
import { TAB_TYPES, type TabType } from '@/imago/retained/components/mentions/MentionPicker';
import { PageMentionNode, getMentionAttrs } from '@pagespace/editor/page-mention-node';

interface SuggestionListRef {
  onKeyDown: (props: { event: KeyboardEvent }) => boolean;
}


interface TiptapSuggestionListProps {
  items: MentionSuggestion[];
  command: (item: MentionSuggestion) => void;
}

const TiptapSuggestionList = forwardRef<SuggestionListRef, TiptapSuggestionListProps>(function TiptapSuggestionList(props, ref) {
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [activeTab, setActiveTab] = useState<TabType>('all');

  const items = props.items.filter(item => TAB_TYPES[activeTab].includes(item.type));

  useEffect(() => setSelectedIndex(0), [props.items, activeTab]);

  useImperativeHandle(ref, () => ({
    onKeyDown: ({ event }: { event: KeyboardEvent }) => {
      if (items.length === 0) return false;

      if (event.key === 'ArrowUp') {
        event.preventDefault();
        event.stopPropagation();
        setSelectedIndex((i) => (i + items.length - 1) % items.length);
        return true;
      }
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        event.stopPropagation();
        setSelectedIndex((i) => (i + 1) % items.length);
        return true;
      }
      if (event.key === 'Enter' || event.key === 'Tab') {
        event.preventDefault();
        event.stopPropagation();
        const item = items[selectedIndex];
        if (item) props.command(item);
        return true;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        return false;
      }

      return false;
    },
  }));

  return (
    <div data-retained-picker="editor-mention" className="bg-popover border border-border rounded-md shadow-md overflow-hidden min-w-64 max-w-sm">
      <Tabs
        value={activeTab}
        onValueChange={(v) => { setActiveTab(v as TabType); setSelectedIndex(0); }}
      >
        <TabsList className="w-full grid grid-cols-4 h-auto p-1 bg-muted/30">
          <TabsTrigger value="all" className="text-xs">All</TabsTrigger>
          <TabsTrigger value="people" className="text-xs">People</TabsTrigger>
          <TabsTrigger value="pages" className="text-xs">Pages</TabsTrigger>
          <TabsTrigger value="groups" className="text-xs">Groups</TabsTrigger>
        </TabsList>
      </Tabs>
      <div className="max-h-64 overflow-y-auto overscroll-contain">
        {items.length === 0 ? (
          <div className="p-3 text-sm text-muted-foreground">No results found</div>
        ) : (
          <ul role="listbox">
            {items.map((item, index) => {
              const isGroup = item.type === 'everyone' || item.type === 'role';
              return (
                <li
                  key={`${item.id}-${index}`}
                  role="option"
                  aria-selected={index === selectedIndex}
                  onClick={() => props.command(item)}
                  onMouseEnter={() => setSelectedIndex(index)}
                  className={cn(
                    'px-3 py-2 cursor-pointer flex items-center gap-2',
                    'hover:bg-muted/50 transition-colors',
                    index === selectedIndex && 'bg-muted/50',
                  )}
                >
                  {isGroup && (
                    <span className="text-xs font-bold text-white bg-indigo-500 rounded px-1 py-0.5 shrink-0">
                      @
                    </span>
                  )}
                  <span className={cn(
                    'text-sm font-medium',
                    isGroup ? 'text-indigo-600 dark:text-indigo-400' : 'text-foreground',
                  )}>
                    {item.label}
                  </span>
                  {!isGroup && (
                    <span className="text-xs text-muted-foreground ml-auto">{item.type}</span>
                  )}
                  {item.description && (
                    <span className="text-xs text-muted-foreground truncate">{item.description}</span>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </div>
  );
});

/**
 * Where a click on a page mention goes, in the editor's node view.
 *
 * With a driveId, the direct dashboard URL. Without one — the AI-authored shape
 * carries `data-page-id` and nothing else — the `/p/{pageId}` resolver, which
 * exists precisely so "mentions [can] link directly to a page ID without
 * knowing the driveId" (`app/p/[pageId]/page.tsx`). Null when there is no id,
 * so the chip simply does not navigate, rather than following the bare
 * `/dashboard/` this used to fall back to, which landed on the dashboard root
 * instead of the mentioned page.
 *
 * Deliberately NOT used by `renderHTML`. That output is stored and published,
 * and `neutralizeDashboardLinks` (`packages/lib/src/publish/`) makes a mention
 * inert on a published page by rewriting hrefs that start with `/dashboard/`.
 * A `/p/{pageId}` href would slip past it and publish as a live link into an
 * auth-gated route, so stored HTML gets the dashboard href or no href at all.
 */
function pageMentionNavigationHref(id: string, driveId: string | null): string | null {
  if (!id) {
    return null;
  }
  return driveId ? `/dashboard/${driveId}/${id}` : `/p/${id}`;
}

function dispatchInternalNavigation(href: string): void {
  const event = new CustomEvent('pagespace:navigate', {
    detail: { href },
    bubbles: true,
    cancelable: true
  });
  document.dispatchEvent(event);
}

/**
 * The client's `pageMention`: `PageMentionNode`'s frozen schema plus the node
 * view (DOM click/navigation chip) and the suggestion picker (tippy/React
 * fetch against `/api/mentions/search`). Neither addition is schema-affecting
 * — `addNodeView` and the `suggestion` option don't touch `NodeSpec` — but
 * both need `document`/React/fetch, which is why they stay out of the
 * Node-safe `page-mention-node.ts`.
 */
const PageMentionWithView = PageMentionNode.extend({
  addNodeView() {
    return ({ node }: { node: { attrs: { [key: string]: unknown } } }) => {
      const { mentionType, id, label, driveId } = getMentionAttrs(node.attrs);
      const isGroup = mentionType === 'everyone' || mentionType === 'role';

      if (isGroup) {
        const dom = document.createElement('span');
        dom.className = 'mention mention--group';
        dom.contentEditable = 'false';
        dom.setAttribute('data-mention-type', mentionType);
        if (mentionType === 'role') dom.setAttribute('data-role-id', id);
        if (driveId) dom.setAttribute('data-drive-id', driveId);
        dom.textContent = `@${label}`;
        dom.addEventListener('mousedown', (event) => { event.preventDefault(); });
        return { dom, contentDOM: null };
      }

      // A user mention has no page to navigate to. It used to build
      // `/dashboard/{driveId}/{userId}`, which resolves to nothing — match
      // renderHTML and emit an inert chip carrying `data-user-id`.
      if (mentionType === 'user') {
        const dom = document.createElement('a');
        dom.className = 'mention';
        dom.contentEditable = 'false';
        dom.setAttribute('data-mention-type', 'user');
        dom.setAttribute('data-user-id', id);
        if (driveId) dom.setAttribute('data-drive-id', driveId);
        dom.textContent = `@${label}`;
        dom.addEventListener('mousedown', (event) => { event.preventDefault(); });
        return { dom, contentDOM: null };
      }

      const dom = document.createElement('a');
      const href = pageMentionNavigationHref(id, driveId);

      // NO target="_blank" - stays in WebView on Capacitor
      if (href) dom.href = href;
      dom.rel = 'noopener noreferrer nofollow';
      dom.className = 'mention';
      dom.contentEditable = 'false';
      dom.setAttribute('data-mention-type', 'page');
      dom.setAttribute('data-page-id', id);
      dom.textContent = `@${label}`;

      if (href) {
        dom.addEventListener('click', (event) => {
          event.preventDefault();
          event.stopPropagation();
          dispatchInternalNavigation(href);
        });
      }
      dom.addEventListener('mousedown', (event) => { event.preventDefault(); });

      return { dom, contentDOM: null };
    };
  },
});

export const PageMention = PageMentionWithView.configure({
  suggestion: {
    allowSpaces: true,
    items: async ({ query }) => {
      const { currentDriveId } = useDriveStore.getState();
      if (!currentDriveId) return [];

      const types = ['page', 'user', 'everyone', 'role'].join(',');
      const url = `/api/mentions/search?q=${encodeURIComponent(query)}&driveId=${encodeURIComponent(currentDriveId)}&types=${types}`;
      const response = await fetchWithAuth(url);
      const suggestions: MentionSuggestion[] = await response.json();
      return suggestions;
    },
    render: () => {
      let component: ReactRenderer<SuggestionListRef> | null = null;
      let popup: Instance | null = null;

      return {
        onStart: (props) => {
          const portalRoot = document.getElementById('retained-portals');
          if (!portalRoot) return;
          component = new ReactRenderer(TiptapSuggestionList, {
            props: {
              items: props.items,
              command: (item: MentionSuggestion) => {
                const { drives } = useDriveStore.getState();
                const isGroup = item.type === 'everyone' || item.type === 'role';
                const itemDriveId = isGroup
                  ? (item.data as { driveId: string }).driveId
                  : (item.data as PageMentionData).driveId;
                const drive = drives.find(d => d.id === itemDriveId);
                const { editor, range } = props;
                editor
                  .chain()
                  .focus()
                  .deleteRange(range)
                  .insertContent([
                    {
                      type: 'pageMention',
                      attrs: {
                        id: item.id,
                        label: item.label,
                        driveId: itemDriveId,
                        driveSlug: drive?.slug || '',
                        mentionType: item.type,
                      },
                    },
                    { type: 'text', text: '\u00A0' },
                  ])
                  .run();
              },
            },
            editor: props.editor,
          });

          if (!props.clientRect) return;
          const rect = props.clientRect();
          if (!rect) return;

          popup = tippy(portalRoot, {
            getReferenceClientRect: () => rect,
            appendTo: () => portalRoot,
            content: component.element,
            showOnCreate: true,
            interactive: true,
            trigger: 'manual',
            placement: 'bottom-start',
          }) as Instance;
        },
        onUpdate(props) {
          const portalRoot = document.getElementById('retained-portals');
          if (!component || !portalRoot) return;
          component.updateProps({
            items: props.items,
            command: (item: MentionSuggestion) => {
              const { drives } = useDriveStore.getState();
              const isGroup = item.type === 'everyone' || item.type === 'role';
              const itemDriveId = isGroup
                ? (item.data as { driveId: string }).driveId
                : (item.data as PageMentionData).driveId;
              const drive = drives.find(d => d.id === itemDriveId);
              const { editor, range } = props;
              editor
                .chain()
                .focus()
                .deleteRange(range)
                .insertContent([
                  {
                    type: 'pageMention',
                    attrs: {
                      id: item.id,
                      label: item.label,
                      driveId: itemDriveId,
                      driveSlug: drive?.slug || '',
                      mentionType: item.type,
                    },
                  },
                  { type: 'text', text: '\u00A0' },
                ])
                .run();
            },
          });

          const rect = props.clientRect ? props.clientRect() : null;
          if (!popup && rect) {
            popup = tippy(portalRoot, {
              getReferenceClientRect: () => rect,
              appendTo: () => portalRoot,
              content: component.element,
              showOnCreate: true,
              interactive: true,
              trigger: 'manual',
              placement: 'bottom-start',
            }) as Instance;
          } else if (popup && rect) {
            popup.setProps({ getReferenceClientRect: () => rect });
          }
        },
        onKeyDown(props) {
          if (props.event.key === 'Escape') {
            popup?.hide();
            return true;
          }
          return component?.ref?.onKeyDown(props) || false;
        },
        onExit() {
          popup?.destroy();
          component?.destroy();
        },
      };
    },
  },
});