import hashlib
import json
import logging
import os
from pathlib import Path, PurePosixPath
import re
import shutil
import tarfile
import tempfile

from pydantic import BaseModel, Field, ValidationError, model_validator

from agentforge.models import ToolResult
from agentforge.skill_sources import (DOC_LIMIT, FILE_LIMIT, PACKAGE_LIMIT,
    SkillInstallRequest, resolve_skill_source)


SKILL_TOOL_NAMES = ("list_skills", "load_skill", "install_skill", "delete_skill")
# Installed IDs are "<name>-<12 hex>"; anything else must never reach a delete path.
SKILL_ID_PATTERN = r"[a-z][a-z0-9-]{0,39}-[a-f0-9]{12}"

logger = logging.getLogger(__name__)


class SkillPackage(BaseModel):
    name: str = Field(pattern=r"^[a-z][a-z0-9-]{0,39}$")
    files: dict[str, str] = Field(min_length=1, max_length=100)

    @model_validator(mode="after")
    def validate_files(self):
        if not self.files.get("SKILL.md", "").strip():
            raise ValueError("A nonempty SKILL.md is required at the folder root.")
        if len(self.files["SKILL.md"].encode()) > DOC_LIMIT:
            raise ValueError("SKILL.md must be at most 24 KB.")
        total = 0
        for name, content in self.files.items():
            if "\x00" in content:
                raise ValueError("Binary files containing NUL bytes are not supported.")
            path = PurePosixPath(name)
            if (not re.fullmatch(r"[a-zA-Z0-9_./-]{1,160}", name) or path.is_absolute()
                    or any(part in {".", ".."} for part in name.split("/"))
                    or str(path) != name):
                raise ValueError("Skill files must have safe relative paths.")
            if len(content.encode()) > FILE_LIMIT:
                raise ValueError("Each skill file must be at most 1 MB.")
            total += len(content.encode())
            if any(other.startswith(name + "/") for other in self.files):
                raise ValueError("A file cannot also be a directory.")
        if total > PACKAGE_LIMIT:
            raise ValueError("A skill package must be at most 5 MB.")
        return self


def sync_skill_file(root: Path, relative: str, content: str) -> bool:
    """Write one skill file into the sandbox workspace from the host side.

    The sandbox workspace is bind-mounted at /workspace, so files written here
    are immediately visible inside the container. Unlike the previous
    in-container sync worker, content never travels through exec argv, which
    Linux caps at 128 KB per argument. Never follow a symlink into user files.
    """
    parts = PurePosixPath(relative).parts
    directory = root
    for part in parts[:-1]:
        directory = directory / part
        if directory.is_symlink():
            raise ValueError("Skill directory is a symlink")
        if not directory.exists():
            directory.mkdir()
    target = root / relative
    if target.is_symlink():
        raise ValueError("Skill file is a symlink")
    data = content.encode()
    changed = not target.exists() or hashlib.sha256(target.read_bytes()).digest() \
        != hashlib.sha256(data).digest()
    if changed:
        fd, temp = tempfile.mkstemp(dir=target.parent)
        try:
            with os.fdopen(fd, "wb") as handle:
                handle.write(data)
            os.replace(temp, target)
        finally:
            if os.path.exists(temp):
                os.unlink(temp)
    return changed


def remove_synced_skill(root: Path, identity: str) -> bool:
    """Delete a skill's synced directory from a sandbox workspace from the host side.

    Only the exact "<name>-<digest>" directory under .skills is touched, so a
    deleted skill cannot take user files with it; a symlinked skill directory is
    refused instead of followed.
    """
    if not re.fullmatch(SKILL_ID_PATTERN, identity):
        raise ValueError("Invalid skill identity.")
    target = root / ".skills" / identity
    if target.is_symlink():
        raise ValueError("Skill directory is a symlink")
    if not target.is_dir():
        return False
    shutil.rmtree(target)
    return True


