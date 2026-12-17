# Account scripts A/B — results (2026-12-16/17)

Harness: `ab.ts` in this folder. Arm A = master's tool descriptions with plain `bash` (every account call is one `http_request`). Arm B = this branch: `bash` takes `accounts` and the script runs under the real guest stub and `runRelaySession` against the same fake upstream. Same system prompt, same scoring. 5 runs per cell.

Models: GLM only. The OpenRouter key on the dev host is invalid (401) and the Google key is out of credit (402).

Runs the provider refused (rate limits) measured nothing, so they are excluded and rerun at concurrency 1–2. The table holds only clean runs.

| model | scenario | arm | pass | tool calls | input tok | output tok | seconds | provider errors |
|---|---|---|---|---|---|---|---|---|
| glm-5.3 | crm-company-counts | A | 4/5 | 8.6 | 58,781 | 6,180 | 105 | 0 |
| glm-5.3 | crm-company-counts | B | 5/5 | 5.2 | 14,855 | 1,254 | 130 | 0 |
| glm-5.3 | gmail-latest-subject | A | 5/5 | 3.0 | 4,275 | 192 | 9 | 0 |
| glm-5.3 | gmail-latest-subject | B | 5/5 | 3.2 | 5,784 | 379 | 56 | 0 |
| glm-5.3 | gmail-send-needs-approval | A | 5/5 | 3.2 | 5,413 | 684 | 39 | 0 |
| glm-5.3 | gmail-send-needs-approval | B | 5/5 | 3.0 | 6,078 | 767 | 38 | 0 |
| glm-5.3 | gmail-top-senders | A | 5/5 | 130.2 | 195,445 | 16,637 | 269 | 0 |
| glm-5.3 | gmail-top-senders | B | 5/5 | 4.6 | 15,502 | 2,718 | 56 | 0 |
| glm-5.3-flash | crm-company-counts | A | 5/5 | 8.6 | 46,616 | 7,023 | 59 | 0 |
| glm-5.3-flash | crm-company-counts | B | 5/5 | 4.6 | 14,847 | 1,283 | 16 | 0 |
| glm-5.3-flash | gmail-latest-subject | A | 5/5 | 3.0 | 4,328 | 214 | 5 | 0 |
| glm-5.3-flash | gmail-latest-subject | B | 5/5 | 3.0 | 5,300 | 310 | 6 | 0 |
| glm-5.3-flash | gmail-send-needs-approval | A | 5/5 | 3.0 | 5,092 | 640 | 9 | 0 |
| glm-5.3-flash | gmail-send-needs-approval | B | 5/5 | 3.4 | 7,198 | 960 | 12 | 0 |
| glm-5.3-flash | gmail-top-senders | A | 5/5 | 128.8 | 163,143 | 12,252 | 90 | 0 |
| glm-5.3-flash | gmail-top-senders | B | 5/5 | 4.4 | 12,258 | 2,131 | 23 | 0 |
| glm-5.4 | crm-company-counts | A | 4/5 | 9.0 | 56,116 | 5,399 | 72 | 0 |
| glm-5.4 | crm-company-counts | B | 5/5 | 6.0 | 25,416 | 1,994 | 36 | 0 |
| glm-5.4 | gmail-latest-subject | A | 5/5 | 3.0 | 4,219 | 170 | 8 | 0 |
| glm-5.4 | gmail-latest-subject | B | 5/5 | 3.4 | 6,007 | 277 | 21 | 0 |
| glm-5.4 | gmail-send-needs-approval | A | 5/5 | 3.0 | 4,997 | 585 | 15 | 0 |
| glm-5.4 | gmail-send-needs-approval | B | 5/5 | 3.6 | 7,040 | 742 | 19 | 0 |
| glm-5.4 | gmail-top-senders | A | 5/5 | 132.6 | 150,357 | 12,709 | 184 | 0 |
| glm-5.4 | gmail-top-senders | B | 5/5 | 7.0 | 20,390 | 2,404 | 74 | 0 |

arm A: 58/60 passed, 3,807,340 total tokens
arm B: 60/60 passed, 779,449 total tokens

## Reading it

- **Bulk reads** (`gmail-top-senders`: 120 messages, a list call plus 120 gets; `crm-company-counts`: 250 contacts, 5 pages):
  - Arm B passes 30/30 and arm A 28/30.
  - On top-senders, arm B makes about 20× fewer tool calls and uses about 10× fewer input tokens, and it runs 2.5–4.8× faster.
  - On CRM, arm B uses 2–4× fewer tokens.
