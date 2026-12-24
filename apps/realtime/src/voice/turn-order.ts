/**
 * Saves the turns of a call in the order they were spoken.
 *
 * A turn takes its place when it is spoken and is filled when its words are known. The person's words are written down
 * separately and may arrive after the reply, so a reply waits for the turn before it. A row takes its place in the chat
 * when it is saved, so saves run one at a time.
 */

/** Fills the turn: its save, or null when there is nothing to save. Only the first call counts. */
export type FillTurn = (save: (() => Promise<unknown>) | null) => void;

export type TurnOrder = {
  /** Takes the next place. With nothing before it, a turn filled at once is saved at once. */
  take(): FillTurn;
  /** Resolves when every filled turn that is not waiting for an earlier one is saved. */
  saved(): Promise<void>;
};

export const createTurnOrder = (onError: (error: unknown) => void): TurnOrder => {
  const turns: { save?: (() => Promise<unknown>) | null }[] = [];
  let busy = false;
  let running: Promise<void> = Promise.resolve();

  const run = async (): Promise<void> => {
    while (turns[0]?.save !== undefined) {
      const save = turns.shift()?.save;
      try {
        await save?.();
      } catch (error) {
        onError(error);
      }
    }
    busy = false;
  };

  return {
    take() {
      const turn: (typeof turns)[number] = {};
      turns.push(turn);
      return (save) => {
        if (turn.save !== undefined) return;
        turn.save = save;
        if (busy) return;
        busy = true;
        running = run();
      };
    },
    saved: () => running,
  };
};
