# Character quality pipeline

Implemented on 2026-11-14. Existing user changes, stored characters, posts and private
conversations are retained. This change does not deploy or restart the application.

## What runs

Text and image chat produce two candidates, review them, and perform at most one
repair. The selected text preserves the person's own voice rather than being polished
into a common assistant style. There is one shared deadline (27 seconds maximum).
Failure is explicit HTTP 503 with Retry-After; it does not create a fake successful
character reply. Explicit offline mock mode and the legacy chat rollback flag remain
available for compatibility testing.

Public posts, captions, legacy moments, public comments and friend requests use the
same candidate/review contract. A concrete event, observation or public post motivates
the content. Declined and invalid decisions are terminal; unavailable generation can
be retried at most three times. The durable state survives service reconstruction.
Already published participants and declined participants are not generated again.

Normal posts have a soft 400-character guideline, a hard 2,000-character maximum;
comments have a 500-character maximum. There is no minimum length or mandatory quota.
Same-topic progress is permitted; exact/near duplicate phrasing is rejected conservatively
and the reviewer additionally checks semantic repetition. Event selection no longer
uses a global achievement/conflict hierarchy for everybody.

Initial stories become independent event records before publication. Manual posts
submitted during administrator character creation are queued drafts, with no automatic
public insertion or truncation. The existing explicit manual review/publish queue
remains the administrator's way to approve those drafts.

## Shared facts and cross-day life

`character_facts` stores provenance, scope, owner, time and expiry. Low-stakes new
self details may develop a character, but important history or stable identity must
already be established. Fact values quote the delivered text. Questions, hypothetical
statements, quotation examples, user assertions and other people's actions do not
become self facts.

Default maximum lifetimes are two hours for state, 24 hours for a detail and 30 days
for a preference. Live conflicting values for the same key are rejected. Message/post
storage and fact commitment use one transaction; a failed fact write cannot leave a
successful visible output claiming an unrecorded detail. Duplicate requests do not
refresh the original lifetime, and a losing concurrent post never commits its draft.

Character scope belongs to the shared fictional person. Relationship scope belongs
to exactly one user relationship and is excluded from public writers and other users.
Context includes bounded complete events so bilingual questions can be matched by
the writer rather than being restricted to top-three lexical matches. This is bounded
model-assisted selection, not an embedding search over unlimited history.

`character_life_threads` tracks open/progressed/resolved/abandoned work across days.
New thread IDs are namespaced by character. Plans do not prematurely complete threads,
closed threads do not reopen, and private continuations downgrade a formerly public
thread instead of exposing its new private summary.

Character concerns, small goals and public boundaries are optional explicit fields in
`personas.ai_config.character_life`, each containing strings or scoped structured items.
Structured values are filtered by owner, scope, visibility and effective time before
entering prompts. Existing characters are not bulk rewritten. New characters can get
different concerns/goals from the creation flow.

## Voice and images

V3 live calls first plan a short spoken angle, then stream the reply. Current turn
count is supplied independently of the bounded history window. Only playback-confirmed
sentences may commit facts. New details are temporarily reserved for up to 90 seconds
so concurrent chat/post/call turns cannot announce incompatible states. Reservations
are not memories and never enter character context; interruption, completion or expiry
releases them. The existing 45-second V3 turn deadline still bounds the whole pipeline.

The compatibility V2 call stream has no playback acknowledgement. It gets planning
and shared context but cannot propose or commit new details. Image chat uses actual
image parts for generation/review and does not invent new character facts from an
uploaded user photo.

Licensed feed images are shared external sources, never evidence the character took
the picture or attended the scene. With an explicitly configured vision model, the
actual image is inspected for visible objects and accessibility text. Unconfigured or
failed vision remains metadata-only and is not presented as visual verification.
Turning the image source off no longer turns off text-only life updates.

## Configuration and operational boundaries

```dotenv
SE_CHARACTER_QUALITY=1
SE_CHARACTER_OFFLINE_DEMO=0
SE_CHARACTER_QUALITY_TIMEOUT_S=27
SE_CHARACTER_WRITER_MODEL=
SE_CHARACTER_PLANNER_MODEL=
SE_CHARACTER_REVIEWER_MODEL=
SE_CHARACTER_VISION_MODEL=
```

