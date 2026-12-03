'use client';

import { useEffect, useRef, useState } from 'react';
import { Check, ChevronDown, Search, SlidersHorizontal } from 'lucide-react';
import { Button } from '@/retained/components/ui/button';
import { Input } from '@/retained/components/ui/input';
import { Popover, PopoverContent, PopoverTrigger } from '@/retained/components/ui/popover';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/retained/components/ui/tabs';
import { AI_PROVIDERS } from '@/retained/lib/ai/core/ai-providers-config';
import { useModelSettings } from '@/retained/lib/ai/shared/hooks/useModelSettings';
import { modelChoiceFamily, modelChoiceValue, type ChatModelChoice } from '@/retained/lib/ai/shared/chat-types';

interface ChatModelPickerProps {
  provider?: string | null;
  model?: string | null;
  driveId?: string | null;
  onSelect: (choice: ChatModelChoice) => void | Promise<void>;
  label?: string;
  className?: string;
  compact?: boolean;
  disabled?: boolean;
  allowPaidModels?: boolean;
  variant?: 'ghost' | 'outline';
}

function familyOf(choice: ChatModelChoice) {
  switch (choice.provider) {
    case 'local':
    case 'local-compatible':
      return { id: 'local', name: 'Local models' };
    case 'configured':
      return { id: 'configured', name: 'Configured models' };
    default: {
      const vendor = AI_PROVIDERS[choice.provider as keyof typeof AI_PROVIDERS];
      return { id: choice.provider, name: vendor?.name ?? choice.provider };
    }
  }
}

export function ChatModelPicker({
  provider, model, driveId, onSelect, label = 'Chat model', className, compact, disabled,
  allowPaidModels, variant = 'ghost',
}: ChatModelPickerProps) {
  const { data, isLoading, error, mutate } = useModelSettings(driveId);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [browsingFamily, setBrowsingFamily] = useState<string | null>(null);
  const activeTabRef = useRef<HTMLButtonElement>(null);
  const models = data?.chatModels ?? [];
  const selected = models.find((choice) =>
    choice.provider === modelChoiceFamily(provider ?? data?.currentProvider) && choice.id === (model ?? data?.currentModel));
  const choicesByFamily = new Map<string, { id: string; name: string; models: ChatModelChoice[] }>();
  for (const choice of models) {
    const family = familyOf(choice);
    const group = choicesByFamily.get(family.id);
    if (group) group.models.push(choice);
    else choicesByFamily.set(family.id, { ...family, models: [choice] });
  }
  const families = [...choicesByFamily.values()].sort((a, b) => a.name.localeCompare(b.name));
  const selectedFamily = selected ? familyOf(selected).id : null;
  const activeFamily = browsingFamily && choicesByFamily.has(browsingFamily)
    ? browsingFamily : selectedFamily ?? families[0]?.id;
  const search = query.trim().toLowerCase();

  useEffect(() => {
    if (open && !search) {
      activeTabRef.current?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
    }
  }, [activeFamily, open, search]);

  function changeOpen(value: boolean) {
    setOpen(value);
    if (!value) {
      setQuery('');
      setBrowsingFamily(null);
    }
  }

  function renderModels(choices: ChatModelChoice[], showFamily = false) {
    if (choices.length === 0) return <p role="status" className="p-2 text-sm text-muted-foreground">No matching models.</p>;

    return choices.map((choice) => {
      const isSelected = choice === selected;
      const requiresPaidPlan = choice.requiresPaidPlan && !allowPaidModels;
      return (
        <Button
          key={modelChoiceValue(choice.provider, choice.id)}
          type="button"
          size="sm"
          variant={isSelected ? 'secondary' : 'ghost'}
          className="w-full justify-between"
          aria-pressed={isSelected}
          disabled={disabled || requiresPaidPlan}
          onClick={() => {
            changeOpen(false);
            if (!isSelected) void onSelect(choice);
          }}
        >
          <span className="truncate">
            {choice.displayName}
            {showFamily && <span className="text-muted-foreground"> · {familyOf(choice).name}</span>}
          </span>
          {requiresPaidPlan && <span className="shrink-0 text-xs text-muted-foreground">Paid plan</span>}
          {isSelected && <Check aria-hidden="true" className="size-3 shrink-0" />}
        </Button>
      );
    });
  }

  return (
    <Popover open={open} onOpenChange={changeOpen}>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant={variant}
          size={compact ? 'icon' : 'sm'}
          disabled={disabled}
          className={className}
          title={selected?.displayName ?? label}
          aria-label={selected ? `${label}: ${selected.displayName}` : label}
        >
          {compact ? <SlidersHorizontal aria-hidden="true" className="size-4" /> : (
            <>
              <span className="truncate">{selected?.displayName ?? label}</span>
              <ChevronDown aria-hidden="true" className="size-3 shrink-0" />
            </>
          )}
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-72 max-w-[calc(100vw-2rem)] p-2">
        {isLoading ? (
          <p role="status" className="p-2 text-sm text-muted-foreground">Loading models…</p>
        ) : error && !data ? (
          <div className="space-y-2 p-2 text-sm">
            <p role="status">Could not load models.</p>
            <Button type="button" size="sm" variant="outline" onClick={() => void mutate()}>Retry</Button>
          </div>
        ) : models.length === 0 ? (
          <p role="status" className="p-2 text-sm text-muted-foreground">No chat models available.</p>
        ) : (
          <>
            <div className="relative mb-2">
              <Search aria-hidden="true" className="absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
              <Input
                aria-label="Search models"
                placeholder="Search models"
                className="h-8 pl-8"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
              />
            </div>
            {search ? (
              <div className="max-h-64 overflow-y-auto" aria-label="Matching models" role="group">
                {renderModels(models.filter((choice) =>
                  `${choice.displayName} ${choice.id} ${familyOf(choice).name}`.toLowerCase().includes(search)), true)}
              </div>
            ) : (
              <Tabs value={activeFamily} onValueChange={setBrowsingFamily} className="min-w-0">
                <TabsList aria-label="Model families" className="h-auto w-full justify-start gap-0.5 overflow-x-auto">
                  {families.map((family) => (
                    <TabsTrigger
                      key={family.id}
                      value={family.id}
                      ref={family.id === activeFamily ? activeTabRef : undefined}
                      className="h-auto flex-none text-xs"
                    >
                      {family.name}
                    </TabsTrigger>
                  ))}
                </TabsList>
                {families.map((family) => (
                  <TabsContent key={family.id} value={family.id} className="max-h-64 overflow-y-auto">
                    {family.id === activeFamily && renderModels(family.models)}
                  </TabsContent>
                ))}
              </Tabs>
            )}
          </>
        )}
      </PopoverContent>
    </Popover>
  );
}
