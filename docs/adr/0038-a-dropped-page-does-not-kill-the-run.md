# A dropped page does not kill the run

## Status

Accepted — 2026-12-02

## Context

A turn is an SSE response: the browser POSTs to `/agents/run`, the runtime emits
events, the route translates them into the legacy envelope and yields them. The
run itself was already a task of its own (`asyncio.create_task`), but the route's
`finally` cancelled it whenever the response ended early:

```python
finally:
    if not running.done() and not terminal:
        running.cancel()
```

So reloading the page — or closing the tab, or losing the network for a second —
did two things at once: it stopped the answer, and it threw away the text already
produced. In agent mode that is expensive (a sandbox run can take minutes and the
tokens are paid for), and from the reader's side it looks like the product
crashed: the question stays, the answer is gone, the "stop" button flickers out.

`GET /api/sessions/{id}/events?after=N` already existed for this purpose — it
replays a live bus and follows it — but nothing called it, and no client knew a
run was still alive. The chat page kept its transcript in local storage and
wrote the assistant message only when the stream ended, so a killed tab left
"user message, no reply" as the only trace.

## Decision

**The run outlives the request.** The route no longer cancels on disconnect; it
detaches. Only `POST /sessions/{id}/stop` (the stop button) and
`DELETE /sessions/{id}` cancel a run, which are the two places a human or an
account has said so. A finished run lands in `finished_runs` as before, so there
is a window after completion in which it can still be replayed.

**Rejoining is a read.** `GET /sessions/{id}/events` takes `after` (the `id:` of
the last frame the page saw) and an optional `legacy=1`, and streams the backlog
and then the live tail through the same envelope as the POST. The chat page asks
with `legacy=1` because one renderer handles both: replayed frames and live ones
must draw the same bubble, or coming back would show a different transcript from
staying. Without the flag the endpoint keeps ADR-0002's native event names.

**The page rejoins a turn it was told about, not one it guessed.** The first
version inferred the missing reply from the transcript: the assistant bubble is
written to local storage only when the turn ends, so a tail that was the
reader's own message meant "a run outlived this page". That inference is wrong
often enough to be useless. A teardown can race the storage write and leave a
failure bubble at the tail; a retry starts a turn without storing the question
at all; and the same transcript can be read by a page that has no idea which
turn was in flight. **Amended 2026-12-02**: the page now writes down the turn it
is waiting on (`chat.pendingTurn.<session>`) before the request goes out, and the
next page reads that record instead of the tail. The tail only decides shape --
if it is a failure bubble, the replay replaces it once the server proves it has
the turn; if it is a good answer for the same turn, the replay is skipped so the
answer is not printed twice. Both doors keep the record: the agent run stores
its `turnId`, and so does the completion door, and both clear it when the turn
ends in view or when `/events` answers 404, so an old conversation does not ask
about a run nobody remembers. The record expires after 20 minutes (a run may
live 900s), which keeps a tab abandoned yesterday from replaying an answer
today.

**A dying page is not a failed turn.** The stream is aborted when the document
goes away (`pagehide`), and the abort used to write "network error" into the
transcript, which the next page then restored — hiding the very run it should
rejoin. Leaving now suppresses that write: no failure text, no assistant message
in local storage, and the user's question stays on its own until the rejoin
answers it. **Amended 2026-12-02**: this holds on both doors. The plain
completion path had the same catch without the leaving check, which is why a
reload in a non-agent conversation stored `TypeError: network error` as the
answer; it now returns early too, and the message it would have written is gone
because the run keeps producing on the server.

**A finished turn is replayed from the transcript, and a lost one says so.**
**Amended 2026-12-04.** The bus lives in the process, so a deployment restarted
between the run ending and the page coming back used to turn a completed answer
into a question with nothing under it — even though `sessions.history` holds
that answer. `/events` now takes the turn by name (`turn=<turnId>`) and, when
this process has no run, rebuilds the same `start` / `content` / `done` stream
from the committed transcript. It replays only when the stored row agrees the
turn is the one asked for and that it completed; a name that does not match, a
row still `running`/`error`, or no name at all gets the same 404 as before,
because replaying whichever reply happens to be stored would put the previous
answer under the new question. The client sends the name from its pending-turn
record and, on a 404, stops asking and writes one bubble that says the turn
could not be rejoined and carries the retry button. "Nothing to replay" and
"the rejoin failed" no longer look identical, which was the last version's
worst property: silence read as a broken product.

**A plain answer outlives the process too.** **Amended 2026-12-29.** The
completion door still has no agent session row, so the transcript fallback
above had nothing to read and a restart after a plain answer left only "could
not be rejoined + retry". The request now names its turn (`turnId` beside
`sessionId`), and a completed plain turn is written to `plain_turns` (owner
scoped, keyed by that turn) before `done` is emitted. `/events` checks the
agent session row first and then that row; the same rules apply — the turn must
match, the row must be `completed` with a non-empty answer, and anything else
is the same 404. Plain chat still has no `sessions` row, no trace and no agent
history: `plain_turns` exists only so a reload can replay the answer it lost.
Its rows disappear with the conversation when `DELETE /sessions/{id}` runs, and
the front end now records the turn id in the pending-turn record for both
doors, so the replay also replaces a stale bubble instead of stacking a second
copy. A process that dies mid-answer commits nothing and keeps the honest
"could not be rejoined" bubble.

## Consequences

- Reloading mid-answer keeps the run, and coming back shows the text produced
  while the reader was away: the backlog is replayed from event 0 and followed
  live. Closing the tab and returning after the run finished works too: while
  the bus is still in `finished_runs` it is replayed from memory (16 entries, no
  TTL), and after that — or after a restart — from the transcript on the session
  row. What is genuinely gone is a run that died with the process before it
  completed; that one is reported, not silently swallowed.
- Replay costs one frame per event, and deltas are per chunk: a 2,000-character
  answer is ~1,200 frames. Measured locally at well under a second; the
  alternative — checkpointing a rendered transcript — would need a second
  projection of the same events.
- ~~The plain-chat door (`/api/chat/completions`) is a passthrough with no bus, no
  session row and no trace, so it still dies with the page.~~ **Amended
  2026-12-02**: the door now produces in a task of its own and publishes on the
  same bus (`begin_stream`), keyed by the `sessionId` the browser already sends.
  It keeps no session row — the completion is still not a run — but a reloaded
  page can ask `/events?after=0&legacy=1` for the delta frames it missed, and
  `after`/`legacy`/404 behave exactly as they do for a run. A completed answer
  is now also committed to `plain_turns` by its turn (amendment 2026-12-29), so
  the same replay works after a restart. The live
  response is that bus translated back into the OpenAI chunk shape, so both
  renderers stay one-per-path instead of one-per-door. The bus entry occupies the
  same `finished_runs` ring, so a busy plain-chat account can push an agent run's
  replay out sooner; 16 entries is the budget either way.
- One process still owns the live bus. After a restart a *completed* turn is
  served from its committed transcript (see the amendments above) — an agent
  turn from `sessions.history`, a plain completion from `plain_turns`; a turn
  that was still running when the process died is gone, answers 404, and the
  page says so with a retry instead of leaving the question hanging.
- The stop button now has to be the only cancellation path, so the UI must not
  treat "abort the fetch" as "stop the run" — `onStopSSE` already posts `/stop`
  first, and that ordering is now load-bearing rather than defensive.
