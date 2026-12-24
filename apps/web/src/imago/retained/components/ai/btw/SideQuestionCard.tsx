'use client';

import { Button } from '@/components/ui/button';
import { SpendFallbackNotice } from '@/imago/retained/components/messages/SpendFallbackNotice';
import { ChatErrorBanner } from '@/imago/retained/components/ai/shared/chat/ChatErrorBanner';
import type { SideQuestionState } from './useSideQuestion';

export function SideQuestionCard({
  state,
  onDismiss,
}: {
  state: SideQuestionState;
  onDismiss: () => void;
}) {
  return (
    <section
      data-testid="side-question-card"
      aria-label="Side question"
      className="rounded-md border border-dashed border-primary/40 bg-primary/5 p-3 text-sm"
    >
      <div className="flex items-start justify-between gap-3">
        <div>
          <p className="font-medium">Side question</p>
          <p className="text-muted-foreground">{state.question}</p>
        </div>
        <Button variant="ghost" size="sm" onClick={onDismiss} aria-label="Dismiss side question">
          Dismiss
        </Button>
      </div>
      {state.spendFallback && (
        <div className="mt-2">
          <SpendFallbackNotice data={state.spendFallback} />
        </div>
      )}
      <div className="mt-2" role="status" aria-live="polite" aria-busy={state.loading}>
        {state.refusal ? (
          <ChatErrorBanner cause={state.refusal} className="mb-0" />
        ) : (
          <div className="whitespace-pre-wrap">
            {state.error ? <span className="text-destructive">{state.error}</span> : state.text || 'Thinking…'}
          </div>
        )}
      </div>
    </section>
  );
}
