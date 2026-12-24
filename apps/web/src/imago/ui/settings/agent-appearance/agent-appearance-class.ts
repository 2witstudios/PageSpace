/** Goes back to the automatic colour: quiet text, on the swatches' left edge. */
export const automaticButtonClass =
  'cursor-pointer border-0 bg-transparent p-0 text-sm font-medium text-accent-deep disabled:cursor-default disabled:text-ink-muted';

/** One colour to pick, shown as the orb it makes; the picked one is ringed, and the ring turns thick ink on keyboard focus. */
export const orbSwatchClass = (selected: boolean): string =>
  `flex size-avatar-sm cursor-pointer items-center justify-center rounded-round border-0 bg-transparent p-0 disabled:cursor-default ${
    selected ? 'outline-2 outline-offset-2 outline-accent-deep focus-visible:outline-4 focus-visible:outline-ink' : 'outline-none focus-visible:outline-2 focus-visible:outline-ink'
  }`;