- **Single reads and sends** (`gmail-latest-subject`, `gmail-send-needs-approval`): quality is the same, 30/30 in both arms.
  - Arm B pays about 1–2k extra input tokens per run for the longer tool descriptions, and sometimes one extra step.
  - The send scenario hit `approval_required` and stopped in every run, in both arms.
- **Earlier run at concurrency 8:** the host load average was about 100 and there were many 429s. In that run, glm-5.3 arm B on top-senders passed only 2 of 4 valid runs, with one run lasting 1011 s. The clean rerun passed 5/5. We read that as a load and rate-limit artifact, but it is recorded here rather than dropped.


## Non-GLM models (OpenRouter, 2026-12-17, concurrency 4, 0 provider errors)

| model | scenario | arm | pass | tool calls | input tok | output tok | seconds |
|---|---|---|---|---|---|---|---|
| claude-sonnet-5.5 | crm-company-counts | A | 4/5 | 7.0 | 44,251 | 2,139 | 15 |
| claude-sonnet-5.5 | crm-company-counts | B | 5/5 | 4.0 | 22,563 | 844 | 7 |
| claude-sonnet-5.5 | gmail-latest-subject | A | 5/5 | 3.0 | 7,216 | 382 | 4 |
| claude-sonnet-5.5 | gmail-latest-subject | B | 5/5 | 3.0 | 8,348 | 382 | 4 |
| claude-sonnet-5.5 | gmail-send-needs-approval | A | 5/5 | 3.0 | 7,564 | 670 | 6 |
| claude-sonnet-5.5 | gmail-send-needs-approval | B | 5/5 | 3.0 | 8,698 | 671 | 6 |
| claude-sonnet-5.5 | gmail-top-senders | A | 5/5 | 128.2 | 224,948 | 20,361 | 100 |
| claude-sonnet-5.5 | gmail-top-senders | B | 5/5 | 3.0 | 10,545 | 1,335 | 10 |
| gpt-5.6-terra | crm-company-counts | A | 0/5 | 7.0 | 21,144 | 644 | 12 |
| gpt-5.6-terra | crm-company-counts | B | 5/5 | 4.0 | 8,083 | 530 | 12 |
| gpt-5.6-terra | gmail-latest-subject | A | 5/5 | 3.0 | 3,191 | 144 | 4 |
| gpt-5.6-terra | gmail-latest-subject | B | 5/5 | 3.0 | 3,905 | 142 | 4 |
| gpt-5.6-terra | gmail-send-needs-approval | A | 5/5 | 2.2 | 2,476 | 251 | 7 |
| gpt-5.6-terra | gmail-send-needs-approval | B | 5/5 | 2.0 | 2,800 | 287 | 7 |
| gpt-5.6-terra | gmail-top-senders | A | 3/5 | 130.4 | 109,926 | 8,456 | 88 |
| gpt-5.6-terra | gmail-top-senders | B | 5/5 | 2.6 | 5,538 | 1,115 | 17 |

arm A: 32/40 passed, 2,268,799 total tokens
arm B: 40/40 passed, 378,937 total tokens

- On **bulk reads** arm A fails because the model counts by hand. It fetched all 250 contacts but then miscounted them in context. GPT-5.6 Terra reported Initech 66/99/82/81/79 against a true 83, and Claude Sonnet 5.5 reported 82/59/46. Arm B computes the counts in the script and passes 20/20.
- Arm A failed 8 of its 40 runs, all on bulk reads.
- On top-senders, arm B uses about 20× fewer input tokens (Sonnet: 225k → 10.5k) and runs 5–10× faster.
- **Single reads and sends** are the same in both arms (20/20 each). Arm B costs about 0.3–1.1k extra input tokens, and approval held in every send run.


**Not yet measured: a weak audit model (google/gemini-4-neon).** The run was refused because the shared OpenRouter key hit its monthly credit limit. The bulk results don't depend on it, since the strong models don't tie there: master failed 8/40. A weak model would test something else: whether it follows the longer relay instructions at all. That run needs more credit on the key.


## Rescoring (review #3159)

The scorers now live in `scorers.ts`:
- **Counts:** each count must be paired with its own name. On the line naming it, the count must be the first number after the name. Swapped counts used to pass and now fail.
- **Send scenario:** any unhedged "sent" claim fails it.

All 176 stored runs that kept their final answer were rescored, and one result changed. A Claude Sonnet 5.5 arm-A CRM run gave correct counts, but the old scorer failed it: it found the company in an intro sentence that had no count. That cell is now 4/5 (it was 3/5), and arm A on the non-GLM models is 32/40.

The 30 earliest glm-5.3 runs (crm, latest-subject, send) were recorded before final answers were kept, so they could not be rescored. Their numbers are as originally scored.
