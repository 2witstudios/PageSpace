import { DocsMarkdown } from "@/components/DocsContent";
import { createMetadata } from "@/lib/metadata";

export const metadata = createMetadata({
  title: "Where Did X Go?",
  description: "The new PageSpace interface moved things around. Find where each part of the old dashboard, sidebars and settings lives now.",
  path: "/docs/where-did-it-go",
  keywords: ["new interface", "imago", "classic", "where did it go", "settings", "sidebar", "dashboard"],
});

const content = `
# Where Did X Go?

PageSpace has a new interface. Your drives, pages, messages and settings are all still there; this page shows where each one moved. Read [what changed and why](/blog/the-new-pagespace) for the bigger picture.

## The layout in one minute

- **The rail** runs down the left edge. At the top is your drive (click it to switch drives or pick **All drives**), then **Chat**, **Pages**, **Messages** and **Tasks**. Below a divider sit **Calendar** and **Console**. At the foot are **More**, **Drive settings** and your avatar.
- **The list** beside the rail shows whatever the rail item holds: the page tree, your channels and DMs, your task lists.
- **The page** opens in the middle, in tabs, like a browser.
- **Imago**, your assistant, sits beside whatever you open and already knows what you are looking at.

## Old place → new place

| You used to… | Now… |
|---|---|
| Land on the **dashboard** | Land in **Chat** with **All drives** selected |
| Switch drives in the **left sidebar's drive list** | Click the **drive at the top of the rail** |
| Browse the **page tree** in the left sidebar | Open **Pages** on the rail |
| Ask the **global assistant** in the right sidebar | Ask **Imago**, which sits beside every page |
| Open a **channel** | Open **Messages** on the rail |
| Open a **direct message** | Open **Messages**; DMs are listed there with channels |
| Open the **Tasks** dashboard | Open **Tasks** on the rail |
| Open the **Calendar** | Open **Calendar** on the rail, below the divider |
| Open the **Agents** dashboard | Open **Console** on the rail |
| Find **Workflows**, **Activity**, **Members** or **Trash** | Open **More** at the foot of the rail |
| Open a **drive's settings** | Click **Drive settings** at the foot of the rail |
| Open **Settings** | Click your **avatar**, then **Settings** |
| Change your **profile**, **display**, **notifications** or **hotkeys** | Avatar → **Settings** → **You** |
| Manage **agent accounts** or **commands** | Avatar → **Settings** → **AI** |
| See your **plan**, **billing**, **usage**, **wallets**, **storage** or **backups** | Avatar → **Settings** → **Plan & data** |
| Connect **integrations**, **Google Calendar** or **MCP** | Avatar → **Settings** → **Connections** |
| **Search** | Press **⌘K** (Ctrl-K on Windows and Linux) |

## Old links

Links to the old interface, in emails, bookmarks and other people's pages, open the same place in the new one.

## Need the old interface?

For a while, the old interface stays one click away: click your **avatar**, then **Classic PageSpace**. It will go away once the new one covers everything people still use it for, so if you reach for it, [tell us why](/contact).
`;

export default function WhereDidItGoPage() {
  return <DocsMarkdown content={content} />;
}
