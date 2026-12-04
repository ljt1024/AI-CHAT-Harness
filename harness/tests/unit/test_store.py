from mongomock_motor import AsyncMongoMockClient

from agentforge.store import MongoDBStore


async def test_persistence_and_checkpoint_isolation():
    store = MongoDBStore("", "test", client=AsyncMongoMockClient())
    await store.setup()
    await store.put("sessions", {"id": "s", "sessionId": "s", "turnId": "t"})
    assert (await store.get("sessions", "s"))["turnId"] == "t"
    state = {"history": [{"role": "user", "content": "hello"}], "lastTurnId": "t"}
    await store.checkpoint("s", state)
    state["history"].clear()
    saved = await store.latest_checkpoint("s")
    assert saved["state"]["history"][0]["content"] == "hello"
    assert await store.latest_checkpoint("other") is None
    await store.put("sessions", {"id": "s", "sessionId": "s", "turnId": "t2"})
    assert len(await store.list("sessions")) == 1


async def test_a_query_without_an_owner_sees_only_the_shared_tier():
    """Fail closed: naming nobody gets the shared rows, not everybody's.

    This is written down because the old behaviour — an empty owner meant "no
    filter at all" — read every account's rows, and nothing about that looked
    wrong from the outside. A caller that forgets both the argument and the
    request context now sees the built-in agent and the catalogue and nothing
    else, which is a visible empty answer instead of a silent leak.
    """
    store = MongoDBStore("", "test", client=AsyncMongoMockClient())
    await store.setup()
    await store.put("sessions", {"id": "mine"}, owner="user_a")
    await store.put("sessions", {"id": "theirs"}, owner="user_b")
    await store.put("sessions", {"id": "shared"})

    assert await store.get("sessions", "theirs") is None
    assert [row["id"] for row in await store.list("sessions")] == ["shared"]
    # Naming the wrong account is the same as naming nobody.
    assert await store.get("sessions", "theirs", owner="user_a") is None
    assert (await store.get("sessions", "theirs", owner="user_b"))["id"] == "theirs"
    assert {row["id"] for row in await store.list("sessions", owner="user_a")} == {"mine", "shared"}
