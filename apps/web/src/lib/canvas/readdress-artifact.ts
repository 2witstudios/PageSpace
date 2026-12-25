/**
 * A published document at a new address: the same bytes, with the URLs the publish wrote into them updated. The page
 * itself is not read, so a site that moves keeps serving what its author published.
 *
 * `canonicalUrl` replaces the page's own URL in the head tags `renderCanvasDocument` writes (canonical, og:url,
 * JSON-LD); leave it out for a document without one, such as a 404 page. `from` → `to` replaces the site's origin wherever it appears, which covers links between its pages.
 */
export function readdressArtifact(
  html: string,
  { canonicalUrl, from, to }: { canonicalUrl?: string; from: string; to: string },
): string {
  const moved = from === to ? html : html.split(`${from}/`).join(`${to}/`);
  if (canonicalUrl === undefined) return moved;

  // The first canonical link is the renderer's: it writes the head, and only escaped text comes before it.
  const current = /<link rel="canonical" href="([^"]*)">/.exec(moved)?.[1];
  if (current === undefined) return moved;

  const origin = (url: string) => /^https?:\/\/[^/]+/.exec(url)?.[0] ?? url;
  return moved
    .replace(`<link rel="canonical" href="${current}">`, () => `<link rel="canonical" href="${canonicalUrl}">`)
    .replace(`<meta property="og:url" content="${current}">`, () => `<meta property="og:url" content="${canonicalUrl}">`)
    .replace(/<script type="application\/ld\+json">.*?<\/script>/s, (block) =>
      block
        .replace(/"url":"([^"]*)"\}/, () => `"url":"${origin(canonicalUrl)}"}`)
        .replace(`"url":"${current}"`, () => `"url":"${canonicalUrl}"`));
}
