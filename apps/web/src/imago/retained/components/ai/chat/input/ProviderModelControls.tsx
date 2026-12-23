'use client';

import { useId, useState, type ReactNode } from 'react';
import { Check, ChevronDown, SlidersHorizontal } from 'lucide-react';
import { Button } from '@/imago/retained/components/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '@/imago/retained/components/ui/popover';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/imago/retained/components/ui/select';
import { AI_PROVIDERS } from '@/imago/retained/lib/ai/core/ai-providers-config';
import { useModelSettings } from '@/imago/retained/lib/ai/shared/hooks/useModelSettings';
import { modelChoiceProvider, type ChatModelChoice } from '@/imago/retained/lib/ai/shared/chat-types';
import { cn } from '@/imago/retained/lib/utils';

export interface ProviderModelControlsProps {
  provider?: string | null;
  model?: string | null;
  driveId?: string | null;
  className?: string;
  disabled?: boolean;
  fields?: boolean;
  compact?: boolean;
  allowPaidModels?: boolean;
  onSelect: (provider: string, model: string) => void | Promise<void>;
}

function providerConfig(provider: string) {
  return Object.hasOwn(AI_PROVIDERS, provider) ? AI_PROVIDERS[provider as keyof typeof AI_PROVIDERS] : undefined;
}

function providerName(provider: string) {
  return providerConfig(provider)?.name ?? provider;
}

export function ProviderModelControls({
  provider, model, driveId, className, disabled, fields, compact, allowPaidModels, onSelect,
}: ProviderModelControlsProps) {
  const { data, isLoading, error, mutate } = useModelSettings(driveId);
  const selectedProvider = modelChoiceProvider(provider || data?.currentProvider || '');
  const selectedModel = provider ? model ?? '' : data?.currentModel ?? '';
  const choicesByProvider = new Map<string, ChatModelChoice[]>();
  for (const choice of data?.chatModels ?? []) {
    const key = modelChoiceProvider(choice.provider);
    const choices = choicesByProvider.get(key);
    if (choices) choices.push(choice);
    else choicesByProvider.set(key, [choice]);
  }

  const canChoose = (choice: ChatModelChoice) => allowPaidModels || !choice.requiresPaidPlan;
  const providers = [...choicesByProvider.entries()]
    .filter(([, choices]) => choices.some(canChoose))
    .map(([key]) => ({ value: key, name: providerName(key) }))
    .sort((a, b) => a.name.localeCompare(b.name));
  const models = (choicesByProvider.get(selectedProvider) ?? []).map((choice) => ({
    value: choice.id,
    name: choice.displayName,
    disabled: !canChoose(choice),
  }));
  const staticModels: Record<string, string> = providerConfig(selectedProvider)?.models ?? {};
  const currentModelName = models.find(({ value }) => value === selectedModel)?.name
    ?? (Object.hasOwn(staticModels, selectedModel) ? staticModels[selectedModel] : selectedModel);
  const catalogError = error && !data;
  const status = isLoading ? 'Loading providers…' : catalogError ? 'Could not load providers.' : 'No AI providers available.';

  function changeProvider(nextProvider: string) {
    const choices = choicesByProvider.get(nextProvider)?.filter(canChoose) ?? [];
    // Prefer the provider's established catalog order. Local/discovered or newly
    // cataloged models use the first permitted choice in the server's stable order.
    const catalog = Object.keys(providerConfig(nextProvider)?.models ?? {});
    const fallback = catalog.find((id) => choices.some((choice) => choice.id === id)) ?? choices[0]?.id;
    if (fallback && nextProvider !== selectedProvider) void onSelect(nextProvider, fallback);
  }

  function changeModel(nextModel: string) {
    if (nextModel !== selectedModel && models.some(({ value, disabled }) => value === nextModel && !disabled)) {
      void onSelect(selectedProvider, nextModel);
    }
  }

  const providerMenu = {
    label: 'AI Provider',
    value: selectedProvider,
    display: providerName(selectedProvider),
    options: providers,
    disabled: disabled || providers.length === 0,
    onChange: changeProvider,
  };
  const modelMenu = {
    label: 'Model',
    value: selectedModel,
    display: currentModelName,
    options: models,
    disabled: disabled || models.length === 0,
    onChange: changeModel,
  };
  const feedback = providers.length === 0 && (
    <span role="status" className="flex items-center gap-1 text-xs text-muted-foreground">
      {status}
      {catalogError && <Button type="button" size="sm" variant="ghost" onClick={() => void mutate()}>Retry</Button>}
    </span>
  );

  const selectFields = (
    <div>
      <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,13rem),1fr))] gap-4">
        <ModelSelect {...providerMenu} />
        <ModelSelect {...modelMenu} />
      </div>
      {feedback}
    </div>
  );
  if (fields) return <div className={className}>{selectFields}</div>;

  if (compact) {
    const label = currentModelName ? `Chat model: ${currentModelName}` : 'Chat model';
    return (
      <Popover>
        <PopoverTrigger asChild>
          <Button type="button" variant="ghost" size="icon" disabled={disabled} aria-label={label} title={label} className={className}>
            <SlidersHorizontal aria-hidden="true" className="size-4" />
          </Button>
        </PopoverTrigger>
        <PopoverContent aria-label="AI Provider and Model" align="end" className="max-w-[calc(100vw-2rem)]">
          {selectFields}
        </PopoverContent>
      </Popover>
    );
  }

  return (
    <div className={cn('flex min-w-0 items-center gap-0.5', className)}>
      <ModelPopover {...providerMenu} disabled={disabled} feedback={feedback} />
      <span aria-hidden="true" className="shrink-0 text-xs text-muted-foreground/30">/</span>
      <ModelPopover {...modelMenu} />
    </div>
  );
}

