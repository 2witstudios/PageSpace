import { notFound } from 'next/navigation';

/**
 * Every address no other route claims (`/` included, hence the optional catch-all, though
 * middleware sends that to /d). The app has two root layouts, (standalone) and (imago), and none
 * above them, so Next has no layout to render its own not-found page in; this gives such an
 * address Imago's (../not-found.tsx).
 */
export default function MissingPage(): never {
  notFound();
}
