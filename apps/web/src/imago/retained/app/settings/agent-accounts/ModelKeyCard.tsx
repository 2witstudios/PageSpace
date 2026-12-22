'use client';

/**
 * "Use your own OpenRouter key" (ADR 0009). Shown to people an admin enabled. The key is sent once to
 * the credential plane and never shown again: this card knows only whether a key is set and when it was
 * last used. Calls in org drives (and in drives someone else owns) always use PageSpace's key, which the copy says
 * plainly. A key left after an admin switched the flag off is shown for removal only.
 */
import { useEffect, useId, useState } from 'react';
import { toast } from 'sonner';
import { KeyRound, Loader2, ShieldCheck } from 'lucide-react';
import { Button } from '@/imago/retained/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/imago/retained/components/ui/card';
import { Input } from '@/imago/retained/components/ui/input';
import { Label } from '@/imago/retained/components/ui/label';
import { Badge } from '@/imago/retained/components/ui/badge';
import { ApiRequestError, del, fetchWithAuth, put } from '@/imago/retained/lib/auth/auth-fetch';
import { useEditingStore } from '@/imago/retained/stores/useEditingStore';

type ShownKey = { readonly id: string; readonly createdAt: number; readonly lastUsedAt: number | null; readonly status: string };
type ModelKeyState = { readonly enabled: boolean; readonly available: boolean; readonly key: ShownKey | null };

const ERROR_COPY: Record<string, string> = {
  key_invalid: 'That does not look like an OpenRouter key. It starts with "sk-or-".',
  key_rejected: 'OpenRouter did not accept that key. Check it and try again. Your previous key, if any, is unchanged.',
  not_enabled: 'Bringing your own key is not switched on for your account.',
  not_configured: 'This deployment cannot store keys right now.',
  plane_unavailable: 'Your key could not be stored right now. Try again in a moment.',
  store_refused: 'Your key could not be stored. Try again in a moment.',
  conflict: 'Another change to your key is in progress. Try again in a moment.',
};

const SAVE_FAILED = 'Your key could not be saved.';
const SAVE_TIMED_OUT = 'Saving your key is taking too long. It may still finish: reload this page in a minute to see whether it was saved.';

/**
 * How long the card waits for a save. The server bounds its own work (each plane call, the key check), but a request
 * a proxy or network drops can stay open; past this the person is told, and can try again.
 */
const SAVE_TIMEOUT_MS = 90_000;

const formatTime = (ms: number | null) => (ms === null ? 'never' : new Date(ms).toLocaleString());

/** What a failed save or removal tells the person: the server's reason when it gave one, a timeout, or a plain failure. */
function failureCopy(error: unknown, fallback: string): string {
  if (error instanceof DOMException && error.name === 'TimeoutError') return SAVE_TIMED_OUT;
  const reason = error instanceof ApiRequestError ? (error.body as { error?: string } | undefined)?.error : undefined;
  return ERROR_COPY[reason ?? ''] ?? fallback;
}

