import asyncio

import httpx
from mongomock_motor import AsyncMongoMockClient

from agentforge.api import create_app
from agentforge.config import Settings
from agentforge.gateway.base import ContentDelta, Done, ToolCallRequest
from agentforge.gateway.registry import ModelGateway
from agentforge.models import RunResult, ToolCall
from agentforge.store import MongoDBStore
from helpers import AuthedClient, TEST_PASSWORD


def make_store():
    return MongoDBStore("", "test", client=AsyncMongoMockClient())


class Answer:
    """Immediately produces a final answer, no tool calls."""

    async def chat_stream(self, req):
        yield ContentDelta(text="hello")
        yield Done()


async def wait_until(predicate, timeout=5.0):
    loop = asyncio.get_running_loop()
    deadline = loop.time() + timeout
    while loop.time() < deadline:
        if predicate():
            return True
        await asyncio.sleep(0.01)
    return False


async def test_run_endpoint_can_resume_from_a_checkpoint(tmp_path, monkeypatch):
    """resume has to reach the runtime; before it did, checkpoint recovery was dead code."""
    import agentforge.api as api

    calls = []

    async def fake_run(self, agent, task, session_id, events, turn_id=None, resume=False):
        calls.append(resume)
        result = RunResult(trace_id="t", session_id=session_id, turn_id=turn_id or "turn",
                           output="resumed", stop_reason="completed")
        await events.emit({"type": "done", "sessionId": session_id, "result": result.model_dump()})
        return result

    monkeypatch.setattr(api.Runtime, "run", fake_run)
    gateway = ModelGateway()
    gateway.register("deepseek", Answer())
    app = create_app(Settings(_env_file=None, admin_password=TEST_PASSWORD, agentforge_workspace=tmp_path, sandbox_warm_size=0),
                     make_store(), gateway)
    async with app.router.lifespan_context(app):
        async with AuthedClient(transport=httpx.ASGITransport(app=app),
                                     base_url="http://test") as client:
            for index, resume in enumerate((False, True)):
                response = await client.post("/api/agents/run", json={
                    "input": "continue please", "sessionId": f"s{index}", "resume": resume})
                assert response.status_code == 200
    # The task the runtime sees came from the checkpoint, so let the call settle.
    await asyncio.sleep(0.05)
    assert calls == [False, True]


async def test_health_reports_every_dependency(tmp_path):
    gateway = ModelGateway()
    gateway.register("deepseek", Answer())
    app = create_app(Settings(_env_file=None, admin_password=TEST_PASSWORD, agentforge_workspace=tmp_path, sandbox_warm_size=0),
                     make_store(), gateway)
    async with app.router.lifespan_context(app):
        async with AuthedClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as client:
            payload = (await client.get("/health")).json()
    assert payload["mode"] == "runtime"
    assert payload["database"] is True
    # The old endpoint only reported the database, so a missing model key or a
    # stopped Docker daemon stayed invisible until a run failed.
    assert set(payload) >= {"status", "database", "model_key", "docker", "sandbox", "active_runs"}
    assert "states" in payload["sandbox"] and "circuit" in payload["sandbox"]
    assert payload["active_runs"] == 0


async def test_session_can_be_stopped_and_pending_approval_released(tmp_path):
    class AskThenAnswer:
        """First turn requests a confirmed tool; once it returns, just answer."""

        async def chat_stream(self, req):
            if any(m["role"] == "tool" for m in req.messages):
                yield ContentDelta(text="done")
            else:
                yield ToolCallRequest(call=ToolCall(name="run_command", arguments={"command": "pwd"}))
            yield Done()

    store = make_store()
    gateway = ModelGateway()
    gateway.register("deepseek", AskThenAnswer())
    settings = Settings(_env_file=None, admin_password=TEST_PASSWORD, agentforge_workspace=tmp_path, sandbox_warm_size=0)
    app = create_app(settings, store, gateway)
    async with app.router.lifespan_context(app):
        async with AuthedClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as client:
            created = await client.post("/api/agents", json={"name": "Shell", "tools": ["run_command"],
                "permissions": {"run_command": "confirm"}})
            assert created.status_code == 201
            agent_id = created.json()["data"]["id"]
            started = await client.post("/api/sessions", json={"agent_id": agent_id, "task": "Run pwd"})
            assert started.status_code == 201
            session_id = started.json()["session_id"]
            assert await wait_until(lambda: bool(app.state.approvals.pending))
            approval_id = next(iter(app.state.approvals.pending))
            listed = (await client.get("/api/approvals")).json()["data"]
            assert [item["id"] for item in listed] == [approval_id]

            stopped = await client.post(f"/api/sessions/{session_id}/stop")
            assert stopped.status_code == 200
            assert stopped.json()["data"]["cancelled_approvals"] == [approval_id]
            # The blocked approval is released and the run no longer lingers.
            assert not app.state.approvals.pending
            assert session_id not in app.state.runs
            assert session_id in app.state.finished_runs


