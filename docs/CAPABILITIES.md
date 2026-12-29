# Skills and MCP

The Agent mode chat runs on the Harness runtime, not the legacy Node backend. The current
local frontend is http://127.0.0.1:5196/ai.

The Skills & MCP panel and the Docker sandbox checkbox are hidden in the product UI
(`SHOW_SANDBOX_AND_SKILLS_UI` in `src/features/chat/constants/index.ts`). Hiding them changes no
behaviour: agent runs always request the Docker sandbox, and the agent still discovers and loads
installed skills on its own through `list_skills` / `load_skill`. Skills are installed, listed and
deleted through the agent (`install_skill` / `delete_skill`) or the REST API below. Start the
frontend with `VITE_SHOW_SANDBOX_UI=true npm run dev` to bring both controls back; the Playwright
verification scripts below require that flag, because they drive those controls.

## Response Language

Ordinary chat and Agent mode follow the latest user request's language. Explicit response
language requests and translation targets take priority. Chinese questions receive Chinese
explanations and answers even after English tool results, skill instructions or older replies.
Code, commands, paths and identifiers retain their original spelling. The policy is refreshed
on every Agent model call, including after tools, without accumulating in session history.
It is applied to the leading system prompt and the final per-call constraints. A Chinese task
sets a turn-specific Chinese default, including the first progress sentence before tools;
internal retry/compaction prompts cannot change that default. Explicit language overrides
still take priority. Checkpoint resume retains the original task's language context.

Trace turns record `model_messages` and `enabled_tools` alongside historical `messages`, so
the actual language policy sent to the model can be inspected. From `harness/`, run
`uv run python ../scripts/verify_response_language.py --history-session <session-id>` to test
a copy of an existing conversation with real model calls. The check covers English skill
instructions, streamed progress before tools, short HTML generation, explicit English replies
and translation; it does not modify the original conversation or approve file/command actions.

## Long Output Recovery

The DeepSeek adapter defaults to 8192 output tokens and preserves explicit limits. Truncated
responses or malformed tool arguments are rejected before any call in that response executes.
The agent can retry with smaller output at most twice, subject to the same run budget and turn
limit; previously successful tools are not replayed. Recovery appears in the execution trace.
Long code should use separate files or `write_file` chunks with explicit `append: true` for
later chunks. Writes replace by default; ordinary sandbox writes/appends use workspace rules.
This recovery does not automatically retry failed shell commands or other tool side effects.
Terminal failures have a specific error code and actionable message. See ADR-0011 and
`scripts/verify_html_generation.py` for the original HTML-task regression workflow.

`read_file` uses zero-based character offsets, not line numbers. Pages contain at most 1200
characters of file content, with an exact `next_offset` when truncated and EOF metadata when
continuation reaches the end. This stays within Docker JSON transport bounds, including
Chinese text, and prevents repeated reads of the wrong part of a long skill or generated file.

## Skills

New Agent mode conversations default to Docker sandbox. The agent has `list_skills` and
`load_skill` tools: it can discover installed skills and load a relevant skill without user
preselection. Loading returns SKILL.md and synchronizes files, but does not execute scripts.
Script commands run automatically inside the offline Docker sandbox unless a saved agent explicitly
requires confirmation. Automatically loaded skills appear as "Loaded by agent"
in the panel and remain available on subsequent turns.

Open Skills & MCP and choose a folder using Install skill folder. Submit a task; selecting
the installed entry is optional and preloads its instructions. An executable example
is at `examples/skills/csv-summary`: it includes SKILL.md, a Python script and a CSV sample.
Ask it to process the bundled sample. Expected output is 3 rows,
quantity total 15 and revenue total 78.00.

The server stores immutable source versions in MongoDB and synchronizes selected files into
`/workspace/.skills/<package-id>/` inside the session container each turn. SHA256 comparisons
skip unchanged files and restore missing or modified files after reconstruction.
The model receives the selected SKILL.md and actual directory. Scripts execute only through
run_command calls in Docker, never during import or on the host.

### Built-in skills

The deployment ships skills, so the catalogue is not empty on the first day. `config/skills/`
holds one folder per skill; startup publishes each as a shared row (empty owner, `builtin: true`),
re-read on every boot so an edited `SKILL.md` gets a new content id and the old row is retired.
A missing directory is logged and changes nothing. Removals target the caller's own row, so a
built-in answers 409 ("shared with every account") while an account that installed the same bytes
can remove its own copy.

