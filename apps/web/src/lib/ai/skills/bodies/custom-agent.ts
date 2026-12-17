/**
 * custom-agent skill body — Building path: a custom agent ("custom GPT"),
 * assistant or bot, or a team of agents. An agent is an AI_CHAT page whose
 * configuration is set with update_agent_config.
 */
export const CUSTOM_AGENT_SKILL_BODY = `# Custom agent

An agent is an AI_CHAT page. Its prompt, tools, model and context settings are its configuration, and where the page sits decides what it is near.

## Recipe

1. **Create it where it will work:** \`create_page\` with type AI_CHAT under the folder it serves, after checking no such agent exists (\`list_agents\`).
2. **Configure it** with \`update_agent_config\` (agentPath and agentId are required):
   - systemPrompt: its role, the pages it relies on, the output it produces, and what it must never do.
   - agentDefinition: one line other agents and people see.
   - enabledTools: only what the job needs. Omit to keep the current list; null restores every tool.
   - aiModel, sandboxEnabled when it must run code, visibleToGlobalAssistant, and includePageTree with pageTreeScope "children" to show it the pages beneath it.
3. **Give it memory:** a child DOCUMENT titled "Agent Memory" is injected into its prompt every turn. Seed it with the durable facts it needs.
4. **Give it knowledge:** reference pages go beneath it; long procedures live on a page its prompt tells it to read first.
5. **Test it on a real request:** \`spawn_session\` with agent set to its id and wait: true, read what it did, fix the prompt, and repeat until it gets it right.
6. **Accounts** (API keys, Google, SSH, website logins) are added by a person in the agent's Accounts settings. Tell the user exactly which ones to add.

## Teams of agents

- Hand work between agents with \`spawn_session\` and \`send_session\` (load_skill("agent-handoff")).
- A CHANNEL page is a shared room: agents post with \`send_channel_message\` and read the history with \`read_page\`.
- Run an agent on a schedule or when a task or event fires: load_skill("automation-scheduling").
`;
