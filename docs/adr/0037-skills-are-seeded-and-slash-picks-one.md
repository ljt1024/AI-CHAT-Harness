# Built-in skills ship with the deployment, and `/` picks one

## Status

Accepted — 2026-12-02

## Context

Skills were a capability with an empty catalogue. The runtime gives every agent
`list_skills` / `load_skill` / `install_skill`, and `prepare_agent` writes a
paragraph into the system prompt telling it to check the catalogue before saying
a skill is unavailable — but a fresh installation had nothing to find. The
install panel is hidden in the product (`SHOW_SANDBOX_AND_SKILLS_UI`), so the
only way to put something in the catalogue was to ask the agent to install it by
URL, which requires knowing a URL already.

Two consequences followed. The agent's own instructions described a catalogue
that never answered, which teaches it that the claim "no skills" is usually true.
And a reader had no way to ask for a specific skill even when one existed: skills
were either auto-loaded by the model or preselected in a panel nobody could see.

## Decision

**Seed `config/skills/` as shared skills on every boot.** One folder per skill,
`SKILL.md` at its root, published under the empty owner — the same tier as the
built-in agent and the MCP catalogue — with a `builtin` marker. The folder is the
truth: each boot re-reads it, replaces rows whose content changed (the id is the
content digest, so an edit produces a new id), and retires `builtin` rows that are
no longer on disk. A missing directory is reported and obeyed as "no change",
because a typo in the path would otherwise wipe every built-in in one restart.

**Built-ins are read-only, per row.** Deletion names the caller's own
`owner_id`; when only a shared row carries that id, the answer is a refusal
explaining that it is shared, not a 404. Content addressing makes this visible:
an account that installs the same bytes as a built-in holds a row with the same
id, so the catalogue lists one entry (the account's own, the one it may remove)
and deleting it leaves the built-in in place.

**`/` in the composer opens the catalogue.** Typing `/` at the start of a word in
the textarea lists the skills the account may attach — names, a one-line summary,
a "built-in" badge — filterable by what follows the slash. Arrow keys move,
Enter/Tab picks, Escape closes for that token. Picking one removes the token and
shows a chip above the input; the id goes into the run's `skills`, which is a
real selection (`prepare_agent` injects the instructions and syncs the files), not
a hint in the prompt.

The list is fetched for a signed-in account with a tool-capable model, in **any**
conversation — not only in agent mode. Gating it on the mode made the feature
invisible: a plain conversation is the default, so typing `/` did nothing and the
only way to discover skills was to find a toggle first. A skill needs a sandbox,
so the pick switches agent mode on, exactly as attaching a file already does; the
run then carries `skills` *and* `sandbox: true`.

What the fetch is still gated on is capability: image models and tool-less models
offer nothing, so they get no menu and no hint. A visitor gets one row instead —
"sign in to use skills", which opens the sign-in dialog on press or Enter — rather
than an empty list, because `/api/skills` refuses visitors and a bare "no matching
skill" would misreport the reason. The distinction that matters is "there are no
skills" versus "you are not signed in", and the menu has to say which one it is.
The placeholder follows the same rule: it advertises `/` only where the slash
leads somewhere, so a tool-capable reader is never told to type a key that answers
with a refusal.

The four built-ins describe work the offline sandbox can actually do, because a
skill whose examples fail is worse than no skill: creating and installing skills,
`.docx`/`.xlsx`/`.pptx`/`.pdf` generation with the libraries baked into the image,
and pandas/matplotlib analysis.

**A summary is the author's own one-liner, cut between words.** The catalogue
used to carry the first 120 characters of `SKILL.md`, which pasted the markdown
title into the sentence and cut a word in half — fine as a preview inside a tool
result, poor as the only thing a menu shows. A leading YAML block is read first:
skills written for other clients open with `--- name: … description: …`, and its
`description` is the sentence this row exists to show. Without one, the summary is
the first paragraph after the title, and an unterminated fence is prose rather
than a document to swallow.

## Consequences

- The catalogue is never empty, so the agent's instruction to check it produces a
  real answer. A new account immediately has four usable skills.
- Editing a built-in changes its content id; the previous row is retired at the
  next boot. Running instances keep the old id until they restart, which is the
  same staleness any code deploy has.
- `config/` must be shipped with the backend. It already carried `mcp.json`,
  `mcp_catalog.json` and `intervention.yaml`, so this adds a sibling directory
  rather than a new deployment requirement.
- The built-ins are documentation with a maintenance cost: they must stay true to
  the image (offline, no package manager, which libraries are installed). The
  seeded content is the contract, so a claim added to a `SKILL.md` becomes a claim
  the agent will make.