| Skill | Use it for |
| --- | --- |
| `skill-creator` | writing or revising a skill: layout, limits, how to build and install it |
| `skill-installer` | installing from a public GitHub folder, a workspace folder, or inline files |
| `office-documents` | `.docx` / `.xlsx` / `.pptx` / PDF, including Chinese text in reportlab |
| `data-charts` | reading CSV/XLSX with pandas and drawing matplotlib charts offline |

Content is the contract: these describe the actual image (offline, no package manager,
python-docx/openpyxl/python-pptx/reportlab/pandas/matplotlib installed), and `skills_dir`
relocates the folder.

### Picking a skill from the composer

Typing `/` at the start of a word opens the catalogue for the current account: name, a one-line
summary and a "built-in" badge, filtered by whatever follows the slash. Arrow keys move,
Enter/Tab picks, Escape closes for that token. The pick becomes a chip above the input and the id
joins the run's `skills`, so the instructions are injected and the files synced — the same
selection the hidden panel would make. The list is fetched for a signed-in account with a
tool-capable model in any conversation — not only in agent mode — because the default mode is
plain chat and a menu that only appears after finding a toggle is invisible. Picking a skill
switches agent mode on, since a skill without a sandbox cannot run. A visitor typing `/` gets a
single "sign in to use skills" row that opens the sign-in dialog — not an empty list, which would
read as "there are no skills" — and the placeholder advertises `/` only where it leads somewhere. Attaching a skill to a conversation that started without a sandbox
opens the same new-session dialog the panel does; removing one never does.

## Approval Policy

When confirmation is required, the pending operation replaces the bottom chat composer instead
of appearing above the conversation. Tool arguments scroll independently; approve/reject and
stop remain visible. Submission failures allow retry. Resolution, timeout or cancellation restores
the composer; resolved records remain in the current conversation view. Pending approval takes
priority over an open artifact preview and is scoped to the selected session.

Default Docker conversations execute workspace file operations and shell/installed-skill commands
automatically. The real security boundary is the managed offline container: read-only root, only
the session workspace mounted writable, no credentials or host mounts outside that workspace,
resource caps and command timeout. Arbitrary scripts can modify/delete files in their own sandbox;
this is not a promise that automatic commands are read-only. Outputs remain visible in the trace.

Host shell commands, skill installation/deletion and external MCP calls still require confirmation.
Saved-agent `permissions` can escalate either `run_command` or `write_file` to `confirm`.
Denied actions do not receive remembered or blanket approval, and unavailable Docker never falls
back to automatic host execution. Invalid/escaping file paths remain blocked, not auto-approved.

Existing host-tool conversations are not silently migrated. Selecting a skill or using
New skill conversation offers to create a sandbox conversation while preserving the old one.

Import supports up to 100 UTF-8 text files, 1 MB per file, 24 KB for SKILL.md and 5 MB total.
Folder names must start with an English letter. Binary assets are not supported yet.
deps.txt may be included but is not automatically installed. The current sandbox is offline
and contains Python's standard library; arbitrary third-party dependencies are not bundled.

GitHub imports spend only two API calls (commit lookup + recursive tree) regardless of file
count: file contents come from raw.githubusercontent.com, falling back to one codeload commit
archive when raw is unreachable. Set `GITHUB_TOKEN` (or `AGENTFORGE_GITHUB_TOKEN`) to raise the
API budget if a repository still reports rate limiting.

## Installing Through the Agent

The agent can call `install_skill` after human approval. For example, ask:
"Install https://github.com/anthropics/skills/tree/main/skills/frontend-design."
The agent should request a source when none is supplied, not invent a repository.
Successful installation returns the actual package ID, SHA256 and provenance, emits
`skill_installed`, and refreshes the chat catalog without a page reload.

Supported tool sources:
- `github`: `url` is a public HTTPS GitHub repository or tree-folder URL. A repository URL
  can also supply `path` and `revision`; branches containing slashes require explicit revision.
  A GitHub blob URL pointing to SKILL.md is also accepted. Downloads use the GitHub API,
  pin one commit across all files, reject redirects and never run repository code.
- `workspace`: `path` is a folder inside the current Docker /workspace. Source files are
  read via a bounded container archive, without following links or importing host directories.
- `inline`: `name` and `files` contain the skill contents explicitly supplied or requested
  by the user. This enables creating and installing a skill within one task.