Writer defaults to the configured chat model; unspecified planner/reviewer reuse it.
Vision stays disabled until a vision-capable model is explicitly supplied. Models use
the existing LLM client, exact-model provider routes and quota/capacity accounting.
These settings do not grant access to a model without a matching credential/route.

`SE_CHARACTER_OFFLINE_DEMO=1` explicitly allows deterministic offline demo chat;
missing credentials otherwise return 503 in quality mode. Test fixtures opt into
demo mode explicitly. `SE_CHARACTER_QUALITY=0` rolls back the chat quality path for diagnostics; public
generation retains its quality contract. Role settings do not change the saved global
model. There may be transport-level JSON compatibility retries or provider failover
within the existing pool policy; the editorial pipeline itself has at most three
calls and one total deadline.

`character_quality_runs` stores only selected source IDs and operational status/model/
call-count/timing metrics. Public post/social metadata uses the same allowlist.
Unselected drafts, internal intent and private input are not exposed in client payloads.
Full prompts/drafts are kept only in explicit isolated synthetic evaluation reports.

## Evaluation

```powershell
.venv/Scripts/python.exe scripts/eval_character_quality.py
.venv/Scripts/python.exe scripts/eval_character_quality.py --live --quick
.venv/Scripts/python.exe scripts/eval_character_quality.py --live --baseline-ref HEAD
.venv/Scripts/python.exe scripts/score_character_quality.py .tmp/character-quality-eval/blind-pairs.json .tmp/character-quality-eval/blind-key.json
```

The default manifest defines six bilingual characters, 20 chat turns, seven daily
fixtures and three repeats: 360 chat outputs and 126 post opportunities per variant.
The baseline backend is extracted from an immutable Git revision in a separate
interpreter; the candidate manifest includes source hashes. Both use isolated
synthetic databases. Day fixtures validate contextual continuity; event/thread unit
tests separately validate how the life generator advances that state.

Live runs preflight the configured model, checkpoint after each character, preserve
all errors and skipped content, and export randomized blind pairs plus a separate
answer key. Fallbacks and unavailable outputs are never counted as quality wins.
The human gate is at least 60 valid reviewed pairs, at least 65% candidate preference,
and no marked major-fact or privacy regression. No automatic judge supplies missing
human votes.

On this machine the configured `deepseek-flash` service returned HTTP 401. The final
preflight therefore stopped before the matrix; current reports establish the failure,
not naturalness. A prior diagnostic run demonstrated why baseline fallback output must
be labelled separately. Human preference acceptance remains pending until a valid
model configuration is available; no new "high realism" claim is made from mock tests.

Two unrelated tests also fail on the untouched HEAD backend extracted into a temporary
directory: `test_perf_tools::test_burst_offers_every_user_at_once_with_bounded_tasks`
and `test_provider_pool::test_periodic_metric_flush_and_shutdown_write_latest_counters`.
The first assumes exact scheduling drops in a 10-ms burst; the second observes an
initial zero metric snapshot before its asynchronous update. They are documented as
baseline failures and are not suppressed by changes to the character implementation.

Final local verification: **1,729 backend tests passed**, with those two independently
reproduced baseline failures explicitly deselected; one existing Pydantic warning.
The unchanged 30-ms provider WebSocket deadline test also failed once during a busy
run, then passed in isolation and in the final complete run. Frontend typecheck
(`tsc --noEmit --incremental false`), Python syntax parsing and `git diff --check` passed.
Ruff is not installed in the environment and is not claimed as completed.

The recorded command was:

```powershell
.venv/Scripts/python.exe -m pytest backend/tests --deselect backend/tests/test_perf_tools.py::test_burst_offers_every_user_at_once_with_bounded_tasks --deselect backend/tests/test_provider_pool.py::test_periodic_metric_flush_and_shutdown_write_latest_counters -q -p no:cacheprovider
```
