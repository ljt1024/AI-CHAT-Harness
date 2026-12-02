# 0036 — The store fails closed when nobody is named

Date: 2026-12-02
Status: Accepted

## Context

`MongoDBStore.scope()` answered an empty owner with `{}` — no filter at all:

```python
return {"owner_id": {"$in": [owner, ""]}} if owner else {}
```

The comment called this "a system path: startup, migration, a health probe",
which is true of the three places that needed it. What it also did, silently,
was make "I forgot the owner" and "I am the system" indistinguishable. Every
read that lost its account context — a new handler, a background task, a test
assertion outside a request — returned **every account's rows**, and nothing
about the result looked wrong: the list was simply longer.

This is the wrong failure direction for the one property the whole T15 milestone
is about. A mistake should produce an empty answer or an error, not a union.

The mistake was also already made: fourteen test assertions spread over seven
files were reading rows that an authenticated request had written, relying on
the empty filter. They passed, and they would have kept passing after any change
that widened a leak.

## Decision

1. **An empty owner means the shared tier, not everything.** `scope()` now
   returns `{"owner_id": ""}` when no account is in context. That tier is real
   and load-bearing — the built-in agent and the MCP catalogue are stored under
   `owner_id: ""`, and start-up seeding writes exactly that — so a path with no
   account still works, it just sees the shared rows.
2. **A query that genuinely spans accounts says so in the query.** Start-up
   reconciliation (`settle_orphan_approvals`) already reaches for `store.db` and
   writes `{"status": "pending"}` with no owner clause; that is the pattern for
   anything similar, and the unscoped filter is visible at the call site instead
   of implied by an empty string.
3. **Tests name the account they mean.** `AuthedClient` records the id the login
   returned, and an assertion on stored rows passes it as `owner=client.user_id`.
   A test therefore reads the way a request would, and an isolation test cannot
   pass because the store was permissive.
4. **No `system=` escape hatch on the store constructor.** It was drafted and
   removed: with `store.db` available, a flag would only have been a second,
   quieter way to ask for everything.

## Consequences

Fourteen assertions across `test_tier1_api`, `test_capabilities`,
`test_output_recovery`, `test_response_language`, `test_sandbox_autonomy`,
`test_skill_installation` and `test_session_api` now pass an owner. None of them
changed what they assert — only whose eyes they assert it with.

`tests/unit/test_store.py` gained the case that pins the direction down: a
caller naming nobody sees the shared row and neither account's private row, and
a caller naming the wrong account sees the same nothing.

Production is unaffected in the paths that matter. Every `/api` request sets the
identity in middleware before a handler runs, and the start-up seeding that runs
without an account both writes and reads `owner_id: ""`, so it stays
self-consistent. The change removes a permissive default rather than a working
feature; if some future background job needs to read across accounts, it will
fail visibly (empty results) instead of quietly returning everyone's data.

532 backend tests pass, ruff clean.
