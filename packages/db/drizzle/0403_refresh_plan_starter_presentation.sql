-- Refresh only untouched, installer-owned Plan starter pages. The whole-body
-- hash guards every line, and the starter has no author or recorded page edit.
UPDATE pages AS page
SET content = replace(replace(page.content, $starter$Show the user the plan and ask. Point them at the page — say where it lives so they can open and edit it. `open_page_pane` will surface it beside the conversation, but only inside an agent session with a pane grid; elsewhere it is a silent no-op, so **never say "I've opened it for you"** — say where it is instead.$starter$, $starter$Call `show_page` with the plan's page ID to attach its preview to the conversation, then ask for agreement. If the tool is unavailable or returns an error, give the user the page title and where it lives. Invite them to edit the plan before agreeing.$starter$), $starter$- **Don't** claim a pane opened. `open_page_pane` always reports success and often does nothing visible — tell the user where the page lives.$starter$, $starter$- Describe the presentation result accurately. Report a preview only after `show_page` returns a preview reference.$starter$),
    "contentRevision" = page."contentRevision" + 1,
    revision = page.revision + 1,
    "updatedAt" = now()
FROM commands AS command, users AS owner, drives AS home, pages AS folder
WHERE command.entry_page_id = page.id
  AND command.trigger = 'plan'
  AND command.type = 'document'
  AND command.user_id = owner.id
  AND command.created_by_id = owner.id
  AND command.created_at <= owner."starterSkillsInstalledAt"
  AND page."createdAt" <= owner."starterSkillsInstalledAt"
  AND home."ownerId" = owner.id
  AND home.kind = 'HOME'
  AND page."driveId" = home.id
  AND folder.id = page."parentId"
  AND folder."driveId" = home.id
  AND folder.type = 'FOLDER' AND folder.title = 'Skills' AND NOT folder."isTrashed"
  AND page.type = 'DOCUMENT' AND page.title = 'Plan' AND page."contentMode" = 'markdown'
  AND page."createdBy" IS NULL AND page."stateHash" IS NULL
  AND page.revision = 0 AND page."contentRevision" = 0 AND NOT page."isTrashed"
  AND encode(sha256(convert_to(page.content, 'UTF8')), 'hex') = 'b30224a09bcbca313bd0347d914bf2a71eaf019dc79d6a6048d9425943a9ff12';
