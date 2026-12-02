"""Two accounts, one process: what each of them can and cannot reach.

Every assertion here is made over HTTP through the real cookie path, so a bug in
the middleware, the ownership filter or the SSE gate shows up as a failed test
rather than as a quiet leak.
"""

import asyncio

import httpx
from mongomock_motor import AsyncMongoMockClient
import pytest

from agentforge.api import create_app
from agentforge.config import Settings
from agentforge.gateway.base import ContentDelta, Done, ToolCallRequest, UsageReport
from agentforge.gateway.registry import ModelGateway
from agentforge.models import ToolCall
from agentforge.store import MongoDBStore
from helpers import AuthedClient, TEST_PASSWORD

SECOND_USER = "second-user"


class CallsCommand:
    """Asks for a run_command, which the agent's policy parks on approval."""

    async def chat_stream(self, req):
        if any(message["role"] == "tool" for message in req.messages):
            yield ContentDelta(text="Done.")
        else:
            yield ToolCallRequest(call=ToolCall(name="run_command",
                                                arguments={"command": "echo hello"}))
        yield UsageReport(tokens_in=10, tokens_out=5, usd=0.00001)
        yield Done()


class Answers:
    async def chat_stream(self, req):
        yield ContentDelta(text="A short answer.")
        yield UsageReport(tokens_in=10, tokens_out=5, usd=0.00001)
        yield Done()


@pytest.fixture
async def service(tmp_path):
    store = MongoDBStore("", "test", client=AsyncMongoMockClient())
    gateway = ModelGateway()
    gateway.register("deepseek", CallsCommand())
    # `mcp_allow_private` is what lets the MCP isolation case register the local
    # stub; the address gate itself is covered by its own tests.
    settings = Settings(_env_file=None, admin_password=TEST_PASSWORD, mcp_allow_private=True,
                        agentforge_workspace=tmp_path, sandbox_warm_size=0)
    app = create_app(settings, store, gateway)
    async with app.router.lifespan_context(app):
        await app.state.auth.create_user(SECOND_USER, TEST_PASSWORD)
        yield app, store, settings


def client_for(app):
    return AuthedClient(transport=httpx.ASGITransport(app=app), base_url="http://test")


def anonymous(app):
    return httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test")


async def login(client, username):
    response = await client.post("/api/auth/login",
                                 json={"username": username, "password": TEST_PASSWORD})
    assert response.status_code == 200, response.text
    client.cookies.clear()
    client.cookies.set("agentforge_session",
                       response.cookies.get("agentforge_session"), domain="test.local")
    return response.json()["data"]


# Routes a visitor may reach without an account. Everything else answers 401.
TRIAL = [
    ("GET", "/api/agents"),
    ("GET", "/api/models"),
    ("GET", "/api/interventions/policy"),
    ("GET", "/api/approvals"),
]

# Changing the installation is not part of a trial: these stay behind the wall.
ACCOUNT_ONLY = [
    ("POST", "/api/agents"),
    ("GET", "/api/sessions"),
    ("GET", "/api/skills"),
    ("POST", "/api/skills"),
    ("GET", "/api/mcp/servers"),
    ("GET", "/api/traces/anything"),
    ("POST", "/api/sandbox/exec"),
    ("DELETE", "/api/sessions/anything"),
]


async def test_anonymous_requests_reach_only_the_trial_routes(service):
    app, _, _ = service
    async with anonymous(app) as client:
        for method, path in ACCOUNT_ONLY:
            response = await client.request(method, path, json={})
            assert response.status_code == 401, f"{method} {path} -> {response.status_code}"
        for method, path in TRIAL:
            response = await client.request(method, path, json={})
            assert response.status_code == 200, f"{method} {path} -> {response.status_code}"
        assert (await client.get("/api/auth/me")).json()["data"] is None


async def test_login_logout_and_cookie_flags(service):
    app, _, _ = service
    async with anonymous(app) as client:
        response = await client.post("/api/auth/login",
                                     json={"username": "admin", "password": TEST_PASSWORD})
        cookie = response.headers["set-cookie"]
        assert "httponly" in cookie.lower() and "samesite=lax" in cookie.lower()
        assert "secure" not in cookie.lower(), "plain-HTTP development must still work"
        assert (await client.get("/api/auth/me")).json()["data"]["username"] == "admin"
        assert (await client.post("/api/auth/logout")).status_code == 200
        # Signing out returns the caller to the trial, not to a dead page.
        assert (await client.get("/api/skills")).status_code == 401
        me = (await client.get("/api/auth/me")).json()
        assert me["data"] is None
        assert me["guest"]["turnsLeft"] == 4


