import { DocsMarkdown } from "@/components/DocsContent";
import { createMetadata } from "@/lib/metadata";

export const metadata = createMetadata({
  title: "Search — How it Works",
  description: "How search works in PageSpace: ⌘K search, @-mentions, title matching rules, and what search doesn't cover.",
  path: "/docs/features/search",
  keywords: ["search", "find", "mentions", "autocomplete", "how it works"],
});

const content = `
# Search

Find pages and people from anywhere with **⌘K** (Ctrl-K on Windows and Linux), from the \`@\` autocomplete inside documents and channels, and from anything you ask an AI agent.

## What you can do

- Press **⌘K**, or click the magnifying glass on the rail, and type part of a page's title.
- Search the drive you're in, or switch to **All workspaces** to search every drive you can reach.
- Find people by name.
- Open search without typing to see recently updated pages.
- Type \`@\` inside a document or channel to pull up a live list of pages and people to link.
- Ask Imago or an AI agent to search for something — it can run text, regex, or glob patterns across every drive you've given it access to.

## How it works

Search matches page titles and people's names. It covers the drive you're in, or every drive you can reach when you pick **All workspaces**, whether you own those drives or are a member.

Every result is filtered through a permission check before you see it. A page you don't have access to never appears, even if it matches perfectly. The same rule applies to the \`@\`-mention picker and to AI-run searches — the search runs against the whole drive, then the results get filtered down to what you (or the agent) can actually open.

Every word you type has to appear in the title. Searching *alpha budget* matches a page called *Project Alpha Budget Q3*, in any word order. Exact title matches come first, then titles that start with what you typed, then titles that contain it; shorter titles are favoured.

The \`@\`-mention picker uses the same title rules. When your query is empty it falls back to the most recently updated pages in the current drive, so you can pick recent work without typing.

AI agents get stronger tools than the search box. In a chat they can pattern-match with regex, glob across page paths in a drive, or sweep every drive you've given them access to in one pass — useful for finding a quote whose exact wording you've half-forgotten.

## Good to know

- **Search doesn't read inside pages.** To find words in a document, a sheet, a canvas or a code page, ask Imago or an AI agent.

## Related

- [Pages](/docs/features/pages) — the page types search can find by title.
- [Drives & Workspaces](/docs/features/drives) — what **All workspaces** covers.
- [AI in your Workspace](/docs/features/ai) — regex, glob, and cross-drive search through an agent.
- [Channels](/docs/page-types/channel) — where \`@\`-mentions are used.
`;

export default function HowItWorksSearchPage() {
  return <DocsMarkdown content={content} />;
}
