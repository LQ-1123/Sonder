# World collection repair

Goal: collect source-backed events manually or at daily Shanghai times, attach available licensed images, and expose truthful outcomes.

Keep existing event dedup, content budgets, foreground priority, role publication policy and data. Do not reset budgets or change configured keys. Continue the existing branch because the deployed admin features depend on its pending changes.

1. Add regression tests for explicit schedule times/next execution, manual runs after completed automatic rounds and while automatic collection is paused, duplicate run identity, bounded retries and budget pause. Implement in world_collection.py.
2. Return sanitized collection results through the existing durable content_generate queue. Reuse active manual jobs; expose recoverable active/latest job state. Give collection its own periodic handler so unrelated content work cannot prevent scheduling.
3. Resolve licensed media for collected events with a bounded timeout and preserve text on image failure. Show event thumbnails and original source links.
4. Add a collection panel on the events page with one-click action, live job outcomes, daily times, last/next run and actionable errors. Share schedule controls with the existing pacing page; retain quotas and weights.
5. Run backend collection/search/jobs/admin regressions, frontend tests/typecheck/build and local synthetic browser checks. Obtain independent review. Deploy only changed backend modules plus freshly built static admin; verify health, source/asset hashes and unchanged account/role data counts.

Completed 2026-11-17: collector used the default800-token JSON reply limit while DeepSeek reasoning consumed its output. Live cached-evidence probes reproduced empty/truncated JSON; disabling reasoning for this extraction and allowing4500tokens yielded2validated events. Production uses a request-scoped config and6000tokens, max5events/run.

Validation:101related backend tests passed;230frontend tests passed; typecheck/static build passed. Isolated browser verified queue submission, automatic event/image/source appearance and saved09:30/15:00/21:15 schedule. Independent review has no outstanding material findings; reviewer independently ran42tests.

Deployment:world-collection-20261117-153158. Public chunk3685.204b9b45021be36d.js matches build; health/auth/schema/periodic handler verified. Account/role/friend/message counts unchanged. Search budget remains30/30, without resetting counters or raising limits; next automatic run2026-11-18at00:00Shanghai. Release evidence is in.tmp/world-collection-release/.
