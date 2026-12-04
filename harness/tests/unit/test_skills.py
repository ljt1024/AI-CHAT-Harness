import json
from types import SimpleNamespace

from mongomock_motor import AsyncMongoMockClient
from pydantic import ValidationError
import pytest

from agentforge.skills import (SkillManager, SkillPackage, SkillTool, describe_skill,
    remove_synced_skill)
from agentforge.store import MongoDBStore
from agentforge.sandbox.docker_runner import DockerRunner


@pytest.mark.parametrize("path", ["../escape", "/absolute", "a/../b", "a//b", "a/./b",
                                 "a\\b", "a/", "x\x00y"])
def test_skill_rejects_unsafe_paths(path):
    with pytest.raises(ValidationError):
        SkillPackage(name="demo", files={"SKILL.md": "Instructions", path: "unsafe"})


@pytest.mark.parametrize("files", [{"scripts/run.py": "pass"}, {"SKILL.md": " "},
    {"SKILL.md": "x" * 24001}, {"SKILL.md": "run", "scripts": "x", "scripts/a.py": "x"}])
def test_skill_requires_bounded_instructions(files):
    with pytest.raises(ValidationError):
        SkillPackage(name="demo", files=files)


def test_skill_accepts_real_world_sized_files():
    large = "x" * 900_000
    package = SkillPackage(name="demo", files={"SKILL.md": "Instructions", "data/big.csv": large})
    assert package.files["data/big.csv"] == large
    with pytest.raises(ValidationError, match="1 MB"):
        SkillPackage(name="demo", files={"SKILL.md": "Instructions", "data/big.csv": "x" * 1_000_001})
    with pytest.raises(ValidationError, match="5 MB"):
        SkillPackage(name="demo", files={"SKILL.md": "Instructions",
            **{f"data/f{i}.csv": large for i in range(6)}})


async def test_delete_refuses_unknown_skills_and_saved_agent_references():
    store = MongoDBStore("", "test", client=AsyncMongoMockClient())
    manager = SkillManager(store)
    installed = await manager.install(SkillPackage(name="demo", files={"SKILL.md": "Instructions"}))
    tool = SkillTool(manager, "delete_skill")
    missing = await tool.execute({"skill_id": "demo-0123456789ab"})
    assert not missing.ok and "not installed" in missing.error
    assert not (await tool.execute({"skill_id": "../../etc"})).ok
    await store.put("agents", {"id": "saved", "skills": [installed["id"]]})
    blocked = await tool.execute({"skill_id": installed["id"]})
    assert not blocked.ok and "referenced by a saved agent" in blocked.error
    assert await store.get("skills", installed["id"]) is not None
    await store.db.agents.delete_one({"id": "saved"})
    deleted = await tool.execute({"skill_id": installed["id"]})
    assert deleted.ok and json.loads(deleted.output)["deleted"] is True
    assert await store.get("skills", installed["id"]) is None
    assert await manager.catalog() == []


async def test_delete_unloads_skill_and_clears_synced_sandbox_files(tmp_path):
    store = MongoDBStore("", "test", client=AsyncMongoMockClient())
    manager = SkillManager(store)
    installed = await manager.install(SkillPackage(name="demo", files={
        "SKILL.md": "Run scripts/a.py", "scripts/a.py": "print(42)"}))
    box = SimpleNamespace(workspace=SimpleNamespace(root=tmp_path))
    assert (await manager.sync([installed["id"]], box))["changed_files"] == 2
    agent = SimpleNamespace(skills=[installed["id"]])
    result = await SkillTool(manager, "delete_skill", None, box, agent).execute(
        {"skill_id": installed["id"]})
    assert result.ok
    assert json.loads(result.output)["removed_sandbox_files"] is True
    assert json.loads(result.output)["unloaded"] is True
    assert agent.skills == []
    assert not (tmp_path / ".skills" / installed["id"]).exists()
    assert (tmp_path / ".skills").is_dir()


def test_remove_synced_skill_never_follows_a_symlinked_directory(tmp_path):
    (tmp_path / ".skills").mkdir()
    (tmp_path / "victim").mkdir()
    (tmp_path / "victim" / "keep.txt").write_text("keep")
    (tmp_path / ".skills" / "demo-0123456789ab").symlink_to(tmp_path / "victim")
    with pytest.raises(ValueError, match="symlink"):
        remove_synced_skill(tmp_path, "demo-0123456789ab")
    assert (tmp_path / "victim" / "keep.txt").read_text() == "keep"
    with pytest.raises(ValueError, match="Invalid skill identity"):
        remove_synced_skill(tmp_path, "../victim")