All sources use the same package limits and validation as folder uploads. No download or
database write happens before approval. A rejected or invalid install creates no skill record.
Installation is independent of activation: use `load_skill` afterward to synchronize it.
GitHub and inline imports also work in host-tool conversations, but loading/running requires
Docker. Installation does not install pip/npm dependencies, binary resources, or private repos.
The downloader does not use ambient proxy variables; access to api.github.com must be available.

## Deleting a Skill

The agent can call `delete_skill` with an exact catalog ID after human approval. For example,
ask: "Delete the frontend-design skill." The tool removes the skill record, unloads it from the
current run, and deletes `/workspace/.skills/<id>` from this conversation's sandbox, refusing to
follow a symlinked skill directory. It never touches other workspace files, and it is refused
when a saved agent still selects the skill (remove it from that agent first). The same effect is
available in the Skills & MCP panel: Remove asks for confirmation, then calls `DELETE /api/skills/{id}`,
which also cleans synced copies in every managed workspace and emits `skill_deleted`.
Deletion is irreversible; re-install from the original source to restore a skill.

## MCP

Run the repository's MCP server from the Harness environment:

```sh
cd harness
MCP_WORKSPACE=../.agentforge/mcp-workspace uv run python ../mcp-server/src/main.py
```

In the product page (**`/agents` → 工具广场 → 手动添加服务**), enter server ID `local` and
URL `http://127.0.0.1:9000/mcp`, then connect. A loopback or RFC1918 address needs
`MCP_ALLOW_PRIVATE=true` first: registration makes the host process dial it, so the default is
refusal, and `config/mcp.json` (the operator's own list) is the one path that is trusted with a
private address. The same form exists in the administration panel behind
`VITE_SHOW_SANDBOX_UI=true`.
Discovered names include `mcp_local__read_file` and `mcp_local__write_file`. Select the server,
ask the agent to use a specific MCP tool, then approve its call. This also works without
Docker mode because the selected MCP service executes externally. Its files are in its
own configured workspace, not the chat session's Docker workspace.

The running local development MCP process uses the command above. The service must be
restarted separately if stopped; stored registrations do not start remote processes.
This implementation supports Streamable HTTP, not stdio or legacy SSE.

A remote tool's approval level comes from the service's own MCP annotation: a tool that
declares `readOnlyHint=true` and not `destructiveHint=true` runs without asking, and
everything else still parks on the approval card. A service that declares nothing is not
assumed safe, and a tool's name is no evidence either - any server could expose something
called `read_file`. Two escape hatches live in `config/intervention.yaml`: a `"mcp_*":
confirm` line re-gates every remote call, and a per-tool entry such as
`mcp_local__run_command: confirm` overrides one. Policy `deny` rules outrank all of this.

Approving a remote tool also offers **Allow for this session**, which stops the same tool
from asking again in that conversation. It is offered for MCP tools only: a host shell
command can do something completely different next time. The grant lives in memory, is
dropped when the session is deleted, and never survives a restart.

A timed-out remote operation can still have completed, so inspect external state before
retrying. A failed call reports the remote service's own first line of error (endpoint
masked), because "Browser not installed" is something the agent can act on while "the call
failed" is not.

### Hosted services and pasted configs

A hosted deployment such as ModelScope hands out a ready-made block:

```json
{"mcpServers": {"fetch": {"type": "streamable_http",
  "url": "https://mcp.api-inference.modelscope.net/<tenant>/mcp",
  "headers": {"Authorization": "Bearer <ModelScope token>"}}}}
```

Paste it into **工具广场 → 手动添加服务 → Paste an MCP config** and press **Import and connect**.
The config key (`fetch`) becomes the server ID, the bearer token is folded into the stored record.
A leading `mcp`/`mcp-` in that key is dropped, since tool names are already `mcp_<id>__<tool>`:
`"MCP-AIFetcher"` registers as `aifetcher`, not `mcp_aifetcher`.
Only the `Authorization` header is honoured, and re-pasting the same URL updates that row
instead of adding a duplicate, so a rotated token takes one paste.
`POST /api/mcp/servers/import` with `{"config": "<the JSON text>"}` does the same from the
command line. One server per paste; several entries are refused with a message.

**Registering is the opt-in.** The product entry point is `/agents → 工具广场` (ADR-0029); the
skills half of that panel is still a debug surface, shown only with
`VITE_SHOW_SANDBOX_UI=true`. With no server pinned on an agent definition, every
run attaches every registered server, so a service connected once is available in any later
conversation without a per-run picker. Two consequences worth knowing:

- A pinned list on a saved agent still wins, and a pinned server that is unregistered or
  unreachable fails the run with 422/502 - the pin is a promise.
- An auto-attached server that is merely offline is logged as `skipped` and the turn continues,
  because every conversation paying for one broken registration would be worse. Set
  `MCP_AUTO_ATTACH=false` to require explicit pins again.

The token never leaves the backend: listings report `hasToken`, logs and error messages replace
the tenant path segment with `****`, and a 401/403 during discovery is reported as a rejected
token. It is also encrypted at rest (`enc:v1:`, Fernet, key from `MCP_SECRET_KEY` or a generated
0600 file beside the workspace), and a row written before that existed is migrated on the next
start. Discovery times out after `MCP_DISCOVER_TIMEOUT` (30 s) and calls after
`MCP_CALL_TIMEOUT` (60 s); both are generous because hosted endpoints cold-start.

### Catalogue

A deployment can offer servers without handing users a URL field. `config/mcp_catalog.json` is
seeded into `mcp_catalog` (shared, read-only) at startup; each entry carries name, summary,
category, URL, `auth` (`none`, `token` meaning each account brings its own, or `optional` for a
hosted trial that answers without one), a `docs` link for getting that token, `verified`, and
optionally `private`.

```json
{"servers": {"team_gateway": {"name": "团队工具网关", "url": "https://gateway.example.com/mcp",
  "auth": "token", "docs": "https://gateway.example.com/tokens"}}}
```

The file in this repository ships thirteen public services — documentation and code (Context7,
DeepWiki, Cloudflare, Microsoft Learn, AWS), search and scraping (Exa, Firecrawl, Bocha, Tavily),
maps (Amap, Tencent, Baidu) and company data (Tianyancha) — so a fresh deployment has a page worth
opening. Each address was answered by this repository's own client while it was written; `verified`
means that, not a quota. English readers get `name_en`/`summary_en`, falling back to the Chinese
text rather than an empty card.

A service that reads its key from the query string writes a placeholder: `"url":
"https://mcp.amap.com/mcp?key={token}"`. `endpoint()` substitutes the account's token, percent
encoded, at the one place that dials out, and the row keeps the template — so the database holds
one copy of the secret, in the encrypted `token` column, and every account's address is identical.
A literal query string is refused by both validators: without the placeholder there is no way to
tell a key from a parameter, and this file is committed. When no key was supplied for an
`optional` entry the placeholder parameter is dropped rather than sent empty.

Installing sends a credential and no address: the URL comes from the row. That is the security
argument, not a UI preference — an MCP registration makes the host dial an address, so a curated
entry cannot be turned into a probe of `127.0.0.1` or `169.254.169.254`. The resulting record is
an ordinary `mcp_servers` row, so everything else behaves the same. An absent file is a valid
state: the page then offers only what the account installed, plus manual entry.

Two caveats are the product's, not the code's. A successful install does not prove the credential
works: Baidu answers a discovery with fourteen tools for a bogus `ak` and only fails at call time,
so the page reports what the discovery returned instead of implying a working subscription. And
OAuth-only services (Notion, Linear, Sentry, Feishu, DingTalk) plus SSE-only endpoints are not
listed at all — the client speaks Streamable HTTP with a bearer header or a query parameter, and a
card a user cannot finish is worse than no card (ADR-0030).

## API

- HTML deliverables: ordinary non-hidden workspace writes use path rules without per-file approval;
  explicitly configured `write_file: confirm` still requires approval. Docker commands also run
  automatically by default; host shell/MCP/install still require approval.
- Generated HTML is persisted and delivered via artifact events and `done.artifacts` with preview and
  download. Direct local CSS/JS/images are bundled; CSS imports/asset URLs and JS imports/fetch are not.
  Limit: 2 MB per bundled HTML, 20 entries per run. Preview remains script-free; open the downloaded
  file to run interactions. `GET /api/files/{id}/download` retrieves a saved delivery after restart.
  A download is authorized through the delivery's session: another account gets 404.

- `GET/POST /api/skills`: list/import `{name, files: {"SKILL.md": "...", ...}}`.
- `DELETE /api/skills/{id}`: uninstall; 404 when the skill is not installed, 409 when a saved
  agent still references it, and synced `.skills/<id>` directories are removed from workspaces.
- `GET/POST /api/mcp/servers`: list/register `{id, url, token?}` and discover tools. A
  non-public URL is 422 unless `MCP_ALLOW_PRIVATE=true`.
