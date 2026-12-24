/**
 * github-workflow skill body — code-shipped instructions for GitHub work through the credentialed git and gh tools (bash has no
 * GitHub credentials), correct PR review diffs, branch hygiene and repo rules.
 * Loaded on demand via load_skill / the /github-workflow chip. Every tool and
 * parameter named here is checked against the real schemas by
 * compute-skill-bodies.test.ts and skill-bodies.test.ts.
 */
export const GITHUB_WORKFLOW_SKILL_BODY = `# GitHub Workflow

Clone, branch, commit, push, review PRs, read CI and manage issues through the person's connected GitHub account. If the tools are deferred, load them first: \`tool_search\` with \`select:git_clone,git_checkout,git_commit,git_push,gh_pr_create\`, and copy parameter names from the schema (some are snake_case: \`repo_url\`, \`set_upstream\`).

## The one rule: \`bash\` has no GitHub credentials

\`git clone\`, \`git push\`, \`git fetch\` or \`gh ...\` in \`bash\` fail on auth or are refused with \`github_over_bash\`. Don't work around it (tokens in URLs, manual remotes). The git_* tools (\`git_clone\`, \`git_status\`, \`git_diff\`, \`git_checkout\`, \`git_add\`, \`git_commit\`, \`git_push\`, ...), \`gh_pr_create\` and \`gh_pr_checkout\` run in the sandbox with the person's auth; \`environmentId\` points them at another machine. Every other gh_* tool (\`gh_pr_*\`, \`gh_run_*\`, \`gh_issue_*\`, \`gh_repo_list\`, \`gh_search\`) calls GitHub directly and needs no sandbox; where it works on one repository it takes \`repo: "owner/app"\`. \`bash\` stays right for installs, tests and builds inside the clone.

Not connected? Ask the person to connect GitHub in Settings → Integrations.

Some agents instead have read-only API tools named like \`int__github__list_repos\`, \`int__github__get_repo_content\`, \`int__github__list_pr_files\` and \`int__github__compare_refs\`.

## Find the repo, don't ask

\`gh_repo_list({ limit: 50 })\` (or \`int__github__list_repos\`), or \`gh_search({ type: "repos", query: "name-fragment" })\`. Ask only when results are ambiguous.

## Clone, then pass \`cwd\`

\`git_clone({ repo_url: "https://github.com/owner/app.git", path: "app" })\`: HTTPS only, and always give \`path\`. Every call is a fresh process with \`cwd\` defaulting to \`/workspace\`: **pass \`cwd: "app"\` on every git_* call and \`gh_pr_create\`**, or you get "not a git repository". A fresh sandbox has no clone: check with \`git_status({ cwd: "app" })\`.

## Reviewing a pull request

- Start from the PR: \`gh_pr_view({ repo: "owner/app", number: 123 })\`, then \`gh_pr_diff\` (\`gh_pr_diff({ repo: "owner/app", number: 123 })\`), which GitHub computes against the merge-base, whatever the clone depth.
- **Never diff the tips** (\`git diff main feature\`): that shows main's later changes as the PR's. A local diff must be three-dot: \`git_diff({ base: "origin/main", head: "HEAD", cwd: "app" })\`.
- CI: \`gh_pr_checks({ repo: "owner/app", number: 123 })\`, logs via \`gh_run_view({ repo: "owner/app", runId: 456, log: true })\`.
- Post on the PR, not in chat: \`gh_pr_review({ repo: "owner/app", number: 123, action: "comment", body: "..." })\`; line comments with \`gh_pr_review_comment\`.

## Making a change

1. Read the repo's rules first: \`CLAUDE.md\`, \`AGENTS.md\`, \`CONTRIBUTING.md\`, the PR template. Follow them.
2. Branch before the first commit: \`git_checkout({ ref: "fix/login-redirect", create: true, cwd: "app" })\`. Never commit to the default branch (main/master), and never push to it.
3. Run the repo's real tests and linters through \`bash\`.
4. \`git_add({ all: true, cwd: "app" })\`, then \`git_commit({ message: "fix(auth): keep redirect after login", cwd: "app" })\`.
5. \`git_push({ set_upstream: true, cwd: "app" })\`, then \`gh_pr_create({ title: "...", body: "...", cwd: "app" })\` saying what, why and how you verified.

Update an open PR by pushing to its branch; don't open a second one. \`force: true\` (force-with-lease) only on your own feature branch.

## Verify before you report

Confirm with \`gh_pr_view\` or \`gh_pr_checks\` and quote the PR URL from the result. Not done while required checks fail: read the log, fix, push again, or report exactly what fails.
`;
