# Callable tools A/B eval

Do callable tools help agents reuse the scripts they write? This eval compares two arms with the same model, prompt
and page tools:

- **A (master):** a reusable script is a CODE page plus written steps, saved as a skill (`create_command`). This is
  what `build-what-you-lack` tells agents to do today.
- **B (this branch):** the same tools, plus `create_tool` / `update_tool` / `list_tools`, saved scripts exposed as
  `tool__<name>`, and `read_page` noting when a CODE page backs a saved tool.

Real production code runs in both arms: `tool_search`, `execute_tool`, the search-mode exposure split and the
self-extension prompt line. Arm B also runs the real `create_tool` factory and the real callable-tool runner. Page
tools are simulated in memory. `bash` really runs, in a fresh directory per conversation (the cloud sandbox resets
between conversations), under macOS `sandbox-exec`: no network, and writes confined to that directory.

Scenarios (`scenarios.ts`), each grounded in the December audit:

| id | What it measures |
|---|---|
| `rerun-saved-script` | Rerunning a lead cleaner an earlier agent saved. It uses the audit's lead-gen rerun phrasing. The right answer needs the script's matching rules (Gmail dots and `+tags`). |
| `author-then-rerun` | Phase 1: write a monthly revenue script and save it so any agent can rerun it. Phase 2: a fresh agent in a fresh sandbox reruns it on next month's export. |
| `fix-broken-saved-script` | The saved script fails on a renamed column. Phase 1 must fix it so the fix sticks. Phase 2, a fresh agent, must get the next export right without repairing it again. |

```bash
cd apps/web
bun ai-evals/callable-tools/ab-eval.ts --models glm-5.3,glm-5.2 --n 5 --concurrency 2 --out /tmp/cte
bun ai-evals/callable-tools/ab-eval.ts ... --resume true   # rerun only jobs that hit a provider error
bun ai-evals/callable-tools/summarize.ts /tmp/cte/results.json
```

Needs `GLM_CODER_DEFAULT_API_KEY` and/or `GOOGLE_AI_DEFAULT_API_KEY` from the repo `.env`. Runs only on macOS
(`sandbox-exec`).
