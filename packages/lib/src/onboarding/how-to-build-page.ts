import { and, eq, isNull } from '@pagespace/db/operators'
import type { db } from '@pagespace/db/db'
import { pages } from '@pagespace/db/schema/core'
import { createId } from '@paralleldrive/cuid2'

/**
 * "How to build here": the one page a new account's Home starts with. It holds the
 * three building habits Imago teaches in the first conversation, so a person who
 * skipped that has them too. It promises nothing an account might not be able to do:
 * writing a tool runs code, which not every plan includes.
 */
export const HOW_TO_BUILD_TITLE = 'How to build here';

export const HOW_TO_BUILD_CONTENT = `Everything here is a page: your agents, the tools they use and the work they do. You build by telling Imago what you need. These three habits help.

## 1. Give each agent one job

Think about who you need, not what to type. An agent with one clear job is easier to trust and easier to fix. Start rough. You can change it with a sentence, or open its page and edit it yourself.

Try: *I need someone to keep track of my clients.*

## 2. If the tool doesn't exist, describe it

When an agent can't do something, say what is missing. Imago can often do it with what is already here. Where your plan can run code, it can write a new tool and test it with you.

Try: *What would this agent need to check my calendar before it replies?*

## 3. Set the rules, then let go

Decide what an agent does alone, what it checks with you, and when it runs. Loosen that as you come to trust it.

Try: *Do this every Friday, and ask me before anything goes out.*

## Where things are

- **Chat** is Imago, full screen.
- **Pages** is everything in the drive.
- **Messages** is for talking to people, and to agents.
- **Tasks** shows every task, from every list.
- **Calendar** shows dates and what's coming up.
- **Console** shows your agents and what they're doing now.

This page is yours. Change it or delete it.
`;

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** Put the page at the top of this Home, unless one is already there. */
export async function ensureHowToBuildPage(homeDriveId: string, tx: Tx): Promise<void> {
  const [existing] = await tx
    .select({ id: pages.id })
    .from(pages)
    .where(and(
      eq(pages.driveId, homeDriveId),
      eq(pages.title, HOW_TO_BUILD_TITLE),
      isNull(pages.parentId),
      eq(pages.isTrashed, false),
    ))
    .limit(1)
  if (existing) return
  const now = new Date()
  await tx.insert(pages).values({
    id: createId(),
    title: HOW_TO_BUILD_TITLE,
    type: 'DOCUMENT',
    driveId: homeDriveId,
    content: HOW_TO_BUILD_CONTENT,
    contentMode: 'markdown',
    isTrashed: false,
    position: 1,
    createdAt: now,
    updatedAt: now,
  })
}
