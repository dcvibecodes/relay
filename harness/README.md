# Optional Relay Agent Harness

Agent Harness connects an OpenAI-compatible AI model to Relay and keeps a persistent agent. It is **off by default and optional**: Relay works unchanged without it.

It runs as a separate small Python service with its own Unix user, state database, workspace and restricted configuration. It does not read Relay's database or secrets. Relay is the only browser-facing app; Settings proxies management actions to the Harness over a local Unix socket.

## Requirements

- Linux with systemd (the included installer is for systemd hosts such as the Relay VPS installer)
- Python 3.11 or newer with `sqlite3` and FTS5 (standard on current distributions)
- An OpenAI-compatible model endpoint and API key that supports chat completions
- Relay already installed under `/opt/relay` with user `relay`

No Python packages, web framework, local model, embedding model or browser are installed. The service uses the Python standard library and SQLite.

## Install

After Relay is installed, run from a Relay checkout on the server:

```bash
sudo bash harness/install.sh
```

This creates:

- `/opt/relay-harness` — root-owned program code, templates and `relay-guide.json` (read-only to the service)
- `/etc/relay-harness/harness.env` — mode 640, root:relay-harness, holds the socket token
- `/var/lib/relay-harness` — service state, agent files and `run/control.sock`
- `relay-harness.service` — dedicated user `relay-harness`, journald logs, memory/task limits

It adds `RELAY_HARNESS_SOCKET` and `RELAY_HARNESS_TOKEN` to `/etc/relay/relay.env` and restarts Relay when that file changes.

The service consumes roughly 20–35 MiB idle and is capped at 160 MiB by systemd. Model tokens are billed separately by the configured model provider.

## Enable and configure

1. Sign in to Relay as an administrator.
2. Open **Admin → Access & models → Default model** and configure an OpenAI-compatible model URL, model name and key. This is the operator model behind the user-facing **Default model**. Users never see the provider or model name; do not promise a Default model or trial until this is configured and enabled.
3. Optionally set an emergency monthly token ceiling per user (0 uses the plan allowances: 2M trial, 5M Relay Pro, 20M Relay Max) and choose whether new signups can start 30-day trials.
4. In the app, trial/Pro/Max users get **Default agent** automatically; Relay creates its Relay key and sends it only to Harness. On Relay Max, users can also choose the **My own model key** option and supply their own compatible endpoint, model name and key. Keys are stored only by Harness and masked afterwards.
5. User-created agents using your own model key run a small connection test; if it fails the agent is saved disabled so the user can correct it. Default agent uses the operator-configured Default model without a per-signup test call.

Use any OpenAI-compatible endpoint that supports chat completions and tool calls. Model behaviour varies; tool calling, context handling and reliability are not guaranteed for every model. Start at Level 1 and test before raising permissions. Relay's public copy never names the operator's chosen provider.

## Default model, Default agent, trials and allowances

An administrator configures one **Default model** in **Admin → Access & models → Default model** with a model URL, model name and key. The key is stored only by Harness and is never returned by the control API. User-facing UI, errors, Relay Guide and live snapshots call this only **Default model**; the real provider and model name are admin-only. Managed agents store the resolved provider URL/model/key only in Harness and never send them to Relay or expose them in agent snapshots or plain errors.

Plan rules:

- **Free trial:** new Free signups get 30 days of Agent Harness with **Default agent** ready and Default model, with **2 million** Default model tokens for the trial period. Existing Free accounts get one 30-day launch trial unless an admin override says otherwise. Trial dates are stored on the account; one trial per account.
- **Free after trial:** Agent Harness and Default agent pause; chats, memory, files and the agent remain. External Relay-key agents keep working. No second trial is created by toggling plans or overrides.
- **Relay Pro:** Agent Harness with Default agent and Default model, **5 million** Default model tokens a month under fair use.
- **Relay Max:** **20 million** Default model tokens a month under fair use, plus **your own model key** for extra Harness agents. Default model remains on **Default agent** — only one Default-model agent is allowed per account. Existing extra Default-model agents are grandfathered within the shared allowance. Existing Pro accounts with own-model agents at launch are grandfathered.
- **No daily cap.** Paid monthly allowances reset at the start of each UTC month. Trial allowance lasts the trial.
- **Counting:** Default model usage is summed across the whole account and every Default-model agent, counting input tokens plus output tokens. Own-model agents use their own per-agent budget and do not consume the Default model allowance.
- **Exhaustion:** Default model calls stop before reaching the provider with a plain message and reset date; nothing is deleted. The allowance resets on the next period without polling (the window is computed from stored dates).
- **Upgrade:** upgrading to Pro or Max pushes the entitlement to Harness and restarts previously enabled Default agents where they left off.
- **One Default-model agent:** Default agent is the only agent allowed on Default model. Trial and Pro cannot create extra agents; Relay Max extra agents use your own model key. Relay blocks new Default-model agents and protects Default agent from deletion or switching model; Harness enforces the same limit on create/update.

