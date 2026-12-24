/*
 * The Hello screen: the words, the composer and the starters on the left, and what Imago can be
 * on the right. Narrower than the split needs, or on a phone, the showcase goes on top and the
 * whole screen scrolls as one.
 */
export const helloClass = 'flex min-h-0 flex-1 overflow-y-auto max-rail:flex-col';

export const helloColumnClass =
  'm-auto flex w-full max-w-hello min-w-0 flex-col px-6 py-8 max-rail:order-2 max-rail:mt-0 phone:px-1 phone:pt-2 phone:pb-0';

export const helloHeadlineClass = 'm-0 text-2xl leading-tight font-semibold tracking-tighter text-balance text-ink phone:px-3 phone:text-xl';

export const helloLineClass = 'm-0 mt-2 mb-5 text-chat leading-normal text-ink-muted phone:mb-3 phone:px-3';

export const helloStartersClass = 'm-0 mt-3 flex list-none flex-col p-0';

/** The composer brings its own side padding, which lines it up on a phone and would indent it on a computer. */
export const helloComposerClass = '-mx-3 phone:mx-0';

export const helloStarterClass =
  'flex w-full cursor-pointer items-center justify-between gap-3 border-0 border-b border-solid border-hairline bg-transparent px-0 py-3 text-left text-base text-ink hover:text-accent-deep';

export const helloLinkClass =
  'mt-2 cursor-pointer self-start rounded-sm border-0 bg-transparent px-0 py-2 text-sm text-ink-muted underline-offset-4 hover:text-ink hover:underline phone:mx-3';

export const helloFailedClass = 'm-0 mb-3 rounded-lg border border-solid border-hairline bg-fill p-3 text-sm text-ink phone:mx-3';

export const showcaseClass =
  'flex flex-1 flex-col items-center justify-center gap-4 border-l border-solid border-hairline bg-fill px-6 py-8 max-rail:order-1 max-rail:flex-none max-rail:border-l-0 max-rail:bg-transparent max-rail:py-4 phone:gap-2 phone:px-3 phone:pb-0';

export const rolesClass = 'flex flex-wrap justify-center gap-1';

export const roleClass = (chosen: boolean): string =>
  chosen
    ? 'cursor-pointer rounded-md border border-solid border-hairline bg-surface-raised px-3 py-1 text-sm font-semibold text-ink shadow-1'
    : 'cursor-pointer rounded-md border border-solid border-transparent bg-transparent px-3 py-1 text-sm text-ink-muted hover:text-ink';

/** One height for every role, so the screen does not jump as they change. */
export const rolePanelClass = 'flex min-h-hello-role flex-col items-center text-center phone:min-h-hello-role-phone';

export const roleOrbsClass = 'flex justify-center';

export const roleTitleClass = 'm-0 mt-3 text-xl leading-tight font-semibold tracking-tighter text-ink phone:mt-0 phone:text-lg';

export const roleLineClass = 'm-0 mt-1 max-w-empty-middle text-chat text-ink-muted phone:text-base';

export const roleUsesClass = 'm-0 mt-4 flex list-none flex-wrap justify-center gap-1 p-0 phone:mt-2';

export const roleUseClass = 'rounded-sm border border-solid border-hairline bg-surface-raised px-2 py-1 text-xs text-ink';
