import { useLayoutEffect, useRef } from 'react';
import { useRouter } from '@/imago/routing/navigation';
import { CLOSE_PAGE_INTENT } from '../drives/section-scope';
import { dispatch, transactions } from '../../store/transactions';

// Only the navigation that carries this one-time marker can apply its Imago preference.
// The committed address remains the section URL, including any existing scope query.

export function useClosePageNavigation(pathname: string, search: string) {
  const router = useRouter();
  const pending = useRef<string | null>(null);
  const committed = new URLSearchParams(search).get(CLOSE_PAGE_INTENT);
  const opensImago = pending.current !== null && pending.current === committed;

  useLayoutEffect(() => {
    const forget = () => { pending.current = null; };
    window.addEventListener('popstate', forget);
    return () => window.removeEventListener('popstate', forget);
  }, []);

  useLayoutEffect(() => {
    pending.current = null;
    if (committed === null) return;
    if (opensImago) dispatch(transactions.openImagoGround, undefined);
    const url = new URL(window.location.href);
    url.searchParams.delete(CLOSE_PAGE_INTENT);
    window.history.replaceState(null, '', url);
  }, [committed, opensImago, pathname, search]);

  const closePage = (href: string) => {
    const url = new URL(href, window.location.origin);
    const intent = crypto.getRandomValues(new Uint32Array(2)).join('-');
    pending.current = intent;
    url.searchParams.set(CLOSE_PAGE_INTENT, intent);
    router.push(`${url.pathname}${url.search}${url.hash}`, { scroll: false });
  };

  return { closePage, opensImago };
}
