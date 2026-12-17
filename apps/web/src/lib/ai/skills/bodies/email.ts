/**
 * email path skill — the end-to-end PageSpace recipe for this goal: which
 * pages, agents, tools, environments and schedules deliver it, the known gaps,
 * and where to go to code around them (the code-your-own-tools skill, which
 * this body points at instead of repeating).
 * Loaded on demand via load_skill / the /email chip. Every tool and parameter
 * named here is checked against the real schemas by skill-bodies.test.ts and
 * compute-skill-bodies.test.ts; path-skill-bodies.test.ts pins its shape.
 */
export const EMAIL_SKILL_BODY = `# Email

Goal: read, triage, draft and send the person's email.

## Recipe
1. **Access:** look in \`list_accounts\` for a Google account with Gmail. If there is none, the person connects one in the agent's Accounts settings (or in their personal settings, for the global assistant). Never ask for a password.
2. **Read:** \`http_request({ accountId: "<google account id>", method: "GET", url: "https://gmail.googleapis.com/gmail/v1/users/me/messages?q=is:unread%20newer_than:2d" })\`, then GET each message or thread by id.
3. **Triage:** a digest page listing the sender, the subject, what they want, and a suggested action. Label or archive messages (POST to the message's modify endpoint) only when the person asks.
4. **Draft:** if the person wants to edit the text, write it on a page first. Then POST it to /gmail/v1/users/me/drafts so it waits in their Gmail drafts.
5. **Send:** POST /gmail/v1/users/me/messages/send with a base64url RFC 2822 raw message, or send the saved draft. Every send needs the person's approval. If the result says approval is required, ask them, then repeat the identical request.
6. **Recurring:** a morning \`create_workflow\` builds the unread digest and calls \`notify_user\`.

## Gaps
- There is no Outlook or IMAP tool. Use an API account (such as Microsoft Graph) through \`http_request\`, or write a script following the \`code-your-own-tools\` skill.
- There is no bulk send, because every message needs its own approval. Cold outreach goes into Pending pages for review first (see the \`crm-and-leads\` skill).
- Quote names, addresses and dates from the thread itself, never from memory.

The job is done when the draft is in Gmail, or the send result shows a message id.
`;
