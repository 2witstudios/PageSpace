/** Why a pattern search has no answer: every search gives it as an empty result with this message and these steps. */
export class PatternSearchError extends Error {
  constructor(message: string, readonly nextSteps: string[]) {
    super(message);
    this.name = new.target.name;
  }
}