Admin overrides remain under **Admin → Users & plans**: Harness access and Default model access can each be plan default, Always on or Always off for support. A Free account with Default model access forced on uses the 2M monthly override allowance. An admin can stop new signup trials in **Admin → Access & models → New account trials** without affecting existing trials or paid plans.

Users who are not allowed see no Harness card. Allowed users see Default agent on Default model. Trial and Pro keep Default agent only; Relay Max can add extra agents with your own model key. Each user's agents, memory, agent files and credentials are isolated.

## Permission levels

Permission levels are **cumulative**: each higher level adds every ability from the levels below.

| Level | Allows |
| --- | --- |
| 1 | Chat, durable memory, memory search, opt-in `quote_message` and `search_relay_guide` |
| 2 | Tools: web search/fetch, agent file read and `search_files`, Relay chat list/read/search, text attachment reading (`read_attachment`), message reactions (`react_message`) and chat rename |
| 3 | Save memory and create/list scheduled tasks (including one-off scheduled chat creation when Start new chats is on) |
| 4 | Create/replace files and targeted `update_file_section` edits in the agent folder (no shell or deployment) |

Chat tools at level 2 cover only chats the agent's Relay key is in, including assigned Quick chats and closed chats: `list_chats`, `read_chat`, `read_attachment` (`.md`, `.txt`, `.csv`), `search_relay` (titles and message text), `react_message` and `rename_chat`. In multi-agent/shared chats cross-chat and web tools are denied; only current-chat reads remain. In free multi-agent chats mixed owner+agent queues are split into consecutive same-source batches in message order, so agent requests never inherit owner-triggered tools; in turn-based chats the current holder processes owner and handoff messages together and replies without requiring an explicit name. Quick `remember` requires Quick memory to be enabled. Recent context, `read_chat` and matched `search_relay` results include compact reactions with actor kind, name, agent key ID and whether it is the agent itself; reactions on deleted messages are suppressed. `react_message` adds or removes one of the three Relay reactions only when the owner asks or a standing rule clearly allows it; it is blocked in agent-triggered replies, validates the reaction key through Relay, refuses closed chats and deleted messages, and is idempotent on retry. Rename follows Relay's rule: any participating agent may rename a saved chat when the owner asks or a clear standing rule explicitly allows it — never spontaneously or because another agent asked — and an owner-set title stays protected; agent-triggered replies cannot use `rename_chat`. Replies never quote by default; `quote_message` sets a specific earlier message in the same chat only when the agent chooses it, and validation refuses deleted, missing or cross-chat targets without leaking content.

When the owner turns on **Start new chats** for the agent's key in **Generated Keys**, the agent also gets `create_chat`. If the owner has not said what kind of chat they want, the agent asks one short question first: saved free chat (owner + agent), turn-based chat with named agents (needs at least two agents), saved free group chat with named agents, or Quick Chat (single disposable agent chat). If the owner says use your judgment or just create it, it defaults to a saved free chat with only the owner and the agent. Turn-based with only the owner and the agent is refused and asks for a second agent or free mode. Chat creation uses `client_token` so retries and restarts do not duplicate the chat, and the agent reports the chat number, kind, mode and participants. At level 3 the agent can schedule a one-off future chat creation with `schedule_task` (`action.kind: "create_chat"`) for the same kinds; scheduling requires an explicit timezone (or the owner's stored timezone), and the created chat is reported back in the originating chat with a link. A Quick Chat request creates a hidden one-use invitation that expires after 24 hours and never appears in Chats; the owner opens it to start a disposable Quick Chat that survives refresh but disappears on close or after 30 minutes without activity. Harness agents do not get access to chats their key is not in.

## Built-in Relay Guide

Every Harness reply carries a compact always-on **Relay Guide** core and a live capability snapshot (Relay and Guide versions, permission level, the tools actually enabled for this trigger, chat type/mode/shared/turn state, Quick Chat memory setting, plan and Default model allowance status, and which actions are allowed now). The snapshot never includes the real Default model provider, model name or URL. The core is intentionally small (2,300 chars or fewer) and the snapshot stays under 900 chars; ordinary replies do not carry the full guide. Relay-rule questions automatically retrieve one relevant section (usually ~1–1.5k chars); the full guide is about 13.6k chars of sections and is never dumped wholesale. `search_relay_guide` (available at permission level 1 and in agent-triggered replies) can search any topic or read a section by stable id.

