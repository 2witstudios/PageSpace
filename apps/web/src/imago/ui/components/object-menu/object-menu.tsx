'use client';

import { Fragment, useRef, type ButtonHTMLAttributes, type ReactElement, type ReactNode, type Ref } from 'react';
import Link from '@/imago/routing/link';
import * as RadixMenu from '@radix-ui/react-dropdown-menu';
import { renderIcon } from '../icon/icon.render';
import { popoverContentClass } from '../popover/popover-class';
import { objectMenuIconClass, objectMenuItemClass, objectMenuSeparatorClass, objectMenuTriggerClass } from './object-menu-class';
import { nonEmptyGroups, type ObjectMenuEntry, type ObjectMenuGroups } from './object-menu-model';
import { useRowMenuState } from './object-menu-row';

export type ObjectMenuTriggerProps = Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'children' | 'type'> & {
  /** Its accessible name: "Actions for <name>". */
  readonly label: string;
  readonly ref?: Ref<HTMLButtonElement>;
};

/** A row's ⋯: shown on hover and focus, always on touch. Radix hands it its open state and handlers. */
export function ObjectMenuTrigger({ label, ref, ...button }: ObjectMenuTriggerProps) {
  return (
    <button ref={ref} type="button" className={objectMenuTriggerClass} aria-label={label} title={label} {...button}>
      {renderIcon({ name: 'more', size: 15 })}
    </button>
  );
}

export type ObjectMenuProps = {
  /** The menu's accessible name, and its ⋯'s: "Actions for <name>". */
  readonly label: string;
  readonly groups: ObjectMenuGroups;
  /** Controlled open state; without it the menu takes its row's (ObjectMenuRow) or its own. */
  readonly open?: boolean;
  readonly onOpenChange?: (open: boolean) => void;
  /** The control that opens it, when not the ⋯: one button element. */
  readonly trigger?: ReactElement;
  readonly align?: 'start' | 'center' | 'end';
};

const entryContent = (entry: ObjectMenuEntry): ReactNode => (
  <>
    {entry.icon === undefined ? null : renderIcon({ name: entry.icon, size: 15, className: objectMenuIconClass })}
    <span className="min-w-0 flex-1 truncate">{entry.label}</span>
  </>
);

/**
 * One object's menu (a drive, a channel, a conversation, a tab) on Radix's dropdown: arrow keys,
 * Home and End and typeahead move through it, Enter chooses, Escape closes and hands focus back.
 * An action runs once the menu has closed, so a dialog it opens takes focus cleanly. Inside an
 * ObjectMenuRow it also opens from the row's right-click, long-press, Shift+F10 and menu key.
 */
export function ObjectMenu({ label, groups, open, onOpenChange, trigger, align = 'end' }: ObjectMenuProps) {
  const row = useRowMenuState();
  const isOpen = open ?? row.open;
  const setOpen = onOpenChange ?? row.setOpen;
  const afterClose = useRef<(() => void) | null>(null);

  const item = (entry: ObjectMenuEntry): ReactNode => {
    if (entry.kind === 'link') {
      return (
        <RadixMenu.Item key={entry.key} asChild className={objectMenuItemClass(false)}>
          <Link
            href={entry.href}
            prefetch={false}
            target={entry.newTab ? '_blank' : undefined}
            rel={entry.newTab ? 'noopener noreferrer' : undefined}
          >
            {entryContent(entry)}
          </Link>
        </RadixMenu.Item>
      );
    }
    return (
      <RadixMenu.Item
        key={entry.key}
        className={objectMenuItemClass(entry.danger === true)}
        disabled={entry.disabled}
        onSelect={() => {
          afterClose.current = entry.onSelect;
        }}
      >
        {entryContent(entry)}
      </RadixMenu.Item>
    );
  };

  return (
    <RadixMenu.Root open={isOpen} onOpenChange={setOpen}>
      <RadixMenu.Trigger asChild>{trigger ?? <ObjectMenuTrigger label={label} />}</RadixMenu.Trigger>
      <RadixMenu.Portal>
        <RadixMenu.Content
          aria-label={label}
          aria-labelledby={undefined}
          align={align}
          sideOffset={4}
          collisionPadding={8}
          className={popoverContentClass('menu')}
          onCloseAutoFocus={(event) => {
            const run = afterClose.current;
            afterClose.current = null;
            if (run === null) return;
            // A dialog the action opens takes focus; handing it back to the ⋯ first only flashes a ring.
            event.preventDefault();
            run();
          }}
        >
          {nonEmptyGroups(groups).map((group, index) => (
            <Fragment key={group[0]?.key ?? index}>
              {index === 0 ? null : <RadixMenu.Separator className={objectMenuSeparatorClass} />}
              {group.map(item)}
            </Fragment>
          ))}
        </RadixMenu.Content>
      </RadixMenu.Portal>
    </RadixMenu.Root>
  );
}
