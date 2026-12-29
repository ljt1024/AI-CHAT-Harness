"""The plain completion door.

No tools, no sandbox: the browser's first chat page streams a model answer and
nothing else. It is kept because the frontend still uses it for chat-only
conversations, and because the OpenAI-shaped envelope is handy for smoke tests.

The answer is produced by a task of its own and published on the same in-memory
bus the agent runs use. A document teardown kills the HTTP response, not the
task, so a reloaded page can ask `GET /sessions/{id}/events` for what it missed
instead of finding a dead stream and storing "network error" over an answer that
was still being written. The live response below is that bus translated back
into the OpenAI chunk shape this door has always spoken.
"""
import asyncio
import json
import logging

import httpx
from fastapi import APIRouter, HTTPException
from fastapi.responses import StreamingResponse

from agentforge.api.deps import AppDeps
from agentforge.api.schemas import CompletionRequest
from agentforge.gateway.base import ModelOutputError
from agentforge.gateway.deepseek import DeepSeekAdapter
from agentforge.models import ModelRef, new_id
from agentforge.prompts import with_response_language

logger = logging.getLogger(__name__)


def _result(session_id, text, usage, stop_reason):
    """The shape `legacy_result` expects, so a rejoin renders like a live turn."""
    return {"trace_id": session_id, "session_id": session_id, "output": text,
            "cost": {"usd": 0.0,
                     "tokens_in": getattr(usage, "tokens_in", 0),
                     "tokens_out": getattr(usage, "tokens_out", 0)},
            "stop_reason": stop_reason, "artifacts": []}


def build_router(d: AppDeps) -> APIRouter:
    router = APIRouter()
    gateway = d.gateway
    bill_guest_turn = d.bill_guest_turn

    @router.post("/api/chat/completions")
    async def chat(request: CompletionRequest):
        adapter = gateway.adapters.get("deepseek")
        if isinstance(adapter, DeepSeekAdapter) and not adapter.api_key:
            raise HTTPException(503, "Configure the DeepSeek API key in the Harness environment and restart.")
        if not request.stream:
            raise HTTPException(422, "Use stream=true.")
        await bill_guest_turn()
        user_request = next((m.content for m in reversed(request.messages) if m.role == "user"), "")
        messages = with_response_language([m.model_dump() for m in request.messages], user_request)
        # A caller that never reloads (a smoke test) still needs a bus to stream
        # through, and it may not have a conversation id to offer.
        session_id = request.sessionId or new_id()
        turn_id = request.turnId

        async def produce(bus):
            text, usage = "", None
            try:
                async for chunk in gateway.chat(messages, [], ModelRef(model_id=request.model)):
                    if chunk.type == "content":
                        text += chunk.text
                        await bus.emit({"type": "content", "text": chunk.text})
                    elif chunk.type == "usage":
                        usage = chunk
            except asyncio.CancelledError:
                # Stopping is not a failure: the reader may rejoin and should see
                # the part that was written, not an error over it.
                await bus.emit({"type": "done",
                                "result": _result(session_id, text, usage, "cancelled")})
                raise
            except ModelOutputError as exc:
                chinese = any("\u3400" <= c <= "\u9fff" for c in user_request)
                message = ("模型输出达到长度限制，回答尚未完成。请缩小任务范围或要求分段输出。" if chinese
                           else "Model output reached its length limit. Request a smaller response or split the task.")
                await bus.emit({"type": "error", "message": message, "code": exc.code})
                return
            except httpx.HTTPStatusError as exc:
                status = exc.response.status_code
                message = {
                    401: "Model provider rejected the API key. Check DEEPSEEK_API_KEY and restart.",
                    402: "Model provider balance is insufficient. Check your provider account.",
                    429: "Model provider rate limit reached. Please retry later.",
                }.get(status, f"Model provider request failed (HTTP {status}). Please retry later.")
                await bus.emit({"type": "error", "message": message})
                return
            except httpx.TransportError:
                await bus.emit({"type": "error", "message": "Model connection interrupted. Please retry."})
                return
            # Commit before `done` goes out: a page that reloads after a restart
            # asks for this turn by name and must find the answer already here.
            if request.sessionId:
                try:
                    await d.store.put("plain_turns", {
                        "id": turn_id, "sessionId": session_id, "turnId": turn_id,
                        "status": "completed", "answer": text,
                        "cost": {"tokens_in": getattr(usage, "tokens_in", 0),
                                 "tokens_out": getattr(usage, "tokens_out", 0)}})
                except Exception:
                    # Losing the replay record must not also lose the answer the
                    # reader is waiting for; the live stream still delivers it.
                    logger.warning("plain turn was not persisted session=%s turn=%s",
                                   session_id, turn_id, exc_info=True)
            await bus.emit({"type": "done", "result": _result(session_id, text, usage, "completed")})

        bus, _ = d.begin_stream(session_id, produce)

        async def frames():
            async for event in bus.stream():
                kind = event["type"]
                if kind == "content":
                    payload = {"choices": [{"delta": {"content": event["text"]}}]}
                elif kind == "done":
                    cost = event["result"].get("cost") or {}
                    tokens_in, tokens_out = cost.get("tokens_in", 0), cost.get("tokens_out", 0)
                    usage = {"choices": [], "usage": {"prompt_tokens": tokens_in,
                             "completion_tokens": tokens_out, "total_tokens": tokens_in + tokens_out}}
                    yield f"data: {json.dumps(usage)}\n\n"
                    yield "data: [DONE]\n\n"
                    return
                elif kind == "error":
                    error = {"message": event["message"]}
                    if event.get("code"):
                        error["code"] = event["code"]
                    yield f"data: {json.dumps({'error': error})}\n\n"
                    return
                else:
                    continue
                yield f"data: {json.dumps(payload)}\n\n"

        return StreamingResponse(frames(), media_type="text/event-stream", headers={
            "Cache-Control": "no-cache, no-transform", "X-Accel-Buffering": "no"})

    return router
