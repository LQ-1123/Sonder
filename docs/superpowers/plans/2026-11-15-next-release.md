# Sonder next release implementation plan

Goal: deliver the accepted full-release specification from the conversation, preserving existing user work and data.

Architecture: retain FastAPI, SQLite/WAL, Next.js static export and the Capacitor Android client. Extend existing services; use durable jobs for deletion, schedules, content collection and publication. All release features must be verified before enabling them together.

## Global constraints

- No production deployment, real mail/push, paid provider calls, destructive migration or commits of pre-existing changes during implementation.
- Existing feature checkout contains uncommitted integration work required by this release. Work in place, preserve it, and do not copy secrets or production data.
- Public role schedules and posts never consume user-private memories. Admin sees only public content, submitted reports, technical evidence and category/count risk summaries.
- User-initiated chat and calls continue while roles sleep. Only proactive role activity follows sleep.
- Only workshop creates new roles. Existing roles/relationships/IDs remain; migrate guests to permanent and stop legacy creation.
- Asia/Shanghai operational day and reporting; roles use IANA zones and local calendar dates. UTC persisted execution timestamps.
- Collection: 4 rounds/day, 20 new events/day. Role posts: 2/local day, 4h minimum across all sources. Background: 300 LLM requests/day, 30 searches/day, retries included, within existing provider limits.
- Existing 2C2G capacity target retained. No additional paid infrastructure. Offline verification does not establish real production capacity.

## Task 1: Client navigation and friendship state

Unify V2/V3 friendship accept/decline with terminal-state idempotence and synchronized social events. Remove duplicate request/partner entries from Me and requests from Contacts; requests live in Discover notifications. Settings first level exposes all sections, device management and three account actions. Use actual native build version / web build metadata, never hardcoded historical versions. Logout-all must report server failure truthfully. Admin may assign friends but cannot delete; user removal/block remains. Tests cover cross-entry accept/decline and stale requests; typecheck UI.

## Task 2: Advertising event statistics and engagement

Fix ad statistics to aggregate immutable deduplicated events, preserving impressions/clicks after close/report. Day/week/month/year buckets in Shanghai, week Monday, CTR cohort by impression time and clicked exposure IDs; exclude tests. Add admin product/report UI using existing brand/campaign workflows. Device telemetry includes installed version and notification permission, no secrets. Effective day: complete chat turn, 30s visible foreground feed reading, comment, or 30s connected call with voice. Account-level overlap dedup and 7/30 day rollups; profile distributions distinguish unknown/verified/self reported. Admin user content restricted to public posts/report materials.

## Task 3: Account deletion and write barrier

Purpose-bound expiring single-use email challenge, final confirmation, immediate account disable/session revocation/device unlink/job cancellation. Durable idempotent online personal data and owned media cleanup within 24h; retry/alert. Delete messages, private memories, social/content/device/ad associations; retain public shared roles. Minimal keyed email ban digest and operational deletion receipt, no chat/profile. 30-day backup expiry policy and restore deletion replay command. Same-email clean registration still needs invite unless actively banned. Client deletion flow and progress. Tests authentication, single use, wrong purpose, races and no resurrection.

## Task 4: Reports and reviewed moderation

Admin report queue/reply and client system-result notification. Risk cases restricted evidence types: public content, voluntarily submitted report, technical rate/attack facts; private inference category/count only is non-punitive. Manual confirmed independent cases increment once: first system notice, second email, third account/email ban. Durable notification retries, appeal/reversal/unban. Admin audit excludes private text/secrets. No keyword-only punishments; normal news/science/language practice allowed.

## Task 5: Provider configuration and voice metadata

Simplify primary provider form, keep advanced quotas and underlying protection. Discover models from URL/key, fallback manual model; probe selected capability. FishID fetch remote metadata, unknowns explicit, inferred sex flagged, manual overrides preserved, voice validation before new-role activation. Search pool, fallback STT, JPush consistent masked keys/health/load/errors. Test with mock transports only.

## Task 6: Workshop and daily role schedules

Four-step persistent single-role drafts: identity (including occupation/timezone/birthday), bio/personality/tags, DNA/voice, daily plan preview/activation. Keep established styles. Stop all automatic/seed/bulk creation paths and queued retries, preserve existing IDs and migrate retained guests to permanent. Persistent daily schedules per role/local date, due at 02:30, DST nonexistent forward / ambiguous first once, cold-start catchup current day only, don't overwrite started sleep. Joint 23:00-01:00 sleep /07:00-08:00 wake /7-9h constraints, deterministic template fallback. Public current/planned/completed schedule display; private isolation. Use existing background foreground-priority worker.

## Task 7: World collection, budgets and unified publisher

Operational cadence/field weights configurable. Source-grounded search discovery, dedup, structured facts nullable when unknown, progress after event end, versioned edits/retag/rematch and awareness not firsthand memory. Normal approved output auto; conflict/high risk/source missing review; authorized images mandatory world posts else waiting_media; life image optional. Morning life drafts plus new world developments. One durable publisher for manual/life/world, atomic slot reservation, local-day cap and 4h actual gap, source revalidation, no premature memory. Idempotent retries/current-day catchup without bursts. Background actual attempt budget including repairs/retries/search fallback, survive restarts; limits pause not mark complete. Admin controls status/queue/edit/review/retry/cancel/config/matching.

## Task 8: Release integrity, prompt versions, task observability and final validation

APK package/versionCode/name/signing certificate/hash validated against approved baseline; monotonic new release, atomic pointer only after durable artifact. Rollback means stop recommendation; restore with higher code; clearable mandatory update with download failure escape. Prompt history/diff/preview/test/restore, code-enforced permissions and limits. Jobs expose waiting/review/media/limit states, retry/cancel; sanitized audit. Compatibility migrations and feature flags, restore runbook. Run targeted and relevant full backend/frontend checks, build and available Android tools; no unsupported real-device/capacity claims. Record actual limitations before final report.

## Verification

For each task first reproduce meaningful missing behavior, implement, run focused checks, self-review, and independent review. Maintain reports and progress in `.superpowers/sdd/2026-11-15-next-release/`. No tests merely asserting source strings or cosmetic choices. Fix implementation failures; distinguish baseline environment failures. Preserve uncommitted user changes and never stage unrelated data.