async def test_install_is_content_addressed_and_durable():
    store = MongoDBStore("", "test", client=AsyncMongoMockClient())
    manager = SkillManager(store)
    package = SkillPackage(name="demo", files={"SKILL.md": "Instructions", "scripts/a.py": "print(42)"})
    first = await manager.install(package)
    assert (await manager.install(package))["id"] == first["id"]
    assert first["id"] in await SkillManager(store).instructions([first["id"]])
    changed = await manager.install(SkillPackage(name="demo", files={"SKILL.md": "New instructions"}))
    assert changed["id"] != first["id"]
    with pytest.raises(ValueError, match="not installed"):
        await manager.packages(["missing"])


async def test_skill_discovery_is_available_without_sandbox_but_loading_is_denied():
    store = MongoDBStore("", "test", client=AsyncMongoMockClient())
    manager = SkillManager(store)
    installed = await manager.install(SkillPackage(name="demo", files={"SKILL.md": "Instructions"}))
    result = await SkillTool(manager, "list_skills").execute({})
    assert json.loads(result.output)["skills"][0]["id"] == installed["id"]
    blocked = await SkillTool(manager, "load_skill").execute({"skill_id": installed["id"]})
    assert not blocked.ok and "sandbox conversation" in blocked.error


async def test_legacy_installed_skill_without_summary_remains_discoverable():
    store = MongoDBStore("", "test", client=AsyncMongoMockClient())
    await store.put("skills", {"id": "legacy", "name": "demo", "files": {"SKILL.md": "Old instructions"}})
    catalog = await SkillManager(store).catalog()
    assert catalog[0]["summary"] == "Old instructions"


async def test_real_sandbox_incremental_sync_restore_and_symlink_denial(tmp_path, docker_client):
    store = MongoDBStore("", "test", client=AsyncMongoMockClient())
    manager = SkillManager(store)
    installed = await manager.install(SkillPackage(name="demo", files={
        "SKILL.md": "Run scripts/a.py", "scripts/a.py": "print(42)"}))
    runner = DockerRunner(tmp_path, docker_client)
    box = await runner.create()
    try:
        ids = [installed["id"]]
        assert (await manager.sync(ids, box))["changed_files"] == 2
        assert (await manager.sync(ids, box))["changed_files"] == 0
        path = f".skills/{ids[0]}/scripts/a.py"
        result = await runner.execute(box, ["python", path])
        assert result.ok and result.output.strip() == "42"
        await runner.execute(box, ["python", "-c", f"from pathlib import Path; Path({json.dumps(path)}).unlink()"])
        await runner.destroy(box)
        box = await runner.create(workspace=box.workspace)
        assert (await manager.sync(ids, box))["changed_files"] == 1
        assert (await runner.execute(box, ["python", path])).output.strip() == "42"
        await runner.execute(box, ["python", "-c",
            f"from pathlib import Path; p=Path({json.dumps(path)}); p.unlink(); p.symlink_to('/workspace/victim')"])
        with pytest.raises(ValueError, match="sync failed"):
            await manager.sync(ids, box)
        assert not (box.workspace.root / "victim").exists()
    finally:
        await runner.destroy(box)


async def test_real_sandbox_syncs_files_larger_than_exec_argv_limit(tmp_path, docker_client):
    store = MongoDBStore("", "test", client=AsyncMongoMockClient())
    manager = SkillManager(store)
    payload = "print(len(open(__file__).read()))\n" + "#" * 200_000
    installed = await manager.install(SkillPackage(name="demo", files={
        "SKILL.md": "Run scripts/big.py", "scripts/big.py": payload}))
    runner = DockerRunner(tmp_path, docker_client)
    box = await runner.create()
    try:
        assert (await manager.sync([installed["id"]], box))["changed_files"] == 2
        result = await runner.execute(box, ["python", f".skills/{installed['id']}/scripts/big.py"])
        assert result.ok and result.output.strip() == str(len(payload))
    finally:
        await runner.destroy(box)


def _builtin_folder(root, name, body):
    folder = root / name
    folder.mkdir(parents=True)
    (folder / "SKILL.md").write_text(body, encoding="utf-8")
    return folder


async def test_builtin_skills_are_seeded_shared_and_read_only(tmp_path):
    """A fresh install should not answer "no skills" to every account.

    The folder is the source of truth: seeding writes shared rows (empty owner),
    marks them built-in, and refuses removal, because a shared row deleted by one
    account disappears for all of them.
    """
    from agentforge.auth import current_user

    _builtin_folder(tmp_path, "demo-skill", "# Demo\nDo the demo.")
    store = MongoDBStore("", "test", client=AsyncMongoMockClient())
    await store.setup()
    manager = SkillManager(store)
    assert len(await manager.seed_builtin(tmp_path)) == 1

    rows = await store.db.skills.find({}, {"_id": 0}).to_list(length=10)
    assert [(row["owner_id"], row["builtin"]) for row in rows] == [("", True)]
    assert [entry["name"] for entry in await manager.catalog()] == ["demo-skill"]
    assert (await manager.catalog())[0]["builtin"] is True

    installed_id = rows[0]["id"]
    for account in ("user_a", "user_b"):
        token = current_user.set(account)
        try:
            assert [entry["id"] for entry in await manager.catalog()] == [installed_id]
            with pytest.raises(ValueError, match="Built-in skills are shared"):
                await manager.delete(installed_id)
        finally:
            current_user.reset(token)
    assert await store.db.skills.count_documents({"id": installed_id}) == 1