async def test_session_context_reads_the_committed_reading(tmp_path):
    """The composer gauge asks for this after a reload instead of waiting for a run."""
    store = make_store()
    gateway = ModelGateway()
    gateway.register("deepseek", Answer())
    app = create_app(Settings(_env_file=None, admin_password=TEST_PASSWORD, agentforge_workspace=tmp_path, sandbox_warm_size=0),
                     store, gateway)
    async with app.router.lifespan_context(app):
        await store.put("sessions", {"id": "kept", "sessionId": "kept",
                                     "context": {"tokens": 1234, "window": 64000}})
        async with AuthedClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as client:
            assert (await client.get("/api/sessions/kept/context")).json()["data"] == \
                {"tokens": 1234, "window": 64000}
            # A session that never ran has no reading; the caller hides the gauge.
            await store.put("sessions", {"id": "fresh", "sessionId": "fresh"})
            assert (await client.get("/api/sessions/fresh/context")).json()["data"] is None
            assert (await client.get("/api/sessions/absent/context")).status_code == 404


async def test_stopping_unknown_session_is_404(tmp_path):
    gateway = ModelGateway()
    gateway.register("deepseek", Answer())
    app = create_app(Settings(_env_file=None, admin_password=TEST_PASSWORD, agentforge_workspace=tmp_path, sandbox_warm_size=0),
                     make_store(), gateway)
    async with app.router.lifespan_context(app):
        async with AuthedClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as client:
            assert (await client.post("/api/sessions/nope/stop")).status_code == 404


async def test_session_delete_removes_derived_data(tmp_path):
    gateway = ModelGateway()
    gateway.register("deepseek", Answer())
    store = make_store()
    app = create_app(Settings(_env_file=None, admin_password=TEST_PASSWORD, agentforge_workspace=tmp_path, sandbox_warm_size=0),
                     store, gateway)
    async with app.router.lifespan_context(app):
        async with AuthedClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as client:
            created = await client.post("/api/agents", json={"name": "Chat", "tools": []})
            assert created.status_code == 201
            agent_id = created.json()["data"]["id"]
            started = await client.post("/api/sessions", json={"agent_id": agent_id, "task": "Say hi"})
            session_id = started.json()["session_id"]
            # Let the run finish so it leaves a trace, turns and a session behind.
            assert await wait_until(lambda: session_id not in app.state.runs)
            assert await store.get("sessions", session_id, owner=client.user_id)
            assert await store.list("traces", {"sessionId": session_id}, owner=client.user_id)

            assert (await client.get("/api/sessions")).status_code == 200
            assert (await client.delete(f"/api/sessions/{session_id}")).status_code == 200
            assert await store.get("sessions", session_id, owner=client.user_id) is None
            assert not await store.list("traces", {"sessionId": session_id}, owner=client.user_id)
            assert (await client.delete(f"/api/sessions/{session_id}")).status_code == 404