async def test_a_wrong_password_is_rejected_without_a_cookie(service):
    app, _, _ = service
    async with anonymous(app) as client:
        response = await client.post("/api/auth/login",
                                     json={"username": "admin", "password": "definitely-wrong"})
        assert response.status_code == 401
        assert "set-cookie" not in response.headers


async def test_agents_sessions_and_traces_do_not_cross_accounts(service):
    app, _, _ = service
    async with client_for(app) as first:
        created = await first.post("/api/agents", json={"name": "Mine", "tools": []})
        assert created.status_code == 201
        agent_id = created.json()["data"]["id"]
        started = await first.post("/api/sessions", json={"agent_id": agent_id,
                                                          "task": "Say something"})
        assert started.status_code == 201
        session_id = started.json()["session_id"]
        for _ in range(100):
            if app.state.runs.get(session_id) is None:
                break
            await asyncio.sleep(0.02)

        async with client_for(app) as second:
            await login(second, SECOND_USER)
            listed = await second.get("/api/agents")
            assert agent_id not in [agent["id"] for agent in listed.json()["data"]]
            assert (await second.get(f"/api/traces/{session_id}")).status_code == 404
            assert (await second.get(f"/api/sessions/{session_id}/context")).status_code == 404
            assert (await second.delete(f"/api/sessions/{session_id}")).status_code == 404
            assert (await second.post(f"/api/sessions/{session_id}/stop")).status_code == 404
            assert (await second.get(f"/api/sessions/{session_id}/events")).status_code == 404
            # Keeping the same id must not let B continue A's conversation.
            hijack = await second.post("/api/agents/run", json={
                "input": "continue please", "sessionId": session_id, "stream": False})
            assert hijack.status_code == 404
            # And A's agent id is not a handle B can run either.
            borrowed = await second.post("/api/sessions", json={"agent_id": agent_id,
                                                                "task": "run it"})
            assert borrowed.status_code == 404

        assert (await first.get(f"/api/traces/{session_id}")).status_code == 200


async def test_the_same_skill_content_installs_separately(service):
    app, store, _ = service
    package = {"name": "shared-demo", "files": {"SKILL.md": "# Shared\n\nSame bytes."}}
    # Built-in skills are shared rows, so every account sees them; what must not
    # cross accounts is what someone installed themselves.
    def owned(data):
        return [item for item in data if not item.get("builtin")]
    async with client_for(app) as first:
        assert (await first.post("/api/skills", json=package)).status_code == 201
        async with client_for(app) as second:
            await login(second, SECOND_USER)
            assert owned((await second.get("/api/skills")).json()["data"]) == []
            assert (await second.post("/api/skills", json=package)).status_code == 201
            mine = owned((await first.get("/api/skills")).json()["data"])
            theirs = owned((await second.get("/api/skills")).json()["data"])
    assert len(mine) == 1 and len(theirs) == 1
    assert mine[0]["id"] == theirs[0]["id"], "the id is content-derived, the row is per owner"
    rows = await store.db.skills.count_documents({"id": mine[0]["id"]})
    assert rows == 2, "two rows, one per account, both unique within their owner"
    async with client_for(app) as second:
        await login(second, SECOND_USER)
        assert (await second.delete(f"/api/skills/{theirs[0]['id']}")).status_code == 200
        async with client_for(app) as first:
            assert len(owned((await first.get("/api/skills")).json()["data"])) == 1, \
                "B deleting its copy must leave A's alone"


async def test_an_approval_cannot_be_resolved_by_another_account(service):
    app, _, _ = service
    async with client_for(app) as first:
        created = await first.post("/api/agents", json={
            "name": "Needs approval", "tools": ["run_command"],
            "permissions": {"run_command": "confirm"}})
        agent_id = created.json()["data"]["id"]
        started = await first.post("/api/sessions", json={"agent_id": agent_id,
                                                          "task": "run it"})
        assert started.status_code == 201
        for _ in range(200):
            if app.state.approvals.pending:
                break
            await asyncio.sleep(0.02)
        assert app.state.approvals.pending, "the command should be waiting for a human"
        call_id = next(iter(app.state.approvals.pending))

        async with client_for(app) as second:
            await login(second, SECOND_USER)
            assert (await second.get("/api/approvals")).json()["data"] == []
            denied = await second.post(f"/api/approvals/{call_id}", json={"approved": True})
            assert denied.status_code == 404, "B must not be able to approve A's command"
        assert call_id in app.state.approvals.pending, "the request is still pending"
        assert (await first.post(f"/api/approvals/{call_id}",
                                 json={"approved": False})).status_code == 200
        assert (await first.post(f"/api/approvals/{call_id}",
                                 json={"approved": True})).status_code == 409