async def test_editing_a_builtin_retires_its_previous_content_id(tmp_path):
    folder = _builtin_folder(tmp_path, "demo-skill", "# Demo\nFirst version.")
    store = MongoDBStore("", "test", client=AsyncMongoMockClient())
    await store.setup()
    manager = SkillManager(store)
    first = (await manager.seed_builtin(tmp_path))[0]["id"]
    (folder / "SKILL.md").write_text("# Demo\nSecond version.", encoding="utf-8")
    second = (await manager.seed_builtin(tmp_path))[0]["id"]

    assert first != second
    assert [row["id"] for row in await store.db.skills.find({}).to_list(length=10)] == [second]


async def test_a_missing_builtin_directory_does_not_retire_what_is_published(tmp_path):
    _builtin_folder(tmp_path, "demo-skill", "# Demo\nBody.")
    store = MongoDBStore("", "test", client=AsyncMongoMockClient())
    await store.setup()
    manager = SkillManager(store)
    await manager.seed_builtin(tmp_path)

    assert await manager.seed_builtin(tmp_path / "typo") == []
    assert await store.db.skills.count_documents({"builtin": True}) == 1


async def test_an_account_can_remove_its_own_copy_of_a_builtin(tmp_path):
    """Same content means the same id, so deletion must name the owner.

    A scoped delete would match the shared row as well and take the built-in away
    from everybody; the account's own row is the only one it may remove.
    """
    from agentforge.auth import current_user

    _builtin_folder(tmp_path, "demo-skill", "# Demo\nBody.")
    store = MongoDBStore("", "test", client=AsyncMongoMockClient())
    await store.setup()
    manager = SkillManager(store)
    shared = (await manager.seed_builtin(tmp_path))[0]

    token = current_user.set("user_a")
    try:
        own = await manager.install(SkillPackage(name="demo-skill",
            files={"SKILL.md": "# Demo\nBody."}))
        assert own["id"] == shared["id"]
        assert len(await manager.catalog()) == 1
        assert (await manager.catalog())[0]["builtin"] is False
        await manager.delete(own["id"])
        assert await store.db.skills.count_documents({"owner_id": "user_a"}) == 0
        assert (await manager.catalog())[0]["builtin"] is True
    finally:
        current_user.reset(token)


def test_a_skill_summary_is_its_first_paragraph_not_its_title():
    """The `/` menu shows one line per skill, so it has to read like a sentence.

    Taking the first 120 characters of SKILL.md pasted the markdown title into the
    body and cut a word in half; this pins the paragraph instead.
    """
    summary = describe_skill({"SKILL.md":
        "# Creating a skill\n\nUse this when the user asks you to create one.\n\nDetails follow."})
    assert summary == "Use this when the user asks you to create one."
    assert describe_skill({"SKILL.md": "# Only a title"}) == "# Only a title"
    assert len(describe_skill({"SKILL.md": "# T\n\n" + "x" * 400})) == 121
    # A sentence that runs long is cut between words, not through one.
    words = describe_skill({"SKILL.md": "# T\n\n" + "alpha " * 40})
    assert words.endswith("…") and not words.endswith("alph…")


def test_a_skill_with_front_matter_describes_itself_in_its_own_words():
    """Skills imported from elsewhere open with YAML, and the menu showed it raw.

    `--- name: ...` is not a summary; the `description` field is the sentence the
    author wrote for this exact spot, so it wins over the prose below it.
    """
    skill = {"SKILL.md": '---\nname: ui-ux-pro-max\ndescription: "Design reviews for web and mobile UIs."\n---\n\n'
                         "# UI/UX\n\nThe long prose paragraph that follows the fence."}
    assert describe_skill(skill) == "Design reviews for web and mobile UIs."
    # No description field: the prose after the fence, never the fence itself.
    plain = {"SKILL.md": "---\nname: demo\n---\n\n# Demo\n\nWhat the skill does."}
    assert describe_skill(plain) == "What the skill does."
    # An unterminated fence is not front matter, so the file is still readable.
    assert describe_skill({"SKILL.md": "---\nname: demo\nWhat the skill does."}) \
        == "--- name: demo What the skill does."