async def test_finished_runs_stay_bounded(tmp_path):
    """Completed runs must be evicted, or a long-lived process retains every log."""
    gateway = ModelGateway()
    gateway.register("deepseek", Answer())
    store = make_store()
    app = create_app(Settings(_env_file=None, admin_password=TEST_PASSWORD, agentforge_workspace=tmp_path, sandbox_warm_size=0),
                     store, gateway)
    async with app.router.lifespan_context(app):
        async with AuthedClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as client:
            created = await client.post("/api/agents", json={"name": "Chat", "tools": []})
            agent_id = created.json()["data"]["id"]
            oldest = None
            for index in range(24):
                started = await client.post("/api/sessions", json={"agent_id": agent_id, "task": f"Say hi {index}"})
                session_id = started.json()["session_id"]
                oldest = oldest or session_id
                assert await wait_until(lambda: session_id not in app.state.runs)
                assert not app.state.runs, "active runs must not accumulate"
            assert len(app.state.finished_runs) <= 16
            assert oldest not in app.state.finished_runs


async def test_approvals_endpoint_survives_database_outage(tmp_path):
    """Pending approvals are in-memory, so an already-authenticated caller keeps
    seeing them after the database goes away mid-run; identity cannot be
    re-checked from Mongo, but it was checked when the session was established."""
    gateway = ModelGateway()
    gateway.register("deepseek", Answer())
    store = make_store()
    app = create_app(Settings(_env_file=None, admin_password=TEST_PASSWORD, agentforge_workspace=tmp_path, sandbox_warm_size=0),
                     store, gateway)
    async with app.router.lifespan_context(app):
        async with AuthedClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as client:
            assert (await client.get("/api/approvals")).status_code == 200
            app.state.ready = False
            assert (await client.get("/api/approvals")).status_code == 200


async def test_deleting_a_session_discards_its_sandbox(tmp_path, monkeypatch):
    """A deleted conversation must not leave its container and files behind.

    The pool otherwise still knows the workspace, which keeps every sweep from
    reclaiming a directory holding this session's files.
    """
    from agentforge.sandbox.pool import SandboxPool

    discarded, owners = [], []

    async def fake_discard(self, session_id, owner=None):
        discarded.append(session_id)
        owners.append(owner)
        return True

    monkeypatch.setattr(SandboxPool, "discard", fake_discard)
    gateway = ModelGateway()
    gateway.register("deepseek", Answer())
    store = make_store()
    app = create_app(Settings(_env_file=None, admin_password=TEST_PASSWORD, agentforge_workspace=tmp_path, sandbox_warm_size=0),
                     store, gateway)
    async with app.router.lifespan_context(app):
        async with AuthedClient(transport=httpx.ASGITransport(app=app),
                                     base_url="http://test") as client:
            await store.put("sessions", {"id": "throwaway", "sessionId": "throwaway"})
            assert (await client.delete("/api/sessions/throwaway")).status_code == 200
    assert discarded == ["throwaway"]
    # The account travels with the cleanup, so the pool can refuse a lease that
    # is not the caller's even if a future caller forgets to check.
    assert owners and owners[0]


async def test_a_rejoining_page_replays_the_run_it_missed(tmp_path):
    """The reload path: same events, legacy envelope, resumable cursor.

    A closed tab no longer cancels the run (the route puts no cancel in its
    `finally` any more), so the only way back into a turn is this endpoint. The
    chat page asks for it with `legacy=1` because it renders live and replayed
    frames through one handler, and it passes the `id:` of the last frame it saw
    as `after`, which only works if the numbering never restarts or skips.
    """
    gateway = ModelGateway()
    gateway.register("deepseek", Answer())
    store = make_store()
    app = create_app(Settings(_env_file=None, admin_password=TEST_PASSWORD, agentforge_workspace=tmp_path, sandbox_warm_size=0),
                     store, gateway)
    async with app.router.lifespan_context(app):
        async with AuthedClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as client:
            created = await client.post("/api/agents", json={"name": "Chat", "tools": []})
            agent_id = created.json()["data"]["id"]
            started = await client.post("/api/sessions", json={"agent_id": agent_id, "task": "Say hi"})
            session_id = started.json()["session_id"]
            assert await wait_until(lambda: session_id not in app.state.runs)

            replayed = (await client.get(f"/api/sessions/{session_id}/events?after=0&legacy=1")).text
            frames = [line for line in replayed.splitlines() if line.startswith("id: ")]
            assert frames[0] == "id: 1"
            assert '"type": "delta"' in replayed
            assert '"type": "done"' in replayed
            # The answer survives in the envelope the chat page understands.
            assert "hello" in replayed

            # A page that saw the first two frames asks for the rest, not all of it.
            resumed = (await client.get(f"/api/sessions/{session_id}/events?after=2&legacy=1")).text
            assert resumed.splitlines()[0] == "id: 3"
            assert '"type": "done"' in resumed

            # Without the flag the endpoint keeps ADR-0002's native names.
            native = (await client.get(f"/api/sessions/{session_id}/events?after=0")).text
            assert '"type": "content"' in native
            assert '"type": "delta"' not in native


