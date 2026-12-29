# Installing a skill

Use this when the user wants to add a capability that arrives as a skill folder:
a GitHub repository or folder, a folder already in the workspace, or files they
pasted and explicitly asked you to package.

Installing is an import, not an execution: files are stored, nothing is run, no
dependency is installed. Approval from the user is required, and the tool is the
only way in.

## Three sources

**GitHub** — a public repository or a folder inside one. The backend downloads it,
so an offline sandbox does not matter.

```
install_skill {"source": "github", "url": "https://github.com/owner/repo"}
install_skill {"source": "github", "url": "https://github.com/owner/repo/tree/main/skills/report",
               "revision": "main"}
```

Private repositories will not work: only `https://github.com/...` without
credentials, and there is no token to supply.

**Workspace** — a folder you or the user already put under `/workspace`:

```
install_skill {"source": "workspace", "path": "incoming/my-skill"}
```

**Inline** — explicit files, when the user supplied their content:

```
install_skill {"source": "inline", "name": "my-skill",
               "files": {"SKILL.md": "...", "scripts/run.py": "..."}}
```

Use inline only for content that actually exists in the conversation or the
workspace. Never invent a skill's body to satisfy a request to "install X" — find
the real source first, and if you cannot, say so and ask for the URL.

## What the package must look like

- Folder name `[a-z][a-z0-9-]{0,39}`; `SKILL.md` at the root, nonempty, ≤ 24 KB.
- Each file ≤ 1 MB, ≤ 100 files, ≤ 5 MB total, UTF-8 text only.
- Relative paths only; symlinks are refused.

## After it lands

1. The result carries the installed `id`, shaped `<name>-<12 hex>`. The hex is a
   digest of the content, so editing a skill and reinstalling creates a new id.
2. `list_skills` verifies the catalog.
3. `load_skill` activates it: `SKILL.md` enters your context and the folder is
   copied to `/workspace/.skills/<id>/`. Loading does not run anything.
4. Run its scripts with `run_command` — the sandbox is offline, so a skill that
   needs to download something will fail; say that instead of trying `pip`.

## Removing one

`delete_skill` with the exact id, also under approval. It is refused while a saved
agent still selects the skill. Removing a skill deletes its synced copy from the
current workspace; that part cannot be undone.

## Failures worth recognising

| Result | Meaning |
| --- | --- |
| `Skill install rejected: ...` | The package failed a rule above; fix and retry. |
| `Skill import failed: only UTF-8 text files...` | Binary content or an unreadable archive. |
| GitHub 404 | Repository or folder path is wrong, or the repository is private. |
| `at most 5 MB` | Split the skill, or keep data out of the package. |

Do not run `pip`, `npm`, `git clone` or `curl` to install a skill. Do not report an
installation that did not return `installed: true`.
