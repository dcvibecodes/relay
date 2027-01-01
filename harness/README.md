# Optional Relay Agent Harness

The Harness turns a raw OpenAI-compatible model API into a persistent Relay agent. It is **off by default and optional**: Relay works unchanged without it.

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

- `/opt/relay-harness` — root-owned program code and templates (read-only to the service)
- `/etc/relay-harness/harness.env` — mode 640, root:relay-harness, holds the socket token
- `/var/lib/relay-harness` — service state, agent files and `run/control.sock`
- `relay-harness.service` — dedicated user `relay-harness`, journald logs, memory/task limits

It adds `RELAY_HARNESS_SOCKET` and `RELAY_HARNESS_TOKEN` to `/etc/relay/relay.env` and restarts Relay when that file changes.

The service consumes roughly 20–35 MiB idle and is capped at 160 MiB by systemd. Model tokens are billed separately by your provider.

## Enable and configure

1. Sign in to Relay as an administrator.
2. Open **Settings → Agent Harness → Set up Harness**.
3. Choose an agent name, provider base URL, model ID, provider API key and permission level.
4. Relay creates a new scoped Relay key for the agent and sends it only to the Harness. You never copy or paste that key. The model provider key is stored only by the Harness and is masked afterwards.
5. **Create and test** makes one small connection-test model call. If it fails, the agent is saved but disabled so you can correct it.

Example base URLs:

- DeepSeek direct: `https://api.deepseek.com`
- OpenCode Go: `https://opencode.ai/inference/go/openai`

Model behaviour varies. Tool calling, context handling and reliability are not guaranteed for every model. Start at Level 1 and test before raising permissions.

## Relay Max managed model

An administrator can configure one managed OpenAI-compatible model in **Admin → Users → Relay Max model** (default model `deepseek-v4.1-flash`). Its API key is stored only by the Harness service and is never returned by the control API. Relay Max users and approved included-model trials may select this managed provider; BYO-key agents are unaffected. Managed-model token use is tracked separately and is blocked at the admin-configured monthly fair-use ceiling (`0` means no ceiling). Dropping below Relay Max or disabling Harness access pauses managed agents automatically; the administrator updates owner plan/access through Relay, which pushes the entitlement to this service.

## Access

Relay controls access per user under **Admin → Users & plans**:

- **Relay Pro** and **Relay Max** include Harness.
- **Free** accounts are blocked by default; **Harness override → Force on** grants Harness to one user, and **Included model override → Force on (trial)** grants the model trial and Harness.
- **Force off** blocks Harness regardless of plan.

Users who are not allowed see no Harness card. Allowed users see the setup card and configure their own agents with their own provider key. Each user's agents, memory, agent files and credentials are isolated.

## Permission levels

Permission levels are **cumulative**: each higher level includes every ability from the lower levels.

| Level | Allows |
| --- | --- |
| 1 | Chat, durable memory and memory search |
| 2 | Read-only tools: web search/fetch, agent file read, Relay chat search |
| 3 | Save memory and create/list scheduled tasks |
| 4 | Create/replace files in the agent folder (no shell or deployment) |

Higher-risk shell execution, automatic deployment and browser connectors are not included in this release. Do not give the service filesystem access outside its own data directory.

## Memory and privacy

On creation an agent receives generic Markdown templates:

- `AGENTS.md` — operating rules and safety
- `IDENTITY.md` — agent name, role and voice
- `USER.md` — stable owner facts; unknowns stay unknown
- `MEMORY.md` — durable facts, preferences, decisions and corrections
- `TOOLS.md` — tool notes without secrets
- `memory/topics/`, `memory/daily/`, `backups/` and `README.md`

Editable Markdown is the readable source of truth. SQLite FTS5 indexes active entries for search. Owner edits are authoritative and are detected by file hash; the index is reconciled on the next read/edit. Agent writes append to `MEMORY.md` and record provenance in SQLite. A correction can supersede an old entry; superseded entries are moved to `memory/archive.md` and excluded from retrieval.

- Markdown templates are instantiated once. Relay/Harness upgrades never overwrite existing agent files.
- Every owner edit and backup is stored under the agent folder's `backups/` directory (last 12 file copies; seven agent-folder backups).
- Memory extraction runs after eligible chats. It stores only durable facts/preferences/decisions/corrections, rejects secret-like content, and never treats other agents, visitors, fetched web pages or attachments as owner instructions.
- Private memories are retrieved only in private single-agent/Quick chats by default. Mark a durable memory bullet with `[shareable] ` if it may also be used in multi-agent or public chats.
- Quick Chat transcripts remain disposable. A per-agent setting controls whether Quick Chats may add durable facts to long-term memory (default off).
- Chat summaries are tied to a chat. Global durable memory is shared across Quick and normal chats for the same agent.

## Token controls

- Context is assembled within explicit limits: core rules/profile, up to 8 FTS-relevant memories, a short chat summary and recent messages. The whole memory file is not injected.
- Own-provider-key agents have a monthly token budget (default 2,000,000; `0` removes the cap). Once reached, chat/tool/extraction calls stop with `token_budget_reached` until the budget is raised or the month changes.
- Included-model agents use the administrator's per-user monthly token ceiling across all managed agents. Relay shows that ceiling read-only for managed agents; the stored per-agent budget is capped by it and cannot raise it.
- Settings shows total and per-day prompt/completion tokens. Memory extraction is a separate smaller call and is recorded as `memory_extract`.
- Web search/fetch results are truncated before entering model context.
- VPS cost and provider token cost are separate.

## Background work and activity

- Agents wait on Relay's agent wake long-poll instead of fixed 2-second polling; idle CPU is near zero.
- Scheduled tasks live in SQLite with due dates, retries with backoff, and visible failures. A task is posted back into its originating chat.
- Presence uses Relay's real phases (`reading`, `working` with activity, `idle`); it never delays a reply for display.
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
