/** How long an answer waits for work that may go on after it. */
const BRIEFLY_MS = 2000;

/**
 * Wait for `work`, but not longer than a moment: closing thousands of pages goes on after the answer is sent. Only for
 * work that never rejects, in a server that keeps running.
 */
export async function waitBriefly(work: Promise<void>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([work, new Promise<void>((resolve) => { timer = setTimeout(resolve, BRIEFLY_MS); })]);
  clearTimeout(timer);
}
