import { useEffect, useRef } from 'react';
import { useCurrentPersonId } from '@/lib/auth/current-person';
import { useOnboardingHandoffStore, type PendingRequest } from '@/stores/useOnboardingHandoffStore';

/**
 * Sends the first request onboarding queued, once `ready`.
 *
 * Subscribed to the store rather than reading it once: normally the global conversation already exists by the time the
 * user finishes the modal, so an effect keyed only on `ready` would have run, found nothing, and never run again.
 *
 * `claim()` clears the request as it returns it, so a remount can never re-send; the ref closes the same window within
 * one mount. A request whose send failed is put back rather than lost, and tried again the next time the assistant
 * opens: putting it back also wakes this effect, so trying again at once would repeat a refusal without end.
 */
export function useOnboardingHandoff({ ready, send }: { ready: boolean; send: (request: PendingRequest) => Promise<unknown> }): void {
  const pendingRequest = useOnboardingHandoffStore((s) => s.pendingRequest);
  const personId = useCurrentPersonId();
  const triedRef = useRef(false);
  // Recreated every render; depending on it would re-run the effect constantly.
  const sendRef = useRef(send);
  sendRef.current = send;

  useEffect(() => {
    useOnboardingHandoffStore.getState().hydrate();
  }, []);

  useEffect(() => {
    if (triedRef.current || !pendingRequest || !ready) return;
    const request = useOnboardingHandoffStore.getState().claim();
    if (!request) return;
    triedRef.current = true;
    void (async () => {
      try {
        await sendRef.current(request);
      } catch {
        useOnboardingHandoffStore.getState().restore(request);
      }
    })();
  }, [pendingRequest, personId, ready]);
}
