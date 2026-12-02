# Creating a skill

Use this when the user asks you to create, write, or improve a skill — a reusable
procedure this agent can load in later conversations.

A skill is a folder whose root holds `SKILL.md`. Nothing else is required, and
nothing else is interpreted: there is no frontmatter, no schema, no manifest. The
text of `SKILL.md` is injected into your context when the skill is loaded, and the
other files in the folder are copied next to it so the instructions can point at
scripts and templates.

## Layout

```
my-skill/
  SKILL.md          required, the instructions
  scripts/build.py  optional, run with run_command
  templates/        optional, referenced by relative path
```

## Hard limits (enforced at install time)

- Folder name: `[a-z][a-z0-9-]{0,39}` — lowercase letters, digits and hyphens.
- `SKILL.md`: nonempty, at most 24 KB.
- Any one file: at most 1 MB. Whole package: at most 100 files and 5 MB.
- UTF-8 text only. A NUL byte means the file is treated as binary and rejected.
- Relative paths only: no leading `/`, no `..`, no `a//b`, no backslashes.

## How to write the instructions

Write them for the agent that will run them, months later, with no memory of this
conversation. Structure that works:

1. **When to use this** — the request shapes that should trigger the skill, and
   the ones that should not.
2. **Inputs** — what you must find in the workspace, ask for, or assume.
3. **Steps** — concrete commands and file paths. Prefer a script the skill ships
   over a paragraph the agent has to translate into code.
4. **Verify** — how to prove the output exists and is correct (a file size, a row
   count, a rendered page). Never write "check that it worked".
5. **Limits** — what the skill deliberately does not do.

Keep it procedural. Do not paste a whole tutorial: the agent already knows how to
program, it needs the decisions that are specific to this task.

## The environment your skill runs in

The sandbox is offline and has no package manager. `pip install` will fail, and so
will any `curl`/`git clone`. Assume Python 3.12 with:

`reportlab`, `openpyxl`, `python-pptx`, `python-docx`, `pillow`, `matplotlib`,
`pandas`, plus the standard library.

A skill that needs another library cannot run here. Say so in the skill, or write
the equivalent with what is installed.

Files the agent writes live in `/workspace` for the rest of the conversation. A
loaded skill's own files are at `/workspace/.skills/<skill-id>/` — read
`__file__`-relative paths from there rather than hardcoding the id.

## Build it, then install it

1. Write the folder into the workspace with `write_file` (paths like
   `draft-my-skill/SKILL.md`).
2. Run the scripts you shipped, at least once, on a real input. A skill whose
   example fails is worse than no skill.
3. Install it. From the workspace folder:

   ```
   install_skill {"source": "workspace", "path": "draft-my-skill"}
   ```

   or inline, passing the files you just wrote:

   ```
   install_skill {"source": "inline", "name": "my-skill",
                  "files": {"SKILL.md": "...", "scripts/build.py": "..."}}
   ```

4. Installation requires human approval — ask for it, do not try to work around it.
5. `list_skills` to confirm the id (`<name>-<12 hex>`), then `load_skill` if the
   user wants to use it right away.

Do not claim a skill was created until `install_skill` returned `installed: true`
with an id. If it returned an error, fix the package and try again.
