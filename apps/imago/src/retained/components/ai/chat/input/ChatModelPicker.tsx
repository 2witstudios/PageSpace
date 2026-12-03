'use client';

import { useState } from 'react';
import { Check, ChevronDown, SlidersHorizontal } from 'lucide-react';
import { Button } from '@/retained/components/ui/button';
import { Input } from '@/retained/components/ui/input';
import { Popover, PopoverContent, PopoverTrigger } from '@/retained/components/ui/popover';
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

export function ChatModelPicker({
  provider, model, driveId, onSelect, label = 'Chat model', className, compact, disabled,
  allowPaidModels, variant = 'ghost',
}: ChatModelPickerProps) {
  const { data, isLoading, error, mutate } = useModelSettings(driveId);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const models = data?.chatModels ?? [];
  const selected = models.find((choice) =>
    choice.provider === modelChoiceFamily(provider ?? data?.currentProvider) && choice.id === (model ?? data?.currentModel));
  const search = query.trim().toLowerCase();
  const visible = models.filter((choice) => choice.displayName.toLowerCase().includes(search));

  return (
    <Popover open={open} onOpenChange={(value) => { setOpen(value); if (!value) setQuery(''); }}>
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
            <Input aria-label="Search models" placeholder="Search models" value={query} onChange={(event) => setQuery(event.target.value)} />
            <div className="mt-2 max-h-64 overflow-y-auto">
              {visible.length === 0 && <p role="status" className="p-2 text-sm text-muted-foreground">No matching models.</p>}
              {visible.map((choice) => {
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
                      setOpen(false);
                      setQuery('');
                      if (!isSelected) void onSelect(choice);
                    }}
                  >
                    <span className="truncate">{choice.displayName}</span>
                    {requiresPaidPlan && <span className="shrink-0 text-xs text-muted-foreground">Paid plan</span>}
                    {isSelected && <Check aria-hidden="true" className="size-3 shrink-0" />}
                  </Button>
                );
              })}
            </div>
          </>
        )}
      </PopoverContent>
    </Popover>
  );
}
