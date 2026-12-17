/**
 * build-an-app skill body — Building path: an app, web app, prototype or code
 * feature built, run and shipped end to end. Hosting facts: dev-server preview
 * is auto-detected on known dev ports (packages/lib/src/services/sandbox/
 * preview/dev-preview-core.ts KNOWN_DEV_SERVER_PORTS) when the deployment
 * enables it; public app hosting (services/app-hosting) has no agent tool.
 */
export const BUILD_AN_APP_SKILL_BODY = `# Build an app

## Set up

- You need \`bash\`. If you don't have it, this agent's sandbox is off: ask the user to switch it on in the agent's settings, or hand the work to an agent that has one.
- Plan on a TASK_LIST page, one task per slice (load_skill("task-management")). Keep decisions and the spec on pages too: the sandbox is scratch space.
- Existing repo: \`git_clone\`, then \`git_checkout\` a new branch before the first commit. Remote git and pull requests only work through the git_*/gh_* tools (load_skill("github-workflow")).
- New project: scaffold it in /workspace, then \`git_init\` and \`gh_repo_create\` so the code has a home that outlives the sandbox.

## Build

- Run installs, builds, test suites and dev servers in a shell from \`spawn_shell\`, not a blocking call.
- Preview: start the dev server on its usual port (3000, 5173, 8000, 8080 and the like). Where the deployment has dev preview switched on, a preview pane opens for the signed-in user. Ask them to click through it.
- Test the real thing: run the suite and exercise the feature you built, then fix what fails before calling it done.
- Big job? Give each independent slice to a worker with \`spawn_session\` and sandbox: "new", with a self-contained brief (load_skill("agent-handoff")).

## Ship

- Push the branch and open a pull request with \`gh_pr_create\`; read CI with \`gh_pr_checks\`.
- Hosting: there is no agent tool that puts a server app on the public internet. Routes that work today: deploy to the user's own server with \`ssh_exec\` through an SSH account, run it on their computer (load_skill("local-computer")), or rebuild a simple front end as a CANVAS site (load_skill("website-or-form")). Tell the user which you chose and why.
`;
