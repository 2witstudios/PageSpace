'use client';

import { Folder } from 'lucide-react';
import { ImagoOrb } from '@/imago/ui/metal/imago-orb/imago-orb';

import {
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from '@/imago/retained/components/ui/command';
import { useDriveStore } from '@/hooks/useDrive';
import { useTouchDevice } from '@/hooks/useTouchDevice';

/**
 * Picks a drive to create something in — the step "New session" and "New
 * agent" need on the global Agents page, which has no drive of its own.
 * Trashed drives are excluded, same as `AgentsSidebar`'s own drive roster.
 * When `onPickGlobalAssistant` is provided (the session flow — a drive-less
 * assistant session is a valid target there, unlike "New agent", which needs
 * a drive to navigate into), a "Global Assistant" entry is listed above the
 * drives.
 */
export default function DrivePickerDialog({
  open,
  onOpenChange,
  onPick,
  onPickGlobalAssistant,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onPick: (driveId: string, driveName: string) => void;
  onPickGlobalAssistant?: () => void;
}) {
  // On touch the search waits for a tap, so the on-screen keyboard does not cover the drives.
  const isTouch = useTouchDevice();
  const drives = useDriveStore((state) => state.drives).filter((drive) => !drive.isTrashed);

  return (
    <CommandDialog
      open={open}
      onOpenChange={onOpenChange}
      title={onPickGlobalAssistant ? 'Choose a destination' : 'Choose a drive'}
      description={
        onPickGlobalAssistant ? 'Pick a drive or the Global Assistant' : 'Pick which drive to create this in'
      }
      showCloseButton={false}
      className="max-w-[420px]"
    >
      <CommandInput placeholder={onPickGlobalAssistant ? 'Search…' : 'Search drives…'} autoFocus={!isTouch} />
      <CommandList>
        <CommandEmpty>{onPickGlobalAssistant ? 'Nothing found.' : 'No drives found.'}</CommandEmpty>
        {onPickGlobalAssistant && (
          <CommandGroup>
            <CommandItem value="assistant-Global Assistant" onSelect={onPickGlobalAssistant}>
              <ImagoOrb size="glyph" className="size-4" />
              <span className="truncate">Global Assistant</span>
            </CommandItem>
          </CommandGroup>
        )}
        <CommandGroup>
          {drives.map((drive) => (
            <CommandItem
              key={drive.id}
              value={`${drive.id}-${drive.name}`}
              onSelect={() => onPick(drive.id, drive.name)}
            >
              <Folder className="size-3.5" aria-hidden="true" />
              <span className="truncate">{drive.name}</span>
            </CommandItem>
          ))}
        </CommandGroup>
      </CommandList>
    </CommandDialog>
  );
}
