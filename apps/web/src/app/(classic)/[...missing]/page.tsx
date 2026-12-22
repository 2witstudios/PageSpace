import { notFound } from 'next/navigation';

/**
 * Every address no other route claims. The app has two root layouts, (classic) and (imago), and
 * none above them, so Next has no layout to render its own not-found page in; this gives such an
 * address classic's (../not-found.tsx).
 */
export default function MissingPage(): never {
  notFound();
}