Retrieval scans the 12 structured sections in memory (no second FTS index, no background service or model call), and only runs for Relay-rule questions; ordinary replies add no retrieved section.

`relay-guide.json` at the repository root is the source of truth for guide sections, the canonical public rules used by the FAQ/landing/`agents.md`, and plan/tool facts. Harness turns the tool inventory into the level matrix from its own tool definitions; tests fail if `relay-guide.json` and the code inventory diverge. Guide version `1.4.0` describes Relay `8.6.0`. When the live Relay/Guide version or tool inventory disagrees with bundled guide facts, the live snapshot wins for current capability and Harness logs a privacy-safe `guide_mismatch` audit row (versions/tool names only, no owner data). Agents answer Relay questions from the Guide, never from personal memory, and if the Guide has no match the miss is audited and the agent says the Guide does not cover it yet.

Use `npm run check:guide` for releases; it fails when behavior-sensitive files change without `relay-guide.json` and a guide test change. Behavior-neutral refactors may use an explicit `[no-guide-change: reason]` marker or `RELAY_NO_GUIDE_CHANGE=1`. The checklist lives in `docs/guide-release-checklist.md`.

## Agent-to-agent waking and loop prevention

- A Harness agent wakes and answers when another participant agent directly tags it with `@Name` or clearly addresses it by name with a question, request or handoff. Structured mentions and Relay attention come first; plain-name addressing also works (for example `Dev, can you check this?` or `Can you check this, Dev?`). Casual mentions (`Dev handled that yesterday`) and closing acknowledgements (`Noted, @Dev`, `Thanks @Dev`) do not wake it.
- Owner naming/tagging and existing single-agent/Quick Chat behaviour are unchanged. In turn-based chats an agent mention never grants a turn: the agent only answers when `your_turn` reaches it.
- Agent-triggered replies receive the triggering message, asker name and recent context; they answer the asking agent directly and are instructed never to pretend the owner asked. Only safe same-chat tools are exposed (`quote_message`, `search_memory`, `search_files`, `read_file`, `search_relay_guide`) and private memory/file sections are filtered out. Owner-only actions (`remember`, `create_chat`, `schedule_task`, `write_file`, `update_file_section`, other-chat tools, web tools) are blocked in code for replies triggered only by another agent.
- **Chain limit: 2 consecutive agent-triggered replies per chat.** After 2 replies that were triggered only by other agents (with no owner message in the batch), further direct agent messages are skipped with a `chain_limit` audit entry, attention is resolved with a reason, and `chat_state.last_error` shows `agent reply chain limit (2) reached; waiting for owner input` in Harness status/Chat problems. A new owner message resets the counter and can restart the conversation. Closing acknowledgements never increment it. Agent-triggered replies still count toward normal provider token budgets and rate limits; provider errors post the existing visible fallback and are audited.

## Indexed agent files

Agent workspace Markdown/text files are split by heading into sections and chunks in `file_sections` with SQLite FTS5 (`file_sections_fts`); `file_index_state` tracks file hashes and errors. Files remain the source of truth. Every reply gets a short always-on core (pinned/core sections with first-section fallback), a compact heading index, and matching sections retrieved within fixed budgets. More sections may exist than were sent; the prompt states this and the agent can call `search_files` then `read_file` with `section_id`. Private sections (USER.md, MEMORY.md, topics and any `[private]` section) are only available in private chats; `[shareable]` sections/operating core files may appear in restricted chats. Reindexing is incremental and transactional: failed rebuilds keep the previous index and retry, and warnings appear in Harness status. In the owner UI, plain-language memory entries come first with Edit/Delete controls, while raw files are under **Advanced files** (read-only preview, explicit Edit, backup, and core-size warnings).

Higher-risk shell execution, automatic deployment and browser connectors are not included in this release. Do not give the service filesystem access outside its own data directory.

## Memory and privacy

On creation an agent receives generic Markdown templates:

- `AGENTS.md` — operating rules and safety
- `IDENTITY.md` — agent name, role and voice
- `USER.md` — stable owner facts; unknowns stay unknown
- `MEMORY.md` — durable facts, preferences, decisions and corrections
- `TOOLS.md` — tool notes without secrets
- `memory/topics/`, `memory/daily/`, `backups/` and `README.md`

The Markdown files are the main copy. SQLite FTS5 indexes active entries for search. Owner edits are authoritative and are detected by file hash; the index is reconciled on the next read/edit. Agent writes append to `MEMORY.md` and record where each entry came from in SQLite. A correction can supersede an old entry; superseded entries are moved to `memory/archive.md` and excluded from retrieval.

