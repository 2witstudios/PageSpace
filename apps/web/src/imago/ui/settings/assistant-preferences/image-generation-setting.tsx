'use client';

import { useState } from 'react';
import useSWR from 'swr';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/imago/retained/components/ui/select';
import { Lock } from 'lucide-react';
import { toast } from 'sonner';
import { fetchWithAuth, patch } from '@/imago/retained/lib/auth/auth-fetch';
import { isImageGenerationAllowed } from '@/imago/retained/lib/ai/core/image-gen-access';
import { SettingsRow } from '@/imago/ui/settings/settings-screen/settings-screen';
import { useModelSettings } from '@/imago/retained/lib/ai/shared/hooks/useModelSettings';

interface ImageCatalog {
  models: { id: string; displayName: string }[];
  defaultModelName: string | null;
}

const NONE = '__none__';

async function fetchImageModels(url: string): Promise<ImageCatalog> {
  const response = await fetchWithAuth(url);
  if (!response.ok) throw new Error('Could not load image models.');
  return response.json();
}

export function ImageGenerationSetting() {
  const { data, isLoading: loading, error: settingsError, mutate } = useModelSettings();
  const [saving, setSaving] = useState(false);
  const allowed = isImageGenerationAllowed(data?.isAdmin === true);
  const { data: imageCatalog, isLoading: loadingModels, error: catalogError } = useSWR(
    data?.imageGenerationAvailable ? '/api/ai/image-models' : null,
    fetchImageModels,
  );
  const error = settingsError || catalogError;
  const models = imageCatalog?.models ?? [];
  const selected = data?.imageGenerationModel ?? null;
  const savedModelUnavailable = selected !== null && !loadingModels && !models.some((model) => model.id === selected);

  async function onChange(value: string) {
    const next = value === NONE ? null : value;
    setSaving(true);
    try {
      await patch('/api/ai/settings/image-model', { imageGenerationModel: next });
      await mutate((current) => current && { ...current, imageGenerationModel: next }, { revalidate: false });
      toast.success(next ? 'Image model updated' : 'Image generation default restored');
    } catch {
      toast.error('Failed to update image model');
    } finally {
      setSaving(false);
    }
  }

  return (
    <SettingsRow label="Image model" hint="Used when you ask the assistant to generate an image." stacked>
      {loading ? (
        <span className="text-sm text-ink-muted">Loading…</span>
      ) : error ? (
        <p role="status" className="text-sm text-ink-muted">Could not load image models.</p>
      ) : !data?.imageGenerationAvailable ? (
        <p role="status" className="text-sm text-ink-muted">Image generation is unavailable.</p>
      ) : !allowed ? (
        <span className="flex min-w-0 items-start gap-2 text-sm text-ink-muted">
          <Lock className="size-4 shrink-0" aria-hidden="true" />
          <span>
            {selected !== null && models.find((model) => model.id === selected)?.displayName
              || imageCatalog?.defaultModelName || 'Automatic'}
            <span className="block text-xs">Editable by administrators</span>
          </span>
        </span>
      ) : (
        <div className="flex min-w-0 max-w-full flex-col gap-1">
          <Select value={selected ?? NONE} onValueChange={onChange} disabled={saving || loadingModels}>
            <SelectTrigger aria-label="Image model" className="w-full">
              <SelectValue placeholder={loadingModels ? 'Loading models…' : 'Select an image model'} />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={NONE}>{imageCatalog?.defaultModelName ?? 'Automatic'} (default)</SelectItem>
              {savedModelUnavailable && <SelectItem value={selected} disabled>Saved model unavailable</SelectItem>}
              {models.map((m) => (
                <SelectItem key={m.id} value={m.id}>{m.displayName}</SelectItem>
              ))}
            </SelectContent>
          </Select>
          {!loadingModels && models.length === 0 && <p role="status" className="text-xs text-ink-muted">No image models available.</p>}
          {saving && <span role="status" className="text-xs text-ink-muted">Saving…</span>}
        </div>
      )}
    </SettingsRow>
  );
}