def front_matter(text: str) -> tuple[dict[str, str], list[str]]:
    """Split a leading `---` block off SKILL.md, returning its fields and the body.

    Skills written for other clients open with YAML front matter, and its
    `description` is exactly the one-liner this catalogue wants. Reading the file
    top-down without looking for it turned the menu row into `--- name: ...`, so
    the block is parsed when it is there and ignored when it is not.
    """
    lines = text.splitlines()
    if not lines or lines[0].strip() != "---":
        return {}, lines
    for end in range(1, len(lines)):
        if lines[end].strip() not in {"---", "..."}:
            continue
        fields: dict[str, str] = {}
        for line in lines[1:end]:
            key, sep, value = line.partition(":")
            if sep and key.strip():
                fields[key.strip().lower()] = value.strip().strip("\"'")
        return fields, lines[end + 1:]
    # An unterminated block is not front matter; treat the whole file as prose
    # rather than swallowing the document looking for a closing fence.
    return {}, lines


def describe_skill(files: dict[str, str]) -> str:
    """One line about the skill, for the catalogue and the `/` menu.

    The first 120 characters of SKILL.md used to be the summary, which pasted the
    markdown title into the sentence and read like a truncated file rather than a
    description. Then the author's own `description` field, when the skill
    carries front matter; otherwise the first paragraph after the title, which is
    what they wrote to explain it.
    """
    meta, body = front_matter(files.get("SKILL.md", ""))
    lines = [line.strip() for line in body]
    paragraph = []
    for line in lines:
        if not line:
            if paragraph:
                break
            continue
        # The title describes the skill by name already; the line under it says
        # what it is for.
        if not paragraph and line.startswith("#"):
            continue
        paragraph.append(line)
        if len(" ".join(paragraph)) >= 120:
            break
    prose = re.sub(r"\s+", " ", " ".join(paragraph) or (lines[0] if lines else ""))
    summary = re.sub(r"\s+", " ", meta.get("description", "")) or prose
    if len(summary) > 120:
        # Cut between words: "…for a chart. Eve" reads like a typo, and the menu
        # shows one line, so the ellipsis is doing the truncating.
        head = summary[:120]
        summary = (head.rsplit(" ", 1)[0] if " " in head else head).rstrip(" ,.;:—-") + "…"
    return summary


