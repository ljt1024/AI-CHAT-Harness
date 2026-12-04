# 0039 — A conversation outlives its session, so it asks for the account

Date: 2026-12-04
Status: Accepted

## Context

The report was one line: **线上会出现 `Session not found.`** — an English sentence, in a
Chinese interface, printed inside an assistant bubble that also carried a retry button.

The production records explained it exactly:

- `auth_sessions` was empty. `session_hours` defaulted to 12, and the reader had signed in two
  days earlier; the cookie was gone and the server saw a guest (`guest_usage` had a row for
  that visitor with `turns: 2`, written at 18:05:58 and 18:06:13).
- The transcript, however, is `localStorage`. Nothing expires there. The page still showed the
  conversations of the account, so the reader typed into one, and `POST /api/agents/run`
  answered `404 {"detail":"Session not found."}` — the same answer an unknown id gets, by
  design, because distinguishing "not yours" from "not there" tells a prober that the id exists.
- The bubble printed that sentence verbatim, because the agent path appends `error.message`.
- And the refusal arrived **after** `bill_guest_turn()`, so the visitor paid a trial turn for a
  request that never reached the model.

Three defects, one shape: the page and the server disagreed about who owns a conversation, and
neither said so until the reader had typed.

## Decision

1. **A session ends from absence, not from the clock.** `SESSION_HOURS` defaults to 30 days, and
   `AuthService.touch_session` pushes a session that is more than halfway through its life back
   to a full window on every authenticated request, re-issuing the same cookie with the new
   expiry. The row and the browser age together: a row that outlives its cookie signs nobody in,
   and a cookie that outlives its row looks like an outage.
2. **Use does not cost what it cannot buy.** The guest turn is charged after the ownership,
   file and agent checks, immediately before the run is registered. A request that answers 404
   charges nothing, on either counter.
3. **A conversation remembers its account.** Sending a turn writes
   `chat.owner.<session> = {id, name}`. On load, if that account is not the one looking at the
   page, the conversation says so in one line above the composer and the send opens the sign-in
   dialog instead of the run: the draft is kept, no turn is spent, and the reader is told what
   to do. Signing back in as that account makes the line disappear on its own — the record is
   the same account, not a stale flag to clear.
4. **The server's sentence is not the reader's sentence.** When a run still answers 404 (no
   record yet, a conversation restored from an import, a database that was replaced), the
   bubble says "这条对话在当前账号下找不到了…" and opens the sign-in dialog if the page is a
   guest. The failure is also marked so the next page does not try to rejoin it: an unanswered
   turn is not a reason to replay the session's *previous* run, which is what a failed tail
   plus an empty turn name used to do.

The refusal itself is unchanged: 404 with the same body, because the id came from the caller and
saying more would confirm existence to someone guessing.

## Consequences

- Coming back the next day no longer silently signs the reader out, which removes the situation
  that produced the report. A month of inactivity still ends the session, and the page that
  finds itself signed out now asks instead of failing.
- The record is per browser. A conversation restored on another device has no owner line and
  falls back to (4): one human sentence, one dialog, one wasted 404.
- `chat.owner.*` keys outlive a conversation deleted on another device until it is deleted here
  too; `storageMessagesDelete` drops the record with the transcript, which is the only place the
  page deletes conversations.
- A signed-in reader is not asked for anything. The line only appears when the account on the
  record and the account on the cookie are different — including "one account versus none".

## Revision — a visitor is not asked for an account (2026-12-04)

Reported as: **访客那边还有两轮对话，但是一对话提示登录** — the sidebar said two trial turns
were left, and the first send opened the sign-in dialog anyway.

Point 4 was wrong for visitors. On a browser that had been signed in before, `localStorage`
still lists that account's conversations; a visitor opened one, `POST /api/agents/run` answered
404 (ownership, not absence), and the page called it an expired session. The visitor had trial
turns, no account to go back to, and was told to sign in — a dialog for a problem they did not
have. The refusal also charged nothing, so the counter never moved: the two turns stayed on
screen, apparently unusable.

Revised:

1. **A visitor's turn moves, it does not stop.** The 404 branch of `requestAgentReply` no longer
   opens the dialog for a guest. It writes `chat.owner.<session> = {id: null}` (so the old
   transcript is known to be somebody else's), removes the question and its empty answer from
   it — `dropLastTurn` — and sends the same turn into a new conversation via `newChat`. The
   sidebar row of a conversation that is now empty is deleted. `forkedTurnRef` keeps one turn
   from moving twice.
2. **The banner stays, the block does not.** A guest still sees *这段对话属于另一个账号，这里
   只能查看…* above the composer, because the transcript really is not theirs. What it no
   longer claims is that signing in is required to keep typing: the next question simply
   continues elsewhere.
3. **A visitor's own conversation is written down as such.** Every turn records its owner,
   `GUEST_OWNER` (`"guest"`) when nobody is signed in, not only the signed-in case. Without it,
   the page could not tell "mine, started anonymously" from "an account's", and would have asked
   the visitor to sign in to their own conversation after a reload. `accountMissing` treats
   `"guest"` as never missing: the trial transcript is adopted by the account at sign-in.
4. **Only a signed-in reader is stopped early.** `needsAccount` now requires an account: a reader
   who can bring the right one back is refused before spending a turn, while a visitor is left to
   the 404 branch, which costs nothing and moves the work.

The server is untouched: the same 404, the same "charge only what can run" ordering. What changed
is whose problem the page decides it is.
