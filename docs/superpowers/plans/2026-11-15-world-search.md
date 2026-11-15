# World search implementation plan

**Goal:** Make current web evidence available to character chats/calls/posts and match scheduled world events into character awareness.

**Architecture:** A bounded search service owns native/fallback transport, encrypted settings and scoped snapshots. A world-event store owns topics/time windows/awareness; existing quality writers consume external evidence and preserve persona voice.

**Spec:** [world-search-design](../specs/2026-11-15-world-search-design.md)

## Constraints

- Preserve dirty workspace, existing persona edits, historical events, deployed credentials and user data.
- Use httpx, SQLite and the existing CredentialCipher; no new required dependency.
- Do not infer native web capability from model names or an ordinary text response.
- No external facts in the low-stakes personal-detail memory; no cross-user cache.
- Execute inline; no shared-file delegation or automatic deployment.

## Tasks

- [x] Search service: create `backend/app/websearch/{config,transports,service}.py`; test native tool evidence, fallback, key redaction, temporal bounds, cache partition and budgets in `backend/tests/test_websearch.py`.
- [x] Runtime context: create `backend/app/websearch/context.py`; route extracted public topics and event snapshots into chat/call/public-writing contexts. Test planner gate, private-query removal, failure state and cancellation in `backend/tests/test_websearch_context.py`.
- [x] World events: create `backend/app/v3/world_events.py`; CRUD, zone-aware times, semantic aliases, thresholded awareness, versioned factual context and bounded publication cycle. Test in `backend/tests/test_world_events.py`.
- [x] Administration: create `backend/app/admin/api/world_search.py`, mount it in `backend/app/admin/router.py`; implement configuration/test and event/detail endpoints with normal admin auth/CSRF/audit. Test in `backend/tests/test_admin_world_search.py`.
- [x] Console: create `frontend/src/admin/sections/{SearchConfigCard,WorldEventsSection}.tsx`; integrate into API settings and events. Frontend typecheck/build and 201 tests pass.
- [x] Verification: targeted backend suite and existing chat/public-writing/admin regressions pass; production deployment verified. Live search remains explicitly unconfigured until a native capability or Tavily key is supplied.