async def test_an_artifact_is_downloadable_only_by_its_owner(service):
    app, store, _ = service
    async with client_for(app) as first:
        owner = (await first.get("/api/auth/me")).json()["data"]["id"]
        await store.put("sessions", {"id": "theirs"}, owner=owner)
        await store.put("artifacts", {"id": "file-1", "sessionId": "theirs",
            "artifact": {"fileId": "file-1", "fileName": "note.txt", "format": "txt",
                         "mimeType": "text/plain", "size": 5},
            "content": b"hello", "sha256": "x"}, owner=owner)
        assert (await first.get("/api/files/file-1/download")).status_code == 200
        async with client_for(app) as second:
            await login(second, SECOND_USER)
            assert (await second.get("/api/files/file-1/download")).status_code == 404


async def test_a_cross_origin_write_is_refused(service):
    app, _, _ = service
    async with client_for(app) as client:
        response = await client.post("/api/agents", json={"name": "Cross", "tools": []},
                                     headers={"Origin": "https://evil.example"})
        assert response.status_code == 403
        same = await client.post("/api/agents", json={"name": "Same", "tools": []},
                                 headers={"Origin": "http://test"})
        assert same.status_code == 201


async def test_an_uploaded_file_does_not_cross_accounts(service):
    """The blob lives on the same disk for everybody, so this is the door that matters.

    An upload is allowed before the first run creates its session row (the reader
    attaches a file while composing), which means the file id travels through a
    window where no session exists to check against. Ownership has to hold on the
    row itself, not on the session.
    """
    app, store, _ = service
    async with client_for(app) as first:
        uploaded = await first.post("/api/sessions/upload-a/files",
                                    files={"file": ("note.txt", b"hello from A", "text/plain")})
        assert uploaded.status_code == 201, uploaded.text
        file_id = uploaded.json()["data"]["fileId"]

        async with client_for(app) as second:
            await login(second, SECOND_USER)
            # A draft conversation has no session row yet, so this door answers 200
            # for anyone -- and must therefore answer with nothing at all.
            theirs = await second.get("/api/sessions/upload-a/files")
            assert theirs.status_code in (200, 404), theirs.text
            if theirs.status_code == 200:
                assert theirs.json()["data"] == [], "A's file names must not leak into B's list"
            # The file id is not a handle that skips the session check.
            assert (await second.get(f"/api/files/{file_id}/download")).status_code == 404
            assert (await second.delete(f"/api/sessions/upload-a/files/{file_id}")).status_code == 404

        # A still has it: a refused stranger must not cost the owner anything.
        assert (await first.get(f"/api/files/{file_id}/download")).status_code == 200
        rows = await store.db.session_files.count_documents({"id": file_id})
        assert rows == 1, "the stranger's delete must not have removed the row"


async def test_an_mcp_server_and_its_token_stay_with_its_owner(service, mcp_service):
    """A registered row carries a credential, so this one is worth explicit proof."""
    app, store, _ = service
    url, _workspace = mcp_service
    async with client_for(app) as first:
        created = await first.post("/api/mcp/servers", json={
            "id": "private_feed", "url": url, "token": "sk-owned-by-a"})
        assert created.status_code == 201, created.text
        mine = [server["id"] for server in (await first.get("/api/mcp/servers")).json()["data"]]
        assert "private_feed" in mine, "the owner must still see the row it just wrote"

        async with client_for(app) as second:
            await login(second, SECOND_USER)
            listed = (await second.get("/api/mcp/servers")).json()["data"]
            assert "private_feed" not in [server["id"] for server in listed]
            # The id is guessable by design (it names a service), so every write
            # path has to answer 404 rather than act on somebody else's row.
            assert (await second.delete("/api/mcp/servers/private_feed")).status_code == 404
            assert (await second.patch("/api/mcp/servers/private_feed",
                                       json={"enabled": False})).status_code == 404

        # A's row is untouched, token included.
        row = await store.db.mcp_servers.find_one({"id": "private_feed"}, {"_id": 0})
        assert row["owner_id"] != "" and row["enabled"] is True
        assert "sk-owned-by-a" not in str(row.get("token", "")), \
            "the plaintext token must not be stored on the row"


async def test_disabling_an_account_ends_its_sessions(service):
    app, _, _ = service
    async with client_for(app) as client:
        user = (await client.get("/api/auth/me")).json()["data"]
        assert (await client.get("/api/agents")).status_code == 200
        await app.state.auth.revoke_user(user["id"])
        # The revoked session drops the caller to the anonymous trial; what it
        # must never do is keep answering as the account.
        assert (await client.get("/api/skills")).status_code == 401
        assert (await client.get("/api/auth/me")).json()["data"] is None
