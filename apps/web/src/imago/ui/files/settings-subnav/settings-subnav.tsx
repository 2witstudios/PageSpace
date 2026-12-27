'use client';

import { useEffect, useRef, useState, type ReactNode } from 'react';
import { ChevronLeft, ChevronRight, PanelLeftClose, PanelLeftOpen } from 'lucide-react';
import { paneHeaderClass } from '@/imago/ui/frame/pane/pane-class';
import { headControlClass } from '@/imago/ui/frame/controls/controls-class';
import { usePhone } from '@/imago/ui/frame/viewport/use-viewport-tier';
import { useSettingsSubnavStore } from './settings-subnav-store';

/** One category row of a settings sub-nav: the key it selects, its title and its one-line copy. */
export type SettingsSubnavItem<Key extends string> = {
  readonly key: Key;
  readonly title: string;
  readonly description: string;
};

export type SettingsSubnavProps<Key extends string> = {
  /** The nav's accessible name: "Agent settings", "Canvas settings"… */
  readonly navLabel: string;
  /** The text in the nav's 48px head, and in the area head once the nav is collapsed. */
  readonly heading: string;
  readonly items: readonly SettingsSubnavItem<Key>[];
  readonly selected: Key;
  readonly onSelect: (key: Key) => void;
  /** The address already names a category, so a phone opens on its form instead of the list. */
  readonly linked?: boolean;
  /** The selected category's form, drawn to the right of the nav. */
  readonly children: ReactNode;
};

const rowClass = (current: boolean): string =>
  `flex w-full cursor-pointer flex-col gap-1 rounded-md border-0 px-2.5 py-2 text-left text-sm ${
    current ? 'bg-accent-soft text-accent-deep' : 'bg-transparent text-ink hover:bg-fill'
  }`;

const phoneRowClass =
  'flex w-full flex-none cursor-pointer items-center gap-3 rounded-md border-0 bg-transparent px-2 py-3 text-left text-base text-ink hover:bg-fill';

/**
 * The shared in-middle settings sub-nav (IMC-3.12): a persistent category nav on the left and the
 * selected category's form on the right. "Close settings menu" collapses the nav to a "Show
 * settings menu" button at the start of the area head; that state lives in the settings sub-nav
 * store, so every settings area (agent, canvas) opens and closes together.
 *
 * A phone shows one of the two at a time: the full-width list, then the picked form with a way back.
 * The form keeps one place in the tree at every width and behind the list, so turning the phone,
 * resizing the window or going back never remounts it and drops unsaved edits.
 */
export function SettingsSubnav<Key extends string>({
  navLabel,
  heading,
  items,
  selected,
  onSelect,
  linked = false,
  children,
}: SettingsSubnavProps<Key>) {
  const phone = usePhone();
  const open = useSettingsSubnavStore((state) => state.open);
  const setOpen = useSettingsSubnavStore((state) => state.setOpen);
  // Whether a phone shows the list. A wider window shows the form anyway, so narrowing it keeps the form.
  const [listed, setListed] = useState(phone && !linked);
  const back = useRef<HTMLButtonElement>(null);
  const selectedRow = useRef<HTMLButtonElement>(null);
  // On a phone the control just pressed is gone from the screen, so focus moves to its counterpart.
  const pressed = useRef(false);
  useEffect(() => {
    if (!pressed.current) return;
    pressed.current = false;
    (listed ? selectedRow : back).current?.focus();
  }, [listed]);

  const navShown = phone ? listed : open;
  const formHidden = phone && listed;
  const pick = (key: Key): void => {
    pressed.current = phone;
    setListed(false);
    onSelect(key);
  };
  const showNav = (): void => {
    if (!phone) return setOpen(true);
    pressed.current = true;
    setListed(true);
  };
  // Using the form (only possible while it shows) makes it what a phone comes back to.
  const keepForm = (): void => setListed(false);
  const BackIcon = phone ? ChevronLeft : PanelLeftOpen;

  return (
    <div className="flex h-full min-h-0 min-w-0 flex-1">
      {navShown && (
        <nav
          aria-label={navLabel}
          className={phone ? 'flex min-h-0 min-w-0 flex-1 flex-col' : 'flex min-h-0 w-settings-nav flex-none flex-col border-r border-hairline'}
        >
          {!phone && (
            <div className={paneHeaderClass}>
              <span className="min-w-0 flex-1 truncate text-sm font-semibold text-ink">{heading}</span>
              <button
                type="button"
                aria-label="Close settings menu"
                title="Close settings menu"
                onClick={() => setOpen(false)}
                className={headControlClass}
              >
                <PanelLeftClose className="h-4 w-4" aria-hidden="true" />
              </button>
            </div>
          )}
          <div className="flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto p-2">
            {items.map((item) => {
              const current = item.key === selected;
              return (
                <button
                  key={item.key}
                  ref={current ? selectedRow : undefined}
                  type="button"
                  aria-current={current && !phone ? 'page' : undefined}
                  onClick={() => pick(item.key)}
                  className={phone ? phoneRowClass : rowClass(current)}
                >
                  {phone ? (
                    <>
                      <span className="flex min-w-0 flex-1 flex-col gap-1">
                        <span className="font-medium">{item.title}</span>
                        <span className="text-sm text-ink-muted">{item.description}</span>
                      </span>
                      <ChevronRight className="h-4 w-4 flex-none text-ink-muted" aria-hidden="true" />
                    </>
                  ) : (
                    <>
                      <span className="font-medium">{item.title}</span>
                      <span className="text-xs text-ink-muted">{item.description}</span>
                    </>
                  )}
                </button>
              );
            })}
          </div>
        </nav>
      )}
      <div className={formHidden ? 'hidden' : 'flex min-h-0 min-w-0 flex-1 flex-col'}>
        {!navShown && (
          <div className={paneHeaderClass}>
            <button
              ref={back}
              type="button"
              aria-label="Show settings menu"
              title="Show settings menu"
              onClick={showNav}
              className={headControlClass}
            >
              <BackIcon className="h-4 w-4" aria-hidden="true" />
            </button>
            <span className="min-w-0 flex-1 truncate text-sm font-semibold text-ink phone:text-base">{heading}</span>
          </div>
        )}
        <div className="min-h-0 flex-1 overflow-y-auto" onFocusCapture={keepForm} onClickCapture={keepForm}>
          {children}
        </div>
      </div>
    </div>
  );
}