class SkillManager:
    def __init__(self, store):
        self.store = store

    @staticmethod
    def identity(package: SkillPackage) -> tuple[str, str]:
        """Content digest and the id derived from it.

        The same content installed twice is the same id, which is what lets the
        built-in seed be idempotent and lets a user's copy coexist with the shared
        one under a composite key instead of overwriting it.
        """
        digest = hashlib.sha256(json.dumps(package.files, sort_keys=True).encode()).hexdigest()
        return digest, f"{package.name}-{digest[:12]}"

    async def install(self, package: SkillPackage, provenance=None):
        digest, identity = self.identity(package)
        return await self.store.put("skills", {"id": identity,
            "name": package.name, "sha256": digest,
            "summary": describe_skill(package.files),
            "files": package.files, "provenance": provenance or {"source": "upload"}})

    async def seed_builtin(self, directory):
        """Publish `directory` as shared, read-only skills.

        Built-ins live under the empty owner, next to the built-in agent and the
        MCP catalogue, so every account can load them and none can replace them.
        The folder is the truth: a built-in whose content changed gets a new
        content id, and the row left behind by the old content is removed here
        rather than accumulating as a duplicate name in every catalogue.
        """
        root = Path(directory)
        # A missing folder is not "no built-ins any more": a typo in the path would
        # otherwise retire every published row. Absence is reported, not obeyed.
        if not root.is_dir():
            logger.warning("Built-in skills directory is missing: %s", root)
            return []
        published = []
        for folder in sorted(path for path in root.iterdir() if path.is_dir()):
            files = {}
            for path in sorted(folder.rglob("*")):
                if path.is_symlink() or not path.is_file():
                    continue
                files[path.relative_to(folder).as_posix()] = path.read_text("utf-8")
            try:
                package = SkillPackage(name=folder.name, files=files)
            except (ValidationError, UnicodeDecodeError, OSError) as exc:
                logger.warning("Skipped built-in skill %s: %s", folder.name, exc)
                continue
            digest, identity = self.identity(package)
            published.append(await self.store.put("skills", {"id": identity,
                "name": package.name, "sha256": digest,
                "summary": describe_skill(package.files), "files": package.files,
                "provenance": {"source": "builtin"}, "builtin": True}, owner=""))
        keep = [row["id"] for row in published]
        stale = await self.store.db.skills.delete_many(
            {"owner_id": "", "builtin": True, "id": {"$nin": keep}})
        if stale.deleted_count:
            logger.info("Retired %d built-in skill rows no longer on disk", stale.deleted_count)
        return published

    async def catalog(self):
        # Scoped to the caller: two accounts can hold the same content-derived id,
        # and a list of everybody's skills would leak what other people installed.
        # The shared tier brings the built-ins in; when an account installed the
        # very same content, the two rows share an id and only one entry may be
        # listed — the account's own, so that removing it is allowed.
        packages = await self.store.db.skills.find(
            self.store.scope(), {"_id": 0, "id": 1, "name": 1, "summary": 1,
                                 "builtin": 1, "owner_id": 1}
        ).to_list(length=10000)
        unique = {}
        for package in packages:
            owned = bool(package.pop("owner_id", ""))
            package["builtin"] = bool(package.get("builtin"))
            if package["id"] not in unique or owned:
                unique[package["id"]] = package
        for package in unique.values():
            if "summary" not in package:
                original = await self.store.get("skills", package["id"])
                package["summary"] = describe_skill(original["files"])
        return sorted(unique.values(), key=lambda package: package["name"])


    async def packages(self, identities):
        packages = []
        for identity in dict.fromkeys(identities):
            package = await self.store.get("skills", identity)
            if not package:
                raise ValueError(f"Skill is not installed: {identity}")
            packages.append(package)
        return packages

    async def instructions(self, identities):
        return "\n\n".join(f"Skill: {p['name']}\nDirectory: /workspace/.skills/{p['id']}\n"
            f"{p['files']['SKILL.md']}" for p in await self.packages(identities))

    async def sync(self, identities, sandbox):
        changed = 0
        try:
            for package in await self.packages(identities):
                prefix = PurePosixPath(".skills") / package["id"]
                for path, content in package["files"].items():
                    changed += sync_skill_file(sandbox.workspace.root, str(prefix / path), content)
        except (OSError, ValueError) as exc:
            raise ValueError("Skill sync failed. Check sandbox health and .skills paths.") from exc
        return {"changed_files": changed}

    async def delete(self, identity):
        """Remove an installed skill, refusing when a saved agent still selects it.

        The owner filter names this account explicitly rather than going through
        `scope()`: an id is the digest of the content, so an account that happened
        to install the same skill as a built-in holds a row with the same id, and
        a scoped delete could remove the shared one instead of its own.
        """
        owner = self.store.current_owner()
        package = await self.store.db.skills.find_one(
            {"id": identity, "owner_id": owner}, {"_id": 0})
        if package is None:
            shared = await self.store.db.skills.find_one(
                {"id": identity, "owner_id": ""}, {"_id": 0, "name": 1})
            if shared is not None:
                raise ValueError("Built-in skills are shared with every account and cannot be "
                                 f"deleted: {shared['name']}")
            raise ValueError(f"Skill is not installed: {identity}")
        if await self.store.list("agents", {"skills": identity}):
            raise ValueError("Skill is referenced by a saved agent; remove it from that agent first.")
        await self.store.db.skills.delete_one({"id": identity, "owner_id": owner})
        return package


