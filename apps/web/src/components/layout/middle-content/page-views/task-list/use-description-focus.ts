import { useRef } from 'react';
import type { FocusFrom } from '@/components/editors/use-editor-focus';

type ViewMode = 'table' | 'kanban' | 'editor';

type DescriptionState = {
  readonly viewMode: ViewMode;
  readonly setViewMode: (mode: ViewMode) => void;
  readonly descriptionOpen: boolean;
  readonly setDescriptionOpen: (open: boolean) => void;
};

/**
 * The task list header's two ways to edit the description, Editor view and Show description. Each
 * hands its button to the editor it opens, which takes the focus from it once the text can be
 * edited. Any other press withdraws that.
 */
export function useDescriptionFocus({ viewMode, setViewMode, descriptionOpen, setDescriptionOpen }: DescriptionState) {
  const focusFrom: FocusFrom = useRef<HTMLElement | null>(null);
  const press = (button: HTMLElement, opens: boolean) => {
    // Safari does not focus a clicked button, and the editor asks whether the focus is still there.
    if (opens) button.focus({ preventScroll: true });
    focusFrom.current = opens ? button : null;
  };
  return {
    focusFrom,
    onViewModeChange: (mode: ViewMode, button: HTMLElement) => {
      press(button, mode === 'editor' && viewMode !== 'editor');
      setViewMode(mode);
    },
    onDescriptionToggle: (button: HTMLElement) => {
      press(button, !descriptionOpen);
      setDescriptionOpen(!descriptionOpen);
    },
  };
}
