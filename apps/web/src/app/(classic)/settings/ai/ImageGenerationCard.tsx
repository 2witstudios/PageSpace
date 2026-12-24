'use client';

import { useState } from 'react';
import useSWR from 'swr';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { ImageIcon, Loader2, Lock } from 'lucide-react';
import { toast } from 'sonner';
import { fetchWithAuth, patch } from '@/lib/auth/auth-fetch';
import { isImageGenerationAllowed } from '@/lib/ai/core/image-gen-access';
import { useModelSettings } from '@/lib/ai/shared/hooks/useModelSettings';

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

export function ImageGenerationCard() {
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
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <ImageIcon className="h-5 w-5" />
          Image generation
        </CardTitle>
        <CardDescription>
          Choose the model the AI uses when it generates images. This is a tool the assistant can call —
          it does not change your chat model. Generated images are saved to your Home drive.
        </CardDescription>
      </CardHeader>
      <CardContent>
        {loading ? (
          <p className="text-sm text-muted-foreground">Loading…</p>
        ) : error ? (
          <p role="status" className="text-sm text-muted-foreground">Could not load image models.</p>
        ) : !data?.imageGenerationAvailable ? (
          <p role="status" className="text-sm text-muted-foreground">Image generation is unavailable.</p>
        ) : !allowed ? (
          <div className="flex items-center gap-2 rounded-md border p-3 max-w-md text-sm text-muted-foreground">
            <Lock className="h-4 w-4" />
            Image generation is currently restricted to app administrators.
          </div>
        ) : (
          <div className="max-w-md space-y-2">
            <Select value={selected ?? NONE} onValueChange={onChange} disabled={saving || loadingModels}>
              <SelectTrigger aria-label="Image model">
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
            {saving && (
              <p className="flex items-center gap-1 text-xs text-muted-foreground">
                <Loader2 className="h-3 w-3 animate-spin" /> Saving…
              </p>
            )}
            {models.length === 0 && (
              <p className="text-xs text-muted-foreground">No image models are currently available.</p>
            )}
          </div>
        )}
      </CardContent>
    </Card>
  );
}
