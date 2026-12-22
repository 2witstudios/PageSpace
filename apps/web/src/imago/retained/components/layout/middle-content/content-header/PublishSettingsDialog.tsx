"use client";

import { useEffect, useState } from 'react';
import { toast } from 'sonner';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/imago/retained/components/ui/dialog';
import { Button } from '@/imago/retained/components/ui/button';
import { PublishSettingsFields, type PublishSettings } from './PublishSettingsFields';
import type { PublishStatus } from '@/imago/retained/stores/usePublishStatusStore';

/** What `PublishSettingsDialog` can actually produce — the shared SEO fields
 *  it renders, plus the transient "picked an uploaded file" alternative to
 *  pasting a URL. No `themeBridgeEnabled`: the dialog is shared across every
 *  publishable page type, and that field only means anything for canvas pages
 *  (see the Appearance category) — the caller merges in the page's current
 *  value before republishing. */
export type PublishDialogOverrides = PublishSettings & { ogImageFileId?: string };

/** The dialog's SEO fields are shared across every publishable page type
 *  (see PublishSettingsFields) and don't include themeBridgeEnabled, which
 *  only canvas pages have any use for — see the Appearance category instead. */
export const dialogSettingsOf = (status: PublishStatus): PublishSettings => ({
  title: status.settings.title,
  description: status.settings.description,
  ogImageUrl: status.settings.ogImageUrl,
  noindex: status.settings.noindex,
});

interface PublishSettingsDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  initial: PublishSettings;
  driveId?: string;
  isBusy: boolean;
  onSave: (settings: PublishDialogOverrides) => void;
}

export function PublishSettingsDialog({ open, onOpenChange, initial, driveId, isBusy, onSave }: PublishSettingsDialogProps) {
  const [form, setForm] = useState<PublishSettings>(initial);
  const [pickedImageId, setPickedImageId] = useState<string | null>(null);

  // Re-seed the form from the latest persisted values on the closed→open
  // transition only — `initial` is intentionally NOT a dependency. The
  // parent recreates that object on every render (it's a plain literal
  // derived from `status.settings`), so depending on it here would reseed
  // (and clobber any in-progress edit) on every unrelated parent re-render
  // while the dialog stays open — e.g. `contentDirty` flipping, or a shared
  // publish-status refresh completing elsewhere.
  useEffect(() => {
    if (open) {
      setForm(initial);
      setPickedImageId(null);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  // Validate the share-image URL client-side so the user gets a specific message
  // instead of the server's generic rejection (the route also enforces this).
  // Skipped when an uploaded file was picked — that reference is resolved and
  // validated server-side, not a client-supplied URL.
  const handleSubmit = () => {
    if (!pickedImageId) {
      const ogImageUrl = form.ogImageUrl.trim();
      if (ogImageUrl) {
        try {
          new URL(ogImageUrl);
        } catch {
          toast.error('Enter a valid share image URL, including https://');
          return;
        }
      }
    }
    // A picked file always wins over the (now-disabled) URL input. Clear the
    // stale text here rather than just leaving it disabled: a leftover
    // invalid/partial URL would otherwise still be sent to the server, which
    // validates `ogImageUrl` before it even looks at `ogImageFileId` — failing
    // the whole publish with a generic URL error despite a perfectly valid
    // file selection.
    onSave({ ...form, ogImageUrl: pickedImageId ? '' : form.ogImageUrl, ogImageFileId: pickedImageId ?? undefined });
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Publish settings</DialogTitle>
          <DialogDescription>
            Control how this page appears in search results and link previews. Leave a field blank to use the page&apos;s own content.
          </DialogDescription>
        </DialogHeader>
        <div className="py-2">
          <PublishSettingsFields
            value={form}
            onChange={setForm}
            pickedImageId={pickedImageId}
            onPickedImageIdChange={setPickedImageId}
            driveId={driveId}
          />
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={isBusy}>
            Cancel
          </Button>
          <Button onClick={handleSubmit} disabled={isBusy}>
            {isBusy ? 'Saving…' : 'Save & republish'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
