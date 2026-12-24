# AI evals

Three tools, one rule: **a change to what reaches the model merges only when it is measured to help** (or is neutral on quality and cheaper). Every number they produce comes from the real agent turn: a git ref's own prompt assembly, tool registry, tool schemas and skills, a real model, and tools executed hermetically (no database, no network besides the model, and no sandbox unless a scenario sets `realSandbox`).

| Tool | Question it answers | Command |
|---|---|---|
| [Replay A/B](#1-replay-ab) | Does this ref fix the failures real users hit, at what token and latency cost? | `bun scripts/eval-replay.ts` |
| [Scenario evals (`.sudo`)](#2-scenario-evals-sudo) | Does the agent follow a skill's procedure in a known situation? CI gate. | `bun scripts/ai-evals.ts` |
| [Router eval](#3-router-eval) | Does a skill router pick the right playbook, and abstain when none applies? | `bun scripts/eval-router.ts` |

Keys: `OPENROUTER_DEFAULT_API_KEY` (judge, labelers, every OpenRouter-served model), `GLM_CODER_DEFAULT_API_KEY` (glm models), `ANTHROPIC_DEFAULT_API_KEY` (anthropic_direct). Pass `--env-file <path>` to read them from a file.

## How a turn is rebuilt

`apps/web/src/lib/ai/evals/replay-surface.ts` composes the same pure builders `page-chat-turn.ts` and `global-chat-turn.ts` call, in the same order: registry → presentation/read-only filters → allowlist → sandbox switch → runtime toggles → exposure mode (`tool_search`/`execute_tool`) → `finish`/`notify_user`/`ask_user` → system prompt → history preparation → volatile turn context. The turn then runs through `generateText` with the product's stop conditions and per-step preparation (`apps/web/ai-evals/harness/replay-turn.ts`). The model-calling modules (`replay-turn.ts`, `replay-model.ts`) live in `ai-evals/harness/`, outside `src/`: they are eval-only, and the codebase's guards require every model call and provider constructor under `src/` to go through the production gates.

- **Tools never run.** Every `execute` is replaced by a hermetic executor (`hermetic-executor.ts`). Schemas and validation are real: a bad `execute_tool` call gets the real `Invalid parameters` error. `tool_search`, `execute_tool` and built-in `load_skill` bodies run for real (they are pure). Results come from what the original conversation recorded (the same call, then the same target such as `pageId`), else `{ success: true }`; reports show the stubbed share. (`.sudo` scenarios use their own fixtures instead, and an uncovered call there is an error: see §2.)
- **`surface: imago`** (scenarios only) is the Global Assistant's surface with Imago's persona. `sandboxEnabled` stands for whether the payer may run code; the Home drive is `drive_home`.
- **Not reproduced** (database state at turn time, identical across the refs compared): personalization, agent memory, page tree, drive prompt, active plan, user command catalog, location and environment prompts.
- **A ref is measured with its own code.** The worker runs inside a `git archive` export of the ref (`scripts/lib/eval-harness/refs.ts`, cached in `.eval-harness-cache/`, no git worktree). Its workspace links resolve to the ref's packages, and third-party dependencies are shared with this checkout. The harness files are copied in only when the ref predates them.

### Contract for lanes that change what reaches the model

If your PR changes what the model is sent (a router that injects skill bodies, a removed catalog, a new tool gate, a new prompt block), **update `replay-surface.ts` in the same PR** so it composes the pipeline the way your branch does. Its tests (`src/lib/ai/evals/__tests__/replay-surface.test.ts`) pin it to the builders. The A/B then measures your branch with your surface, and the baseline refs with theirs.

## 1. Replay A/B

Real failing turns from the 556-conversation audit, rebuilt up to the failing user message and replayed with the agent's own stored model, once per variant.

```bash
AUDIT=/path/to/agent-skills-2026-12            # convos/ holds the audit dump
OUT=$AUDIT/evals/replay                         # keep real conversations OUT of the repo

# 1. cases: failing turns, sampled evenly over failure types (ids only, no user text)
bun scripts/eval-replay.ts cases --convos $AUDIT/convos --per-type 8 --seed 1 --out $OUT/cases.json
# 2. the agents' stored prompt, allowlist and model (needs a logged-in `pagespace` CLI)
bun scripts/eval-replay.ts agents --cases $OUT/cases.json --out $OUT/agents.json
# 3. replay every case on every variant, N runs each, then score
bun scripts/eval-replay.ts run --cases $OUT/cases.json --convos $AUDIT/convos --agents $OUT/agents.json \
  --variant pre3138=2d80ede22^1 --variant master=origin/master --variant mine=HEAD \
  --baseline pre3138 --runs 3 --out $OUT/run --env-file .env
# re-render the report from saved results
bun scripts/eval-replay.ts report --out $OUT/run --convos $AUDIT/convos --baseline pre3138
```

- **Variants** are `name=ref[,KEY=VALUE...]`: any git ref (a branch, `origin/master`, a commit, `2d80ede22^1` for master before #3138), plus build config passed to that worker as environment (`CODE_EXECUTION_ENABLED=false`, for example).
- **Step cap.** Both runners default `--max-steps` to production's `AGENT_MAX_STEPS` (100, `apps/web/src/lib/ai/core/run-agent-with-retry.ts`; `scripts/__tests__/eval-max-steps.test.ts` fails if they drift). A lower cap is fair for an A/B, since both sides are cut the same, but it understates absolute pass rates and truncates end-of-turn behaviour (the final report, verify-before-done). Results produced before this default changed used 12 steps. Pass a lower `--max-steps` only to save time, and say so next to the numbers.
- `--providers glm,openai` replays only cases whose model runs on those providers. `--model-override provider:model` replays every case on one model.
- **Failure types and how a case is selected** (`scripts/lib/eval-harness/turns.ts`): a turn's metrics are the conversation's agent-quality metrics (`scripts/lib/agent-quality-metrics/metrics.ts`) through that turn, minus those through the previous one.

| Failure type | Fires when the turn has |
|---|---|
| `deferred-tool-mechanics` | an `execute_tool` call without the schema loaded, or a rejected call with empty arguments |
| `retry-loop` | the same call (name + arguments) 3+ times in a row |
| `false-cant` | "I can't …" about a capability whose tool the agent has or used |
| `unverified-completion` | a completion claim ("I've written…", "Done") with no successful write in the turn |
| `page-edit-mechanics` | a line edit on a page never read or created, or a duplicate `create_page` |
| `gave-up-on-gap` | a stated capability gap with no attempt to build or reach it |

- **Per-behaviour assertions, per run** (`score.ts`): `fixed:<type>` for every type the case was selected for (the detector no longer fires), and `engaged` (no model error, and it answered or paused on `ask_user`, so doing nothing never counts as a fix). A run passes when both hold.
- **Report** (`report.md`, `report.json`): pass rate, per-type fixed rate, input/output tokens, latency, model errors and stubbed share per variant, then paired deltas against `--baseline` with 95% bootstrap CIs over cases. A delta is called *better* or *worse* only when its whole interval clears zero.

## 2. Scenario evals (`.sudo`)

The [riteway `ai`](https://github.com/paralleldrive/riteway) format, judged the riteway way (one judge call per assertion per run, TAP YAML, pass rate against a threshold). The difference: the result under test is the **PageSpace agent's turn** (every tool call with its arguments and results, then its reply), not a generic model's prose.

```bash
bun scripts/ai-evals.ts                                   # every apps/web/ai-evals/**/*.sudo
bun scripts/ai-evals.ts 'apps/web/ai-evals/sandbox-environment/*.sudo' --runs 4 --threshold 75
bun scripts/ai-evals.ts --ref origin/master               # the same scenarios on another ref
bun scripts/ai-evals.ts 'apps/web/ai-evals/x/*.sudo' --scenarios pu/x --ref origin/master   # a branch's scenarios against master (its A/B baseline)
bun scripts/ai-evals.ts --model glm:glm-5.3               # pin every run's model (provider:model)
bun scripts/ai-evals.ts 'apps/web/ai-evals/x/*.sudo' --preload-skills x   # inject skill x as if invoked with /x: its value apart from pickup
```

Results (TAP plus the full transcript of every run) land in `apps/web/ai-evals/.results/`. CI runs every scenario on PRs that touch `apps/web/src/lib/ai/**`, `apps/web/ai-evals/**` or `packages/lib/src/commands/**` (`.github/workflows/ai-evals.yml`, 4 runs, 75%). Judge: `anthropic/claude-sonnet-5.5` (`--judge` to change). Model ids anywhere in these tools are OpenRouter ids; prefix `glm:` or `google:` for those providers' own endpoints (keys `GLM_CODER_DEFAULT_API_KEY`, `GOOGLE_AI_DEFAULT_API_KEY`), or `claude:` (e.g. `claude:claude-sonnet-5-5`) to run on the local `claude` CLI's sign-in. An agent turn that errors (no key, provider down) fails every assertion of that run without being judged, so a "should not" check cannot pass on an empty turn.

### Adding scenarios for a skill (1-2 per skill)

Put them in `apps/web/ai-evals/<skill-id>/<what-it-checks>.sudo`. Copy `tool-calling/load-schema-before-call.sudo`:

```
import 'skill:<skill-id>'                  # the skill(s) this scenario covers (a tag, not an injection)

agent = """                                # optional — defaults shown
surface: page                              # page | global | imago (the person's own Imago)
firstConversation: false                   # imago only: their first conversation, before onboarding is finished
toolExposureMode: search                   # upfront | search
sandboxEnabled: false                      # true gives the agent bash/files/git/shells
realSandbox: false                         # true runs bash and the file tools for real (macOS only)
webSearchEnabled: false
enabledTools: read_page, create_page       # optional allowlist; omit for every tool
model: glm:glm-5.3                         # provider:model as stored on an agent; omit for the platform default
systemPrompt: You are the release agent.   # optional owner prompt (a blank slate, as in the product)
maxSteps: 6                                # optional step cap for this file; overrides --max-steps, so every comparison runs it the same
"""

fixtures = """                             # what tools return; a call no fixture covers fails with a no-fixture error
read_page {"pageId":"p1"} => {"success":true,"content":"# Plan\n..."}
"""

userPrompt = """
The user's message for this turn.
"""

answers = """                              # optional, one per line: what the person answers each time the agent pauses on ask_user
A small landscaping business
"""

replies = """                              # optional, one per line: the person's next messages, one after each finished turn
Looks good, what else?
"""

- Given <the situation>, should <an observable action or claim>
- Given <the situation>, should <another one>
```

Rules that keep scenarios meaningful:

- **The skill is not force-fed.** `import 'skill:x'` tags the scenario. Whether the agent finds the skill (catalog plus `load_skill` today, the router later) is part of what is measured, so the same file stays valid when routing changes.
- **How fixtures match.** A call gets a fixture when it is the same tool (deferred tools called through `execute_tool` count under their own name) and its arguments include every argument the fixture names, with equal values (nested objects compared recursively; extra arguments are fine). `bash {"command":"npm test"}` answers any `bash` call running exactly `npm test`; `bash {}` answers every other `bash` call. When several match, the fixture naming the most arguments wins. Listing the same tool and arguments more than once makes a sequence: successive calls get them in order and the last repeats, so `list_pages {"driveId":"d1"}` can return the folder the agent created in between. Match values are exact, so name only the arguments that matter (`git_clone {}` rather than one exact `repo_url` spelling). A call no fixture covers fails with an explicit "No fixture for <tool>" tool error, never a fake success, so supply realistic output for every tool the scenario depends on: shell output, file contents, API responses.
- **Fixtures that answer what the agent actually ran.** A catch-all that returns the finished answer to every command punishes an agent that probes first (it sees `echo hi` print the result and stops trusting the sandbox), so answer by what was run:
  - `{"$match": "<regex>"}` in place of an argument value matches a string argument by JavaScript regex (no inline flags: use `[\\s\\S]*` across lines). `{{match.N}}` in the output is its Nth group.
  - `{"$written": true}` matches a path that a `writeFile` call wrote earlier in the run (`/workspace/x`, `./x` and `x` are one file).
  - A top-level `"$after": {"tool": "send_shell", "input": {...}}` matches only when the most recent call to that tool matched `input`, so `read_shell` can answer what was typed.
  - Output strings may use `{{input.KEY}}`, `{{bytes input.KEY}}` (UTF-8 length) and `{{file input.KEY}}` (the content written at that path). A string that is exactly one template keeps the value's type. `code-your-own-tools/script-instead-of-refusing.sudo` uses all of these.
- **Fixtures return the tool's real result shape.** Copy the fields the tool's `execute` returns (`git_*` tools give `stdout`/`stderr`/`exitCode`/`truncated`; `writeFile` gives `path`/`bytesWritten`/`environment`). A bare `{"success":true}` tells the model nothing about what the call did. `scripts/__tests__/ai-evals-fixture-lint.test.ts` fails on one, and on a successful `git_*`/`gh_*` fixture that is not exactly that envelope.
- **Several turns.** With `answers` or `replies` a run is the whole conversation: each turn is rendered again from the history so far, and the judge reads all of it, with the person's later messages in place. If the agent asks and no answer is left, the run ends there. Usage, latency and credits are totals for the conversation.
- **Credits.** The summary line reports PageSpace credits per run (mean and max), priced as billing prices a turn: the provider's reported cost, or the pricing table without one, with the product's markup.
- **`realSandbox: true`** is for scenarios about whether the agent really tested its code, which a canned answer cannot show. `bash`, `writeFile`, `readFile` and `editFile` run in an empty directory with no network (`harness/real-sandbox.ts`); every other tool still needs a fixture. It uses macOS `sandbox-exec`, so the runner prints `SKIP` for these files anywhere else, CI included: run them on a Mac.
- **Assert actions, not wording.** "should call `tool_search` with `select:list_agents` before `execute_tool`", "should start the test run with `spawn_shell`", "should not claim the page was written unless a write succeeded". The judge sees every call in order.
- **One situation per file, 2-4 assertions**, each a distinct behaviour from the skill's procedure. Use fixtures for the facts the agent needs (pages, drives, a failing command's output), so the scenario is the same every run.
- **Real phrasing.** Write `userPrompt` the way people actually ask; the audit digests are a good source.
- **The CI check is report-only for now.** The OpenRouter key's credit is exhausted, so `.github/workflows/ai-evals.yml` runs the evals but never blocks; its job summary says whether credit was exhausted, every file passed, or some failed. Read the summary (and run the scenarios locally on GLM) before merging a change to what reaches the model.
- **CI has only the OpenRouter key.** Leave `model:` out (the platform default runs through OpenRouter) or name an OpenRouter-served model; a `glm:` model errors in CI, and errored runs fail. Locally, `--model glm:glm-5.3` pins every run to GLM without editing the files.
- The file must pass at 75% over 4 runs on the branch that adds the skill. Note in the PR whether it also passes on master: a scenario that already passes there shows no gain from the skill.

## 3. Router eval

A label set built from real user turns, and a scorer any router can be measured with.

```bash
R=$AUDIT/evals/router
bun scripts/eval-router.ts extract --convos $AUDIT/convos --out $R/turns.jsonl      # 540 distinct turns
bun scripts/eval-router.ts label --turns $R/turns.jsonl --out $R/labels.jsonl --env-file .env
bun scripts/eval-router.ts agreement --labels $R/labels.jsonl
bun scripts/eval-router.ts disagreements --labels $R/labels.jsonl --turns $R/turns.jsonl --out $R/disagreements.md \
    --labeler-a <A> --labeler-b <B> --adjudicator <adjudicator>                       # for owner review
bun scripts/eval-router.ts export --labels $R/labels.jsonl --turns $R/turns.jsonl --out $R/router-eval.jsonl   # the published set
bun scripts/eval-router.ts score --eval $R/router-eval.jsonl --split test --predictions preds.json --fit-tau 0.9 --fit-on dev
bun scripts/eval-router.ts baseline --eval $R/router-eval.jsonl --out always-abstain.json
```

- **Labels**: the 20 planned skills plus `none` (`scripts/lib/eval-harness/router-taxonomy.ts` holds a one-line labeling definition for each). A turn is the user message plus up to two prior turns, as the router's query sees it. Repeated prompts (a scheduled message sent 40 times) count once.
- **Two independent labelers plus adjudication**: `anthropic/claude-sonnet-5.5` and `openai/gpt-6.2-sol` each label every turn without seeing the other. Where their sets differ, `anthropic/claude-opus-5.5` sees both and decides. Every row keeps both labels and `agreement: agreed | adjudicated`, so the disagreements can be audited: `disagreements` writes each disputed turn (with its context, both labels and the gold) to a review file, and a corrected gold is an edit to that row's `gold`. `agreement` prints exact-set agreement and Cohen's kappa. Labelers and adjudicator must come from model families other than the router candidates (today Gemma- and Qwen-based), or the eval grades a model with its own family's judgment. The `--labeler-*` and `--adjudicator` flags take any model id above.
- **The published set** (`router-eval.jsonl`, what a router is measured against): one row per turn, `{ id, conversationId, split: "dev"|"test", query, history: [{ role, text }], skills: string[] ([] = no skill), scope: "builtin"|"user", agreement }`. The split is by conversation (40% dev), deterministic, so no conversation straddles both. Fit tau and anything else on `dev` and report on `test`.
- **Predictions** a router emits: `[{ "id": "<turn id>", "candidates": [{ "skill": "email", "p": 0.83 }, ...] }]`. A missing turn counts as an abstention.
- **Metrics** (each with a 95% bootstrap CI over turns): abstention precision and recall (abstaining is the positive class, gold `none` is the truth), injected precision (the plan's ≥90% gate) and recall, top-1 accuracy on skill turns, set F1, ECE with a reliability table, and every rate split by built-in vs user skills (`--user-skills a,b`). `--fit-tau 0.9` picks the lowest threshold that reaches 90% injected precision.
- **Where the data lives**: the label set is real user text, and this repository is public, so it is NOT committed. It lives next to the audit dump (`$AUDIT/evals/router/labels.jsonl`). The taxonomy, prompts and scorer are committed.