interface ModelMenuProps {
  label: string;
  value: string;
  display: string;
  options: { value: string; name: string; disabled?: boolean }[];
  disabled?: boolean;
  onChange: (value: string) => void;
}

function ModelSelect({ label, value, display, options, disabled, onChange }: ModelMenuProps) {
  const id = useId();
  return (
    <div className="min-w-0">
      <label htmlFor={id} className="mb-2 block text-sm font-medium">{label}</label>
      <Select value={options.some((option) => option.value === value) ? value : ''} onValueChange={onChange} disabled={disabled}>
        <SelectTrigger id={id} className="w-full min-w-0" title={display}>
          <SelectValue placeholder={<span className="min-w-0 truncate">{display || label}</span>} />
        </SelectTrigger>
        <SelectContent className="max-w-[calc(100vw-2rem)]">
          {options.map((option) => (
            <SelectItem key={option.value} value={option.value} disabled={option.disabled}>
              <span className="min-w-0 truncate">{option.name}</span>
              {option.disabled && <span className="shrink-0 text-xs text-muted-foreground">Paid plan</span>}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}

function ModelPopover({ label, value, display, options, disabled, onChange, feedback }: ModelMenuProps & {
  feedback?: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={disabled}
          aria-label={display ? `${label}: ${display}` : label}
          title={display || label}
          className="h-8 min-w-0 gap-1 px-1.5 text-muted-foreground hover:bg-transparent hover:text-foreground dark:hover:bg-transparent"
        >
          <span className="min-w-0 max-w-[6.25rem] truncate text-xs">{display || label}</span>
          <ChevronDown aria-hidden="true" className="size-3 shrink-0" />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" sideOffset={8} className="w-52 max-w-[calc(100vw-2rem)] p-0">
        <div className="max-h-[min(17.5rem,var(--radix-popover-content-available-height))] space-y-0.5 overflow-y-auto p-2">
          {feedback || options.map((option) => (
            <Button
              key={option.value}
              type="button"
              variant={option.value === value ? 'secondary' : 'ghost'}
              size="sm"
              className="h-7 w-full min-w-0 justify-between px-2 text-xs"
              aria-pressed={option.value === value}
              disabled={option.disabled}
              onClick={() => { setOpen(false); onChange(option.value); }}
            >
              <span className="min-w-0 truncate">{option.name}</span>
              {option.disabled && <span className="shrink-0 text-muted-foreground">Paid plan</span>}
              {option.value === value && <Check aria-hidden="true" className="size-3 shrink-0" />}
            </Button>
          ))}
        </div>
      </PopoverContent>
    </Popover>
  );
}