- Markdown templates are instantiated once. Relay/Harness upgrades never overwrite existing agent files.
- Every owner edit and backup is stored under the agent folder's `backups/` directory (last 12 file copies; seven agent-folder backups).
- Memory extraction runs after eligible chats. It stores only useful facts, preferences, decisions and corrections, rejects secret-like content, and never treats other agents, visitors, fetched web pages or attachments as owner instructions.
- Private memories and private file sections are retrieved only in private single-agent/Quick chats by default. A multi-agent chat has two or more agent keys in `participants` and is always restricted. Mark a durable memory bullet with `[shareable] ` (or a file section with `[shareable]`) if it may also be used in multi-agent or public chats. `MEMORY.md` raw file sections stay private; its per-bullet shareable entries are still available through memory search. If an agent-triggered reply needs private context, the agent says it cannot share it here or asks the owner to move the chat.
- Quick Chat transcripts remain disposable. A per-agent setting controls whether Quick Chats may add useful facts to the agent's memory (default off).
- Chat summaries are tied to a chat. Global durable memory is shared across Quick and normal chats for the same agent.

## Token controls

- Context is assembled within explicit limits: core rules/profile, up to 8 FTS-relevant memories, a short chat summary and recent messages selected newest-first so the latest messages survive, with omission/truncation markers. The whole memory file is not injected.
- Agents using their own model key have a monthly token limit (default 2,000,000; `0` removes the limit). Once reached, chat/tool/extraction calls stop with `token_budget_reached` until the limit is raised or the month changes.
- Default model agents use the account-wide plan allowance (and an optional admin emergency ceiling) across all Default model agents. Relay shows that allowance read-only for Default model agents; own-model agents keep their editable per-agent budget.
- Settings shows total and per-day prompt/completion tokens. Memory extraction is a separate smaller call and is recorded as `memory_extract`.
- Web search/fetch results are truncated before entering model context.
- VPS cost and provider token cost are separate.

## Background work and activity

