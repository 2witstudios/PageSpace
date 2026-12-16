/**
 * github-workflow skill body — code-shipped instructions for GitHub work through the credentialed git and gh tools (bash has no
 * GitHub credentials), correct PR review diffs, branch hygiene and repo rules.
 * Loaded on demand via load_skill / the /github-workflow chip. Every tool and
 * parameter named here is checked against the real schemas by
 * compute-skill-bodies.test.ts and skill-bodies.test.ts.
 */
export const GITHUB_WORKFLOW_SKILL_BODY = `# GitHub Workflow

You can clone, branch, commit, push, open and review pull requests, read CI, and manage issues, all through the person's connected GitHub account. This skill covers which tools carry that account, how to review a PR correctly, and the repo hygiene that keeps your work mergeable.

If these tools are deferred here, load the ones you need first: \`tool_search\` with \`select:git_clone,git_checkout,git_commit,git_push,gh_pr_create\`. Copy parameter names from the schema it returns. They are snake_case on some tools (\`repo_url\`, \`set_upstream\`).

## The one rule: \`bash\` has no GitHub credentials

The sandbox's \`bash\` has no GitHub credentials. \`git clone\`, \`git push\`, \`git fetch\` and \`gh ...\` typed into \`bash\` either fail on auth or are refused with \`github_over_bash\`. Don't work around it (tokens in URLs, \`git init\` plus a manual remote). Use the dedicated tools. They run in the same sandbox and carry the person's connected GitHub auth:

- **Repo and history:** \`git_clone\`, \`git_status\`, \`git_diff\`, \`git_log\`, \`git_show\`, \`git_blame\`, \`git_fetch\`, \`git_pull\`
- **Changes:** \`git_checkout\`, \`git_branch\`, \`git_add\`, \`git_commit\`, \`git_reset\`, \`git_stash\`, \`git_merge\`, \`git_rebase\`, \`git_revert\`, \`git_push\`
- **Pull requests:** \`gh_pr_create\`, \`gh_pr_list\`, \`gh_pr_view\`, \`gh_pr_diff\`, \`gh_pr_checks\`, \`gh_pr_review\`, \`gh_pr_review_comment\`, \`gh_pr_comment\`, \`gh_pr_edit\`, \`gh_pr_thread_list\`, \`gh_pr_thread_resolve\`, \`gh_pr_merge\`, \`gh_pr_update_branch\`
- **CI:** \`gh_run_list\`, \`gh_run_view\`, \`gh_run_rerun\`, \`gh_workflow_list\`, \`gh_workflow_run\`
- **Issues and repos:** \`gh_issue_create\`, \`gh_issue_list\`, \`gh_issue_view\`, \`gh_issue_comment\`, \`gh_repo_list\`, \`gh_repo_view\`, \`gh_search\`

\`bash\` is still right for everything that isn't GitHub: installing dependencies, running tests, linting and builds, inside the clone.

If a git tool says GitHub isn't connected, ask the person to connect GitHub in Settings → Integrations. A push that touches \`.github/workflows\` can need a reconnect too. The \`git_push\` error says so.

## Without a sandbox: read-only GitHub tools

When this agent has a GitHub integration but no sandbox, the GitHub tools are named like \`int__github__list_repos\`, \`int__github__get_repo_content\`, \`int__github__list_pr_files\`, \`int__github__compare_refs\` and \`int__github__create_issue_comment\`. They call the GitHub API directly, with nothing to clone. If you have the git_*/gh_* tools, use those instead.

## Find the repo, don't ask for it

Before you ask "which owner/repo?", look it up: \`gh_repo_list({ limit: 50 })\` (or \`int__github__list_repos\`). Use \`gh_search({ type: "repos", query: "name-fragment" })\` to search by name. Ask only when the results are genuinely ambiguous.

## Clone, then pass \`cwd\` everywhere

\`\`\`
git_clone({ repo_url: "https://github.com/owner/app.git", path: "app" })
\`\`\`

- HTTPS URLs only. Leave out \`path\` and the repo is cloned into \`/workspace\` itself, which collides with anything else there. Give it a folder name.
- Every git_*/gh_* call is a fresh process, and \`cwd\` defaults to \`/workspace\`. **Pass \`cwd: "app"\` (or \`"/workspace/app"\`) on every call** that should run inside the clone. Leaving it out is the most common cause of "not a git repository".
- A new conversation or a scheduled run usually starts with an empty \`/workspace\` (see the \`sandbox-environment\` skill). Check with \`git_status({ cwd: "app" })\` and re-clone if it's missing.
- \`depth\` speeds up the clone of a big repo, and every branch ref is still fetched. A shallow clone still makes local diffs across distant history unreliable (see the next section).

## Reviewing a pull request correctly

- **Start from the PR, not from local branches:** \`gh_pr_view({ number: 123, cwd: "app" })\` for the description, CI state and changed-file counts, then \`gh_pr_diff({ number: 123, cwd: "app" })\` for the diff. \`gh_pr_diff\` is computed by GitHub against the merge-base. It's always correct and unaffected by clone depth.
- **Never diff the tips** (\`git diff main feature\`, or two SHAs on a shallow clone). That shows every change on main since the branch forked as if the PR made it. If you need a local diff, \`git_diff({ base: "origin/main", head: "HEAD", cwd: "app" })\` is three-dot (merge-base to head), which is the right shape.
- Read CI with \`gh_pr_checks({ number: 123, cwd: "app" })\`, and the failing run's log with \`gh_run_view({ runId: 456, log: true, cwd: "app" })\`, where \`runId\` comes from \`gh_run_list\`.
- Post findings with \`gh_pr_review({ number: 123, action: "comment", body: "..." })\` (or \`action: "approve"\` / \`action: "request_changes"\`), and line comments with \`gh_pr_review_comment\` (\`path\`, \`line\`, and \`commit_id\` set to the head SHA from \`gh_pr_view\`). Don't paste a review into chat when the person asked for it on the PR.
- To check out the PR and run its tests: \`gh_pr_checkout\`, then the test command through \`bash\` with \`cwd\`.

## Making a change: branch hygiene

1. **Read the repo's rules first:** \`CLAUDE.md\`, \`AGENTS.md\`, \`CONTRIBUTING.md\`, the PR template. They often require a specific package manager, changelog fragments instead of editing \`CHANGELOG.md\` directly, commit-message formats, or test commands. Follow them. They're the reviewer's checklist.
2. **Branch before the first commit:** \`git_checkout({ ref: "fix/login-redirect", create: true, cwd: "app" })\`. Never commit to the default branch (main/master), and never push to it.
3. Make the change, then run the repo's real tests and linters through \`bash\`. A grep over the source is not a test.
4. \`git_add({ all: true, cwd: "app" })\` (or \`paths: [...]\` for specific files), then \`git_commit({ message: "fix(auth): keep redirect after login", cwd: "app" })\`.
5. \`git_push({ set_upstream: true, cwd: "app" })\`.
6. \`gh_pr_create({ title: "...", body: "...", cwd: "app" })\`. Say what changed, why, and how you verified it.

To update an open PR, push to its branch again. Don't open a second PR. \`force: true\` (it uses force-with-lease) is allowed on your own feature branch after a rebase, and refused on the default branch. Don't force-push a branch someone else is working on.

## Verify before you report

- After pushing, confirm with \`gh_pr_view\` or \`gh_pr_checks\`. Quote the PR number and URL from the tool result, never from memory.
- Don't call the work done while required checks are failing. Read the log, fix it, and push again, or report exactly what's failing.
- If a tool errors, read its \`reason\` before retrying. The same call with the same arguments usually fails the same way.

## Saving repeat work

If you'll do a GitHub chore again (a release checklist, a triage pass, a weekly dependency bump), write the steps to a page and register it with \`create_command\`. To run it on a schedule, use \`create_workflow\` (see the \`automation-scheduling\` skill). The scheduled run starts in a fresh sandbox, so put the clone step in its instructions.
`;