export function ModelKeyCard({ saveTimeoutMs = SAVE_TIMEOUT_MS }: { readonly saveTimeoutMs?: number } = {}) {
  const [state, setState] = useState<ModelKeyState | null>(null);
  const [draft, setDraft] = useState('');
  const [saving, setSaving] = useState(false);
  /** The last save's or removal's failure, kept on the card until the next attempt: a toast can be missed. */
  const [failure, setFailure] = useState<string | null>(null);
  const inputId = useId();
  const componentId = useId();

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const response = await fetchWithAuth('/api/user/model-key');
        if (!response.ok) throw new Error(String(response.status));
        const json = (await response.json()) as ModelKeyState;
        if (!cancelled) setState(json);
      } catch {
        if (!cancelled) setState({ enabled: false, available: false, key: null });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  // A half-typed key is unsaved input: keep SWR refreshes and auth refreshes from interrupting it.
  useEffect(() => {
    if (draft.length > 0) useEditingStore.getState().startEditing(componentId, 'form');
    else useEditingStore.getState().endEditing(componentId);
    return () => useEditingStore.getState().endEditing(componentId);
  }, [draft, componentId]);

  // Not enabled: shown only to remove a key left from before the admin switched the flag off.
  if (state === null || (!state.enabled && state.key === null)) return null;

  // Every outcome replaces the one "Saving…" toast shown on the click (same id), so a save is never silent.
  async function save() {
    setSaving(true);
    setFailure(null);
    const toastId = toast.loading('Saving your key and checking it with OpenRouter…');
    try {
      const result = await put<{ key: ShownKey; verified: boolean; previousKeyActive?: boolean }>('/api/user/model-key', { apiKey: draft }, { signal: AbortSignal.timeout(saveTimeoutMs) });
      setState((current) => (current === null ? current : { ...current, key: result.key }));
      setDraft('');
      if (result.verified) toast.success('OpenRouter accepted your key. Your model calls now run on it.', { id: toastId });
      else toast.warning('Your key is saved, but OpenRouter could not be reached to check it. If it is wrong, your next chat will say so.', { id: toastId });
      if (result.previousKeyActive) toast.warning('Your previous key could not be removed from PageSpace yet. Your calls use the new key; save or remove again to clear the old one.');
    } catch (error) {
      const copy = failureCopy(error, SAVE_FAILED);
      setFailure(copy);
      toast.error(copy, { id: toastId });
    } finally {
      setSaving(false);
    }
  }

  async function remove() {
    setSaving(true);
    setFailure(null);
    const toastId = toast.loading('Removing your key…');
    try {
      await del('/api/user/model-key', undefined, { signal: AbortSignal.timeout(saveTimeoutMs) });
      setState((current) => (current === null ? current : { ...current, key: null }));
      toast.success('Your key is removed from PageSpace. It still works at OpenRouter until you revoke it there.', { id: toastId });
    } catch (error) {
      const copy = failureCopy(error, 'Your key could not be removed right now.');
      const shown = copy === ERROR_COPY.conflict || copy === SAVE_TIMED_OUT ? copy : 'Your key could not be removed right now.';
      setFailure(shown);
      toast.error(shown, { id: toastId });
    } finally {
      setSaving(false);
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <KeyRound className="h-5 w-5" />
          Use your own OpenRouter key
          <Badge variant="secondary">Preview</Badge>
        </CardTitle>
        <CardDescription>
          Your own model calls run on your OpenRouter key and are not charged PageSpace credits. Calls in an organization&apos;s drive or in a drive someone else owns, and conversations that have already used PageSpace&apos;s key, stay on PageSpace&apos;s key. On your key, the assistant cannot read organization drives.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="flex items-start gap-2 rounded-md border p-3 text-sm text-muted-foreground">
          <ShieldCheck className="h-4 w-4 mt-0.5 shrink-0" />
          <p>
            PageSpace never stores your key. It goes straight to an isolated credential service, is added to each request there, and can never be read back, by PageSpace or by an agent. For safety, create a separate key for PageSpace with a credit limit in your OpenRouter settings.
          </p>
        </div>

        {!state.enabled && (
          <p className="text-sm text-muted-foreground">Bringing your own key is switched off for your account, so PageSpace no longer uses this key. You can remove it.</p>
        )}

        {!state.available ? (
          <p className="text-sm text-muted-foreground">This deployment cannot use your own key right now.</p>
        ) : state.key ? (
          <div className="flex items-center justify-between rounded-md border p-3">
            <div className="text-sm">
              <p className="font-medium">OpenRouter key set</p>
              <p className="text-muted-foreground">
                Added {formatTime(state.key.createdAt)} · last used {formatTime(state.key.lastUsedAt)}
              </p>
            </div>
            <Button variant="outline" size="sm" onClick={remove} disabled={saving}>
              Remove
            </Button>
          </div>
        ) : null}

        {state.available && state.enabled && (
          <form
            className="space-y-2 max-w-md"
            onSubmit={(event) => {
              event.preventDefault();
              if (draft.trim().length > 0) void save();
            }}
          >
            <Label htmlFor={inputId}>{state.key ? 'Replace with a new key' : 'OpenRouter API key'}</Label>
            <div className="flex gap-2">
              <Input id={inputId} type="password" autoComplete="off" spellCheck={false} placeholder="sk-or-v1-…" value={draft} onChange={(event) => setDraft(event.target.value)} disabled={saving} />
              <Button type="submit" disabled={saving || draft.trim().length === 0}>
                {saving ? (
                  <>
                    <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                    Saving…
                  </>
                ) : (
                  'Save'
                )}
              </Button>
            </div>
          </form>
        )}

        {failure !== null && (
          <p role="alert" className="text-sm text-destructive">
            {failure}
          </p>
        )}
      </CardContent>
    </Card>
  );
}
