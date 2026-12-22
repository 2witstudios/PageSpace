/* A switch: a round track with the accent fill when on, and a knob that
   slides across. Focus draws the global accent halo. */
const switchBase =
  'inline-flex h-6 w-10 flex-none cursor-pointer items-center rounded-round px-1 transition-colors duration-120 ease-standard disabled:cursor-default disabled:opacity-60';

export const switchClass = (on: boolean): string => `${switchBase} ${on ? 'bg-accent' : 'bg-border-strong'}`;

const knobBase = 'size-4 rounded-round bg-background shadow-ambient transition-transform duration-120 ease-standard';

export const switchKnobClass = (on: boolean): string => `${knobBase} ${on ? 'translate-x-4' : 'translate-x-0'}`;
