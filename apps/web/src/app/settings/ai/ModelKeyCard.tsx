'use client';

/**
 * "Use your own OpenRouter key" (ADR 0009). Shown to people an admin enabled. The key is sent once to
 * the credential plane and never shown again: this card knows only whether a key is set and when it was
 * last used. Calls in org drives (and in drives someone else owns) always use PageSpace's key, which the copy says
 * plainly. A key left after an admin switched the flag off is shown for removal only.
 */
import { useEffect, useId, useState } from 'react';
import { toast } from 'sonner';
import { KeyRound, ShieldCheck } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Badge } from '@/components/ui/badge';
import { ApiRequestError, del, fetchWithAuth, put } from '@/lib/auth/auth-fetch';
import { useEditingStore } from '@/stores/useEditingStore';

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

const formatTime = (ms: number | null) => (ms === null ? 'never' : new Date(ms).toLocaleString());

export function ModelKeyCard() {
  const [state, setState] = useState<ModelKeyState | null>(null);
  const [draft, setDraft] = useState('');
  const [saving, setSaving] = useState(false);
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

  async function save() {
    setSaving(true);
    try {
      const result = await put<{ key: ShownKey; verified: boolean; previousKeyActive?: boolean }>('/api/user/model-key', { apiKey: draft });
      setState((current) => (current === null ? current : { ...current, key: result.key }));
      setDraft('');
      if (result.verified) toast.success('OpenRouter accepted your key. Your model calls now run on it.');
      else toast.warning('Your key is saved, but OpenRouter could not be reached to check it. If it is wrong, your next chat will say so.');
      if (result.previousKeyActive) toast.warning('Your previous key could not be removed from PageSpace yet. Your calls use the new key; save or remove again to clear the old one.');
    } catch (error) {
      const reason = error instanceof ApiRequestError ? (error.body as { error?: string } | undefined)?.error : undefined;
      toast.error(ERROR_COPY[reason ?? ''] ?? 'Your key could not be saved.');
    } finally {
      setSaving(false);
    }
  }

  async function remove() {
    setSaving(true);
    try {
      await del('/api/user/model-key');
      setState((current) => (current === null ? current : { ...current, key: null }));
      toast.success('Your key is removed from PageSpace. It still works at OpenRouter until you revoke it there.');
    } catch (error) {
      const reason = error instanceof ApiRequestError ? (error.body as { error?: string } | undefined)?.error : undefined;
      toast.error(reason === 'conflict' ? ERROR_COPY.conflict : 'Your key could not be removed right now.');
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
                Save
              </Button>
            </div>
          </form>
        )}
      </CardContent>
    </Card>
  );
}
