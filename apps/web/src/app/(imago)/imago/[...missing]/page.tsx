import { notFound } from 'next/navigation';

/** An address under /imago no screen claims: a 404 in Imago's document, not classic's. */
export default function MissingPage(): never {
  notFound();
}