async def test_a_completed_turn_outlives_the_process_that_ran_it(tmp_path):
    """A restart drops the event log, not the answer.

    The bus is in memory on purpose, so every deployment used to turn a reload
    into an unanswered question even when the run had already finished. The
    completed transcript is committed to the session row, and that is enough to
    rebuild the turn -- provided the caller names the turn, otherwise the page
    would get the previous answer and print it under the new question.
    """
    gateway = ModelGateway()
    gateway.register("deepseek", Answer())
    store = make_store()
    app = create_app(Settings(_env_file=None, admin_password=TEST_PASSWORD, agentforge_workspace=tmp_path, sandbox_warm_size=0),
                     store, gateway)
    async with app.router.lifespan_context(app):
        async with AuthedClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as client:
            created = await client.post("/api/agents", json={"name": "Chat", "tools": []})
            started = await client.post("/api/sessions", json={
                "agent_id": created.json()["data"]["id"], "task": "Say hi"})
            session_id = started.json()["session_id"]
            assert await wait_until(lambda: session_id not in app.state.runs)
            row = await store.db.sessions.find_one({"id": session_id})
            turn_id = row["turnId"]
            assert row["status"] == "completed"

            # What a restart leaves behind: the session row, no event log.
            app.state.finished_runs.clear()
            replayed = await client.get(
                f"/api/sessions/{session_id}/events?after=0&legacy=1&turn={turn_id}")
            assert replayed.status_code == 200
            assert '"type": "delta"' in replayed.text
            assert "hello" in replayed.text
            assert f'"turnId": "{turn_id}"' in replayed.text
            # The cursor still means a cursor: the answer frame is id 2.
            tail = await client.get(
                f"/api/sessions/{session_id}/events?after=1&legacy=1&turn={turn_id}")
            assert tail.text.splitlines()[0] == "id: 2"

            # Naming another turn must not be answered with this one's text.
            wrong = await client.get(
                f"/api/sessions/{session_id}/events?after=0&legacy=1&turn=not-this-turn")
            assert wrong.status_code == 404
            # And without a name there is no safe answer to give.
            unnamed = await client.get(f"/api/sessions/{session_id}/events?after=0&legacy=1")
            assert unnamed.status_code == 404


class SlowAnswer:
    """Answers in two parts, so a reader can leave between them."""

    async def chat_stream(self, req):
        yield ContentDelta(text="first")
        await asyncio.sleep(0.05)
        yield ContentDelta(text=" second")
        yield Done()


async def test_a_plain_completion_outlives_the_tab_that_started_it(tmp_path):
    """The completion door has no turn and no agent, but it still cannot die with the tab.

    Before the bus, closing the response ended the provider stream, so a reload
    stored "network error" over an answer that was never finished. The door now
    produces in its own task and the same `/events` endpoint replays it.
    """
    gateway = ModelGateway()
    gateway.register("deepseek", SlowAnswer())
    app = create_app(Settings(_env_file=None, admin_password=TEST_PASSWORD,
                              agentforge_workspace=tmp_path, sandbox_warm_size=0),
                     make_store(), gateway)
    async with app.router.lifespan_context(app):
        async with AuthedClient(transport=httpx.ASGITransport(app=app),
                                base_url="http://test") as client:
            async with client.stream("POST", "/api/chat/completions", json={
                    "messages": [{"role": "user", "content": "hi"}],
                    "sessionId": "plain-reload"}) as response:
                assert response.status_code == 200
                async for line in response.aiter_lines():
                    if "first" in line:
                        break  # the document goes away here
            assert await wait_until(lambda: "plain-reload" not in app.state.runs)

            replayed = (await client.get("/api/sessions/plain-reload/events?after=0&legacy=1")).text
            assert '"type": "delta"' in replayed
            # Both halves arrive: the provider loop kept reading after the tab left.
            assert "first" in replayed and " second" in replayed
            assert '"type": "done"' in replayed


