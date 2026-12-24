/** The outline over the part a stop is about. It takes no clicks: the screen under it stays usable. */
export const tourOutlineClass = 'pointer-events-none fixed z-tour rounded-lg border-2 border-solid border-accent';

export const tourFlagClass = 'absolute bottom-full left-0 mb-1 rounded-sm bg-accent px-2 py-1 text-xs font-semibold text-accent-ink';

const card = 'z-tour flex flex-col gap-2 border border-solid border-hairline bg-surface-raised p-4 text-ink shadow-3 outline-none';

/** Beside what it describes; a sheet at the foot of a phone. */
export const tourCardClass = (phone: boolean): string =>
  phone
    ? `${card} fixed inset-x-0 bottom-0 max-h-3/5 overflow-y-auto rounded-t-xl phone-safe-bottom`
    : `${card} fixed w-tour max-h-4/5 overflow-y-auto rounded-xl`;

export const tourHeadClass = 'flex items-center gap-2';
export const tourTitleClass = 'm-0 text-lg leading-tight font-semibold tracking-tight';
export const tourBodyClass = 'm-0 text-base leading-normal text-ink-muted';
export const tourPlacesClass = 'm-0 grid grid-cols-3 gap-x-4 gap-y-1 text-sm';
export const tourPlaceClass = 'm-0 font-semibold';
export const tourPlaceWhatClass = 'col-span-2 m-0 text-ink-muted';
/** The sheet's own foot is the home indicator's inset, so its buttons bring their own room. */
export const tourNavClass = (phone: boolean): string => `mt-2 flex items-center gap-3${phone ? ' mb-4' : ''}`;
export const tourCountClass = 'flex-1 text-sm text-ink-muted';
