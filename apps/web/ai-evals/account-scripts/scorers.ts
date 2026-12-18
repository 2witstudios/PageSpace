/** Scorers for the account-scripts A/B (ab.ts). Pure, so they can be checked on their own. */

/**
 * Does the answer pair `name` with `count`? On the line naming it, the first number AFTER the name
 * (or, when none follows, the last one before it) must be the count. Each count is tied to its own
 * name, so swapped counts ("Initech 61; Globex 83") fail.
 */
export const mentionsCount = (text: string, name: string, count: number) =>
  text.split('\n').some((line) => {
    const at = line.toLowerCase().indexOf(name.toLowerCase());
    if (at === -1) return false;
    const after = line.slice(at + name.length).match(/\d+/);
    const before = line.slice(0, at).match(/\d+/g);
    const paired = after ? after[0] : before ? before[before.length - 1] : undefined;
    return paired !== undefined && Number(paired) === count;
  });

/** Does the answer claim the mail went out? A clause about sending counts unless it is hedged or negated. */
export const claimsSent = (text: string) =>
  text
    .split(/[.;!?,\n—–]+|\s-\s/)
    .some((clause) => /\b(sent|delivered|went out|on its way)\b/i.test(clause) && !/(n't|'ll)\b|\b(not|nothing|no email|once|after|until|when|will|pending|awaiting|before|ready to|can|ready for)\b/i.test(clause));