class SkillTool:
    source = "builtin"
    permission = "auto"

    def __init__(self, manager, name, runner=None, sandbox=None, agent=None,
                 on_loaded=None, on_installed=None, on_deleted=None):
        self.manager, self.name = manager, name
        self.runner, self.sandbox, self.agent = runner, sandbox, agent
        self.on_loaded = on_loaded
        self.on_installed = on_installed
        self.on_deleted = on_deleted
        if name == "install_skill":
            self.permission = "confirm"
            self.description = "Install a skill after human approval. Sources: github (public GitHub folder URL, optional revision/path), workspace (folder in current Docker /workspace), inline (explicit name and UTF-8 files including SKILL.md). GitHub files are downloaded by this backend tool even when the sandbox is offline or the shell is restricted; no shell network access is needed. Never use pip/npm/curl or run_command to install skills. Import only; does not execute scripts or install dependencies. Return the installed ID, then use load_skill if requested. Ask the user for a source if missing; never invent one."
            self.schema = SkillInstallRequest.model_json_schema()
        elif name == "delete_skill":
            self.permission = "confirm"
            self.description = "Delete an installed skill after human approval. Removes the skill record, its files already synced into this sandbox and its active load. Refused when a saved agent still selects the skill. Deleting installed files is irreversible; confirm the exact skill_id from list_skills and never invent one."
            self.schema = {"type": "object", "properties": {"skill_id": {
                "type": "string", "pattern": SKILL_ID_PATTERN}}, "required": ["skill_id"],
                "additionalProperties": False}
        elif name == "list_skills":
            self.description = "Discover installed skills, their IDs and summaries. Inspect this catalog before claiming a skill is unavailable."
            self.schema = {"type": "object", "properties": {"offset": {
                "type": "integer", "minimum": 0}}, "additionalProperties": False}
        else:
            self.description = "Load a relevant installed skill by ID: read SKILL.md and synchronize its files into the sandbox. Then follow its instructions using run_command inside the offline Docker sandbox; commands run automatically unless the agent explicitly requires approval."
            self.schema = {"type": "object", "properties": {"skill_id": {"type": "string"}},
                "required": ["skill_id"], "additionalProperties": False}

    async def execute(self, args):
        if self.name == "delete_skill":
            identity = args.get("skill_id")
            if not isinstance(identity, str) or not re.fullmatch(SKILL_ID_PATTERN, identity):
                return ToolResult(ok=False, error="delete_skill requires an exact installed skill_id from list_skills.")
            try:
                package = await self.manager.delete(identity)
                cleaned = False
                if self.sandbox is not None:
                    cleaned = remove_synced_skill(self.sandbox.workspace.root, identity)
            except ValueError as exc:
                return ToolResult(ok=False, error=str(exc))
            unloaded = False
            if self.agent is not None and identity in self.agent.skills:
                self.agent.skills.remove(identity)
                unloaded = True
            if self.on_deleted:
                await self.on_deleted(package)
            return ToolResult(ok=True, output=json.dumps({"deleted": True, "id": identity,
                "name": package["name"], "removed_sandbox_files": cleaned, "unloaded": unloaded,
                "next": "Use list_skills to verify the catalog. Re-install with install_skill if it was removed by mistake."}))
        if self.name == "install_skill":
            try:
                request = SkillInstallRequest.model_validate(args)
                source = await resolve_skill_source(request, self.sandbox)
                package = SkillPackage(name=source.name, files=source.files)
                installed = await self.manager.install(package, source.provenance)
            except (UnicodeError, tarfile.TarError):
                return ToolResult(ok=False, error="Skill import failed: only UTF-8 text files in a valid skill folder are supported. Nothing was installed.")
            except ValidationError as exc:
                return ToolResult(ok=False, error="Skill install rejected: " + "; ".join(
                    e["msg"] for e in exc.errors(include_input=False)[:3]))
            except ValueError as exc:
                return ToolResult(ok=False, error=str(exc))
            if self.on_installed:
                await self.on_installed(installed)
            return ToolResult(ok=True, output=json.dumps({"installed": True, "id": installed["id"],
                "name": installed["name"], "sha256": installed["sha256"],
                "file_count": len(installed["files"]), "files": list(installed["files"])[:8],
                "provenance": installed["provenance"], "next": "Use load_skill with this ID to activate it. No scripts or dependency installers were executed."}))
        if self.name == "list_skills":
            catalog = await self.manager.catalog()
            offset = args.get("offset", 0)
            return ToolResult(ok=True, output=json.dumps({"skills": catalog[offset:offset + 8],
                "next_offset": offset + 8 if len(catalog) > offset + 8 else None}, ensure_ascii=False))
        if self.sandbox is None:
            return ToolResult(ok=False, error="This conversation uses host tools. Start a new Docker sandbox conversation to load and run skills; the skill catalog is available via list_skills.")
        identity = args["skill_id"]
        package = (await self.manager.packages([identity]))[0]
        if identity not in self.agent.skills and len(self.agent.skills) >= 8:
            return ToolResult(ok=False, error="At most eight skills can be loaded per run.")
        sync = await self.manager.sync([identity], self.sandbox)
        instructions = await self.manager.instructions([identity])
        if identity not in self.agent.skills:
            self.agent.skills.append(identity)
        if self.on_loaded:
            await self.on_loaded(package)
        return ToolResult(ok=True, output=f"Loaded skill. Synced {sync['changed_files']} files. "
            "Use read_file on the skill's SKILL.md for full instructions if this result is truncated. "
            "Run scripts only through run_command in the Docker sandbox. Routine sandbox commands "
            "run automatically unless the agent explicitly requires approval.\n" + instructions)