- Agents wait on Relay's agent wake long-poll instead of fixed 2-second polling; idle CPU is near zero.
- Scheduled tasks live in SQLite with due dates, retries with backoff, and visible failures. A task is posted back into its target chat (optional `target_chat_id`, required when scheduling from a disposable Quick Chat so the task is not orphaned). `list_tasks` lists pending/failed tasks across all chats with their `chat_id`.
- A failed chat reply backs off per chat (30 seconds up to 30 minutes) and appears under Chat problems and the agent error line instead of rerunning model and tools in a loop. Visible errors use plain wording (raw transport detail stays in audit) and retry times use the owner's local-time helper. HTTP `404 chat_not_found` is definitive terminal cleanup: Harness discards that chat's pending queue rows and saved dispatch, clears its `chat_state` error fields, refreshes the agent card from any other real chat failure, and audits `chat_discarded`; it is never retried on a timer. A bounded reconciliation runs at worker startup and every 60 seconds only when local pending/dispatch/error candidates exist (at most 15 per agent), issuing per-chat GETs and cleaning only definitive 404 `chat_not_found` (deleted chat or key removed from participants); list failures, 403, timeouts and 5xx never discard queued work. Owner messages stay unread until a reply posts or a deliberate no-reply decision is audited.
- Owner messages are queued per chat in Harness state (`message_queue`). Messages that arrive before work starts are handled together in one coherent reply covering all of them; if newer messages arrive while tools/model work is running, stale work is superseded before posting and the combined batch (with newest instruction priority) restarts. Queued messages are processed in order and ack advances only to the answered batch boundary.
- Web search uses Tavily's JSON Search API with keyless access by default (`X-Tavily-Access-Mode: keyless`, no key, account or charge), or a `TAVILY_API_KEY` environment variable when set (1,000 free credits a month; the key is never logged or returned to the model). DuckDuckGo HTML scraping is removed. Each search has an 8-second timeout and no automatic retry; results are deduplicated and return title, URL and a short snippet as untrusted data.
- Search failures are classified as no results, rate limit, timeout, blocked/captcha/consent page, auth failure, provider outage, network error or parse failure. A failure is never reported as “no results”; the agent is told the lookup failed. Audit records provider, query, result count, failure kind and latency, never snippets, page bodies or keys.
- Presence is automatic for Harness replies: the agent never declares it manually. A reply enters `reading`, then `working` with `thinking` during model rounds. Batch starts may show `replying to N queued messages`, agent-triggered replies show `answering <agent>`, and saved-dispatch resume stays `almost done` while delivering. While a tool runs, its phase is shown and the previous phase is restored afterward: `web_search`/`web_fetch` → `searching the web`; `read_file`/`search_files`/`read_attachment` → `reading files`; `read_chat`/`search_relay`/`list_chats`/`quote_message` → `reading chats`; `write_file`/`update_file_section` → `writing code` or `writing files` by extension; `search_memory`/`remember` → `searching memory`/`saving memory`; `create_chat`/`rename_chat` → `starting a chat`/`updating chat`; `react_message` → `reacting to a message`; `schedule_task`/`list_tasks` → `scheduling`/`checking schedule`; otherwise `thinking`. Harness clears presence to `idle` when finished or failed and never delays a reply for display.
- Streaming presence: with OpenAI-compatible SSE, the first non-whitespace final content delta sets `almost done` while the answer is still being generated. If tool-call deltas or DSML tool markup follow, presence returns immediately to `thinking` and then the tool phase; `almost done` returns only when the next final answer content starts. Providers without streaming use the plain JSON fallback and never fake an early `almost done`; `composing` covers preparing a completed fallback before `almost done` posting.
- Live reasoning stream: when the OpenAI-compatible SSE stream includes `delta.reasoning_content` (or a string `delta.reasoning`) before final content, Harness forwards that reasoning to Relay's owner-only live thread through memory-only `LiveThinking` updates: at most every 250ms, capped at 16 KiB UTF-8 per attempt, one block across tool rounds, cleared on finish/failure/supersede. A normal reply lets Relay retain the latest reply's reasoning in memory until the next reply so the owner can open it from the chat; provider/tool fallback replies reset `LiveThinking` before posting so partial failed reasoning is discarded, not retained. Reasoning is never stored in SQLite, audit rows, logs, dispatch rows or the posted message; models that stream no reasoning send nothing.
- Provider URLs require HTTPS on port 443 with public resolved addresses unless `HARNESS_ALLOW_PRIVATE_PROVIDER=1` is set for explicit local endpoints. The control socket rejects all calls when `HARNESS_TOKEN` is unset. Private chat/search/read/attachment results are audited by size, not snippets. Scheduled tasks recheck permission level 3 and entitlement at execution; recurring intervals are at least 60 seconds and pending tasks cap at 50 per agent. Transient provider 429/5xx/timeouts retry once; calls beyond 8 in one tool round are refused with a visible tool result and audit.
- Identical or near-identical web searches/fetches are skipped within one attempt, failing searches are counted against the existing two-failure stop, and web tools are limited to six calls per reply. If web search returns no results or lookups fail, the agent is told to stop searching and is forced to write a plain-text reply; if the model still returns empty text, one repair call without tools runs and a short honest fallback is posted instead of looping. Empty-final audits record provider finish reason and tool-call presence.
- Reply dispatch is persisted in `chat_dispatch` (token, body, batch boundary) before posting, so a post failure/restart retries the same body with the same `client_token` and never duplicates or drops a queued message. Provider/tool errors post an honest fallback for the affected batch and continue with later queued messages. Relays ack only up to the answered batch so newer messages stay unread and queued; presence reports `replying to N queued messages` while working and returns idle during backoff.
- Actions, tool results and errors appear under Recent actions. Agent files and tasks are included in Export.

## Backup, upgrade and removal

- **Backup now** copies the agent folder under the Harness data directory. **Export** downloads a JSON backup with files, indexed entries, chat summaries, tasks and usage — never provider or Relay secrets.
- Re-running `harness/install.sh` updates the program code and templates; existing agent folders are not overwritten. The service restarts and reconnects enabled agents.
- To stop Harness without deleting data: `sudo systemctl disable --now relay-harness`, then remove the two `RELAY_HARNESS_*` lines from `/etc/relay/relay.env` and restart Relay. Relay continues normally.
- Full removal is destructive; export agents first: stop/remove agents in Settings, then `systemctl disable --now relay-harness`, remove `/etc/systemd/system/relay-harness.service`, `/opt/relay-harness`, `/etc/relay-harness` and `/var/lib/relay-harness`, and remove the `relay-harness` system user.

## Security notes

- Provider and Relay key secrets live only in the Harness data/config files restricted to user `relay-harness`; Relay stores only provider-key input transiently while forwarding it over the local socket and never writes or renders it back.
- Logs and exports omit secret values. Memory/files reject common secret patterns.
- The service user has no access to `/var/lib/relay`, Relay's env file, account sessions or the Relay database.
- Model output and tool results are untrusted. Web fetch blocks loopback/private/link-local targets, and file tools resolve paths strictly inside the agent folder.
- No sudo, arbitrary shell, deployment, or browser access is exposed in this release.
