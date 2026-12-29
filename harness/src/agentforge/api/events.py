"""The legacy SSE envelope.

The browser's first protocol (AI-CHAT 2.1.1) is still what the chat page speaks,
so the harness translates its own events into that shape at the edge. The
mapping lives in its own module because `test_event_contract` checks it against
WIRE_EVENTS, and a table is easier to check than scattered reassignments.
"""
import asyncio
import json


def legacy_result(result, task):
    return {"id": result["trace_id"], "sessionId": result["session_id"], "input": task,
            "output": result["output"], "steps": [], "memoryMessages": 0,
            "cost": result["cost"], "stop_reason": result["stop_reason"],
            "artifacts": result.get("artifacts", [])}


# Internal name -> name the browser receives. Kept as a table rather than scattered
# reassignments so the mapping is checkable against WIRE_EVENTS (test_event_contract).
LEGACY_EVENT_NAMES = {"turn_started": "start", "content": "delta", "tool_call": "step",
                      "tool_result": "step", "model_recovery": "step"}


def legacy_event(event, task):
    event = event.copy()
    kind = event["type"]
    event["type"] = LEGACY_EVENT_NAMES.get(kind, kind)
    if kind == "tool_call":
        call = event["call"]
        event["step"] = {"id": call["id"], "toolCallId": call["id"], "phase": "action",
                         "status": "running", "agentId": call["name"],
                         "output": f"{call['name']} {json.dumps(call['arguments'])}"}
    elif kind == "tool_result":
        result = event["result"]
        event["step"] = {"id": event["call_id"], "toolCallId": event["call_id"],
                         "phase": "observation", "status": "completed" if result["ok"] else "failed",
                         "output": result["output"] or result["error"] or ""}
    elif kind == "model_recovery":
        event["step"] = {"id": event["step_id"], "phase": "thought",
                         "status": "completed", "output": event["message"]}
    elif kind == "done":
        event["result"] = legacy_result(event["result"], task)
    return event


def committed_events(session, turn):
    """The frames a finished turn would have produced, or None.

    The event log lives in the process that ran the turn. A reload after a
    restart -- or after the log aged out of the bounded table -- used to find
    nothing and leave the question unanswered on screen, even though the answer
    itself was never lost: a completed run commits its transcript to the session
    row. This rebuilds the same `start` / `content` / `done` stream the page
    renders live, tagged with the turn the caller named so an older answer can
    never be mistaken for the missing one.
    """
    if not session or not turn or session.get("status") != "completed":
        return None
    if (session.get("lastTurnId") or session.get("turnId")) != turn:
        return None
    history = session.get("history") or []
    last = history[-1] if history else None
    if not last or last.get("role") != "assistant" or not last.get("content"):
        return None
    answer = last["content"]
    return [
        {"type": "turn_started", "turnId": turn, "memoryMessages": len(history)},
        {"type": "content", "text": answer},
        {"type": "done", "result": {
            "trace_id": turn, "session_id": session.get("id") or session.get("sessionId"),
            "output": answer, "cost": {"usd": 0.0, "tokens_in": 0, "tokens_out": 0},
            "stop_reason": "completed", "artifacts": []}},
    ]


def committed_plain_events(turn_row, session_id, turn):
    """The frames a finished plain-completion turn would have produced, or None.

    Plain chat keeps no agent session row, so its finished answer is written to
    `plain_turns` (keyed by turn) instead of `sessions.history`. That lets a page
    that reloaded after a restart replay the answer through the same legacy
    stream as an agent turn, without inventing an agent session for a chat-only
    conversation.
    """
    if not turn_row or not turn or turn_row.get("status") != "completed":
        return None
    if turn_row.get("sessionId") != session_id or turn_row.get("turnId") != turn:
        return None
    answer = turn_row.get("answer") or ""
    if not answer:
        return None
    cost = turn_row.get("cost") or {}
    return [
        {"type": "turn_started", "turnId": turn, "memoryMessages": 0},
        {"type": "content", "text": answer},
        {"type": "done", "result": {
            "trace_id": turn, "session_id": session_id, "output": answer,
            "cost": {"usd": 0.0, "tokens_in": cost.get("tokens_in", 0),
                     "tokens_out": cost.get("tokens_out", 0)},
            "stop_reason": "completed", "artifacts": []}},
    ]


def replay_frames(events, legacy=False, after=0):
    """Number a rebuilt log like a live one, so `after` keeps meaning a cursor."""
    for index, event in enumerate(events[after:], start=after + 1):
        if legacy:
            event = legacy_event(event, "")
        yield f"id: {index}\ndata: {json.dumps(event, ensure_ascii=False)}\n\n"


async def event_frames(bus, task="", legacy=False, after=0):
    cursor = after
    while True:
        async with bus.condition:
            try:
                await asyncio.wait_for(bus.condition.wait_for(lambda: len(bus.events) > cursor), 15)
            except TimeoutError:
                batch = []
            else:
                batch = bus.events[cursor:]
        if not batch:
            yield ": heartbeat\n\n"
        for event in batch:
            cursor += 1
            if legacy:
                event = legacy_event(event, task)
            yield f"id: {cursor}\ndata: {json.dumps(event, ensure_ascii=False)}\n\n"
            if event["type"] in {"done", "error"}:
                return
