# Sonder administrator rebuild implementation plan

Approved design: the proposed plan in the conversation dated 2026-11-16. Implement the complete rebuild, preserving existing accounts, persona IDs, friendships, content, and provider credentials. No production deployment, email, push, real provider probes, or destructive data operations are part of local implementation.

## Global constraints

- Stack: existing Next.js/React, FastAPI, SQLite, durable queues. Incremental schema migrations and backwards-compatible APIs.
- Nine top-level entries: 工作台 / 账号管理 / AI角色 / AI世界 / 动态发布 / 音色库 / API与密钥 / 广告管理 / 系统设置. Old hashes resolve; advanced tools are nested.
- Single editing location per setting: collection under world; publication limits under posts; credentials under providers; platform prompt under system; individual DNA under role.
- Retain protected account deletion and ban digests. All new user-owned records must be deletion-fenced and removed on deletion/recovery replay.
- Test in isolated temporary data with fake upstreams; no reads of private user data or secrets.

## Task 1: Admin information architecture, design and operational reliability (root)

Rebuild shell/navigation and nested workspace navigation. Recompose every section around the nine workflows. Promote account statistics and workbench action links, standalone roles and posts, system advanced templates. Keep lazy chunks and query reuse. Provide dirty-state navigation protection. Preserve old hashes.

Move collection controls out of posts/rhythm and publication controls out of world; one edit location. Make global prompt system-only; keep role overrides under role advanced. Simplify overview to actionable health/work counts. Voice library import ID first. Complete role/editor context and existing post review/media workflow rather than exposing unrelated long forms.

Fix durable job cooperative cancellation before later stages; record actor, operation type and true result in audit, separating previews/probes. APK recommendation rollback wording must be accurate. Verify meaningful workflow/router tests, full frontend typecheck/build and backend regressions. Current branch is a clean feature checkout; work in place because workspace permissions restrict git metadata and this avoids copying dependency/runtime state. Do not stage, commit, push or deploy.

## Task 2: Account redacted memory and automatic moderation

Build per-friend provenance-based sanitized projection from newly extracted memory, not global account facts. Whitelist broad learning/interest/follow-up categories, strip sensitive details/original phrases/identifiers. Legacy unknown provenance is unavailable. Admin endpoint and user-detail pane show projections without raw memory/chat. Audit projection access. Delete/fence new tables.

Automatic context-aware moderation covers public posts, comments, private messages and final voice transcripts, and technical abuse. Durable canonical input event, policy/model version, contextual verdict plus independent confirmation. Only clear consistent violations count; uncertainty/timeouts retry without strike. Translation, education, science/news mentions and ordinary code requests do not count as illegality. Do not infer endpoint abuse from topic alone. One canonical incident -> one strike, regardless of detector/report/retry. Extract existing transactional penalty engine, actor auto:policy-version, never label it human review. First notice, second mail outbox, third ban+revoke sessions. Lifetime accumulated unreversed strikes; second mail enqueued, no delivery prerequisite. Appeals/reversals and retained HMAC ban digest remain. Surface actions and pending uncertainty in admin. Extend deletion/replay.

Own backend/app/v3/moderation.py, memory projection/new moderation modules, v2/memory.py, user/admin safety APIs and UserDetailSection/SafetySection. Coordinate hook sites v2/chat_service.py (Task3 owns) and v3/service.py with root/Task4 as needed. Add meaningful privacy, provenance, idempotence, semantic allowance, deletion and enforcement tests before implementation.

## Task 3: Schedule, sleeping/wake and client navigation

Role workshop keeps four saved steps. Editable flexible daily timeline (stable entry IDs+revision); generation eligibility local 02:30, timezone/DST correct, sleep starts 23-01, ends07-08 with7-9h actual duration, deterministic safe fallback. Preserve completed/current activities on regeneration. Client refresh at schedule boundary and foreground.

Sleeping AI saves messages and returns waiting_sleep+next wake. Explicit wake per user/friend/current sleep interval, 30min idle, at most2h and current sleep end; only new user interaction renews. Calls require explicit wake-and-call. Current admitted replies and established calls finish across bedtime; reconnect grace preserved. Wake doesn't alter public schedule/proactive publishing/other users. Durable backlog merge per friend with exact-once reply batches, immediate foreground priority on explicit wake, natural-wake draining on independent worker; text/voice/image idempotence. Guard all actual routes, including direct voice/image and legacy/new call paths. Capability gate for older clients, initially keep behavior backwards-compatible until explicitly enabled by new client's advertised protocol.

Client messages only actual conversations; contacts all friends; notifications unified and unread count includes systems/interactions. Fix report status link. Account deletion remains existing validated flow. Own daily_schedules.py, workshop.py/API, v2/chat_service.py/router.py, v3/calls.py, frontend StudioSection and client App/chat/call/profile/navigation. Coordinate moderation hooks with Task2. New wake/backlog tables must deletion fence+cleanup; prefer registered ownership helper to avoid collisions. Tests before behavior changes.

## Task 4: Providers, world/media and product advertising

Compact provider forms with six service views: Fish, Deepgram, LLM, SenseVoice/SiliconFlow, WebSearch, JPush. URL/key/models/test, manual fallback; retain internal concurrency/shared-account guards. Fix stats returning+merging sanitized last error and quota-group true load, live red+text status/recovery. WebSearch has its own encrypted credential pool adapter, JPush app-bound single config. Voice ID imports metadata with editable manual override protected.

World facts six elements (time/place/people/cause/process/result)+sources/tags/revision; edits re-tag+recompute awareness and invalidate stale drafts. Search rounds/total/domain weights show actual counts/shortfall. WebSearch image adapter plus existing source/license-aware media downloader, manual fallback; world missing image waiting_media, life optional image. Batch selected/random N results explain success/skip/error, pre-generate then local timed release. No persona memory of merely planned or externally reported events.

Ads product-first list/editor using existing campaign/creative IDs, semantic description->persona tags/reasons with operator choice and deterministic failure fallback. Fix chat visible impression to match feed, dedupe clicks/impressions and day/week/month/year boundaries. Metrics are outbound-click CTR. Own provider store/pool/api, websearch, world_events/world_collection/publisher/life_posts where needed, ads backend and Config/ProviderResources/SearchConfig/Voices/Ads frontend (not shell/nav), ChatPane ad event small coordinated change with Task3. Meaningful regressions then typecheck/targeted backend/frontend tests.

## Verification and integration

Each owner runs targeted red/green tests and writes report under .superpowers/sdd/admin-rebuild/. Root reviews actual diffs, resolves shared boundaries, runs full backend and frontend tests, typecheck, production export, isolated browser walk-through with synthetic data. Request a fresh independent review after task completion and resolve findings. Report only verified outcome and actual external-environment limitations.