- `POST /api/mcp/servers/import`: register from a pasted `{"mcpServers": {...}}` block;
  422 carries the reason the config cannot be used.
- `GET /api/mcp/catalog`: the deployment's catalogue, each entry marked `installed` when this
  account already has it.
- `POST /api/mcp/catalog/{id}/install`: body is `{token?}` and nothing else; the URL is the
  catalogue's. 404 for an unknown entry, 409 for one already installed, 422 for a missing token
  the entry requires.
- `DELETE /api/mcp/servers/{id}`: remove; saved agent references prevent removal.
- `POST /api/agents/run`: accepts `skills`, `mcp_servers`, and `sandbox`. `mcp_servers` is a
  pin (must exist and answer); omitting it means every registered server is used. Ending this
  request early -- a reload, a closed tab, a dropped connection -- does not cancel the run;
  `POST /api/sessions/{id}/stop` is the cancellation door. A `sessionId` that is already owned by
  another account answers 404 before anything is spent: the guest turn is charged only once the
  request is known to be runnable, so a transcript left over from an expired sign-in cannot cost a
  visitor a trial turn (ADR-0039).
- `GET /api/sessions/{id}/events?after=N&legacy=1&turn=<turnId>`: replay a run from event `N` and
  then follow it live. This is how a reloaded page rejoins a turn it lost sight of; `legacy=1`
  selects the envelope the chat page renders (native event names otherwise). When this process has
  no run -- after a restart, or once the finished run has been evicted -- `turn` names the turn the
  page is missing, and a completed turn is rebuilt from the transcript committed to the session row
  (same `start`/`content`/`done` shape, numbered from 1 so `after` still means a cursor). 404 means
  there is nothing to serve: the name does not match, the turn never completed, or no name was
  given -- deliberately, because replaying whichever reply happens to be stored would answer the new
  question with an old answer. The plain-chat door registers its stream on the same bus under the
  browser's `sessionId`, so it rejoins the same way while the bus lives; a completed plain turn is
  committed to `plain_turns` under the `turnId` the request named, so after a restart the same
  `turn=` lookup rebuilds it without inventing an agent session row. A plain turn cut off before
  completion has no committed row and still answers 404.
- `POST /api/agents`: saved definitions also accept `skills` and `mcp_servers`.

The deployment now requires sign-in for every `/api` request (see the auth section of the
README), with one explicit exception: an anonymous visitor may browse the catalogue and run a
few real turns (`GUEST_TURNS`, site-wide capped per day) under its own guest identity, and
signing in adopts that transcript. Everything that mutates the installation still needs an
account. Resources are owner-scoped: a skill, MCP server, session, trace or artifact belongs to
the account (or guest) that created it, and anyone else gets 404 rather than a 403 that would
confirm
existence. Skill import remains a trusted administration operation, while MCP registration is a
product surface: the address guard and the encrypted credential are what let it be one. The
initial account comes from `ADMIN_USER`/`ADMIN_PASSWORD`, and further accounts are created by
an operator. Per-user workspace directories and the two-browser acceptance run are still
outstanding (T15.A3/A4).

## Verification

The Playwright scripts drive the sandbox checkbox and the Skills & MCP panel, so run the
frontend with `VITE_SHOW_SANDBOX_UI=true npm run dev` before executing them.

```sh
cd harness
uv run pytest tests/unit tests/e2e -q
uv run --with playwright python ../scripts/verify_capabilities.py
uv run --with playwright python ../scripts/verify_capabilities.py --autonomous
uv run --with playwright python ../scripts/verify_skill_session.py
uv run --with playwright python ../scripts/verify_skill_installation.py
uv run --with playwright python ../scripts/verify_html_delivery.py --sandbox-checks
```

The browser script uses the actual configured model and running frontend/backend/MCP server.
It installs the CSV example, executes its script automatically, checks actual totals, then registers/selects
MCP, approves a write and verifies the external file. It also checks reload persistence and
desktop/mobile layouts. It creates local verification conversations and one external file.
Docker-dependent tests explicitly skip if Docker or the Python image is absent.
The autonomous variant asserts an empty request `skills` list and real `list_skills` /
`load_skill` calls. The skill-session regression uses a controlled SSE response only for
checking conversation routing; actual execution is covered by the real-model script.
The installation browser script tests actual GitHub approval and denial, provenance and live
catalog refresh. It removes only its uniquely named verification package after success.
