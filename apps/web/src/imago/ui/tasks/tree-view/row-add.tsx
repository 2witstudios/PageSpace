'use client';

import { useEffect, useRef } from 'react';
import { InlineAdd } from '../../components/inline-add/inline-add';

/**
 * The "+" on a row that is not open. Adding opens the row, which takes this
 * field away, so the caret carries on in the opened row's own "Add subtask"
 * (`[data-add-under]`); unless the viewer has gone elsewhere since.
 */
export function RowAdd({ add }: { readonly add: (title: string) => void }) {
  const host = useRef<HTMLDivElement>(null);
  const carryOn = useRef<Element | null>(null);

  useEffect(
    () => () => {
      carryOn.current?.querySelector<HTMLButtonElement>(':scope > ul > [data-add-under] button')?.click();
    },
    [],
  );

  return (
    <div
      ref={host}
      className="max-w-full flex-none"
      onBlur={() => {
        carryOn.current = null;
      }}
    >
      <InlineAdd
        label="Add subtask"
        iconOnly
        placeholder="Subtask title"
        add={(title) => {
          carryOn.current = host.current?.closest('li') ?? null;
          add(title);
        }}
      />
    </div>
  );
}
