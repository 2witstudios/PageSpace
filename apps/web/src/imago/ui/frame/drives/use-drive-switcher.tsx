'use client';

import { useState, type ReactNode } from 'react';
import DriveSwitcherDialog from '@/imago/retained/components/layout/navbar/DriveSwitcherDialog';

export type DriveSwitcher = {
  readonly open: boolean;
  /** Void action: the drive tile was pressed. */
  readonly toggle: () => void;
  /** apps/web's dialog, mounted on the first opening and kept for its close animation. */
  readonly dialog: ReactNode;
};

/**
 * apps/web's DriveSwitcherDialog behind a drive tile (the spine's, the phone drawer's). It mounts
 * on the first opening, so a frame that never opens it pays for none of its stores.
 */
export function useDriveSwitcher(): DriveSwitcher {
  const [open, setOpen] = useState(false);
  const [opened, setOpened] = useState(false);
  return {
    open,
    toggle: () => {
      setOpened(true);
      setOpen((was) => !was);
    },
    dialog: opened ? <DriveSwitcherDialog open={open} onOpenChange={setOpen} /> : null,
  };
}