async def test_a_plain_completion_is_replayed_after_a_restart(tmp_path):
    """A finished plain answer survives a restart, looked up by the turn the page names.

    Plain chat has no agent session row, so the answer used to live only in the
    process that produced it. It is now committed to `plain_turns` under its
    turn id; the page that reloads after a restart asks for that turn and gets
    the same legacy frames, while an unnamed or mismatched turn still answers 404.
    """
    gateway = ModelGateway()
    gateway.register("deepseek", Answer())
    store = make_store()
    app = create_app(Settings(_env_file=None, admin_password=TEST_PASSWORD,
                              agentforge_workspace=tmp_path, sandbox_warm_size=0),
                     store, gateway)
    async with app.router.lifespan_context(app):
        async with AuthedClient(transport=httpx.ASGITransport(app=app),
                                base_url="http://test") as client:
            response = await client.post("/api/chat/completions", json={
                "messages": [{"role": "user", "content": "hi"}],
                "sessionId": "plain-restart", "turnId": "plain-turn-1"})
            assert response.status_code == 200
            assert "hello" in response.text
            assert await wait_until(lambda: "plain-restart" not in app.state.runs)

            saved = await store.get("plain_turns", "plain-turn-1", owner=client.user_id)
            assert saved and saved["status"] == "completed" and saved["sessionId"] == "plain-restart"

            # What a restart leaves behind: the committed row, no in-memory bus.
            app.state.finished_runs.clear()
            replayed = await client.get(
                "/api/sessions/plain-restart/events?after=0&legacy=1&turn=plain-turn-1")
            assert replayed.status_code == 200
            assert '"type": "start"' in replayed.text
            assert '"type": "delta"' in replayed.text
            assert "hello" in replayed.text
            assert '"type": "done"' in replayed.text
            assert '"turnId": "plain-turn-1"' in replayed.text
            # The cursor still means a cursor: the answer frame is id 2.
            tail = await client.get(
                "/api/sessions/plain-restart/events?after=1&legacy=1&turn=plain-turn-1")
            assert tail.text.splitlines()[0] == "id: 2"
            # Naming another turn, or none, must not be answered with this one.
            assert (await client.get(
                "/api/sessions/plain-restart/events?after=0&legacy=1&turn=other")).status_code == 404
            assert (await client.get(
                "/api/sessions/plain-restart/events?after=0&legacy=1")).status_code == 404


async def test_using_a_session_pushes_its_expiry_back(tmp_path):
    """A reader who comes back must not be a stranger (ADR-0039).

    The conversation lives in the browser, so it is still on screen after the
    session dies; the next turn then answers `Session not found.` The row now
    slides while the account is used, and the cookie has to move with it -- a row
    that outlives its cookie signs nobody in, and a cookie that outlives its row
    looks like an outage.
    """
    from datetime import datetime, timedelta, timezone

    store = make_store()
    gateway = ModelGateway()
    gateway.register("deepseek", Answer())
    app = create_app(Settings(_env_file=None, admin_password=TEST_PASSWORD,
                              agentforge_workspace=tmp_path, sandbox_warm_size=0,
                              session_hours=24), store, gateway)
    async with app.router.lifespan_context(app):
        async with AuthedClient(transport=httpx.ASGITransport(app=app),
                                base_url="http://test") as client:
            assert (await client.get("/api/agents")).status_code == 200
            # Age the row into the second half of its life, where renewal starts.
            near = (datetime.now(timezone.utc) + timedelta(hours=1)).isoformat(timespec="seconds")
            await store.db.auth_sessions.update_one(
                {"user_id": client.user_id}, {"$set": {"expires_at": near}})

            response = await client.get("/api/agents")
            assert response.status_code == 200
            row = await store.db.auth_sessions.find_one({"user_id": client.user_id})
            assert row["expires_at"] > near, "using a session has to extend it"
            reissued = [value for value in response.headers.get_list("set-cookie")
                        if value.startswith("agentforge_session=")]
            assert reissued, "the browser's copy has to expire when the row does"
