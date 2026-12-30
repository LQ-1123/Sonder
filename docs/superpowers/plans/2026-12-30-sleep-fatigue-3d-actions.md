# Sleep Fatigue, Insomnia Events & 3D Actions Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Implement the server-authoritative two-phase wake state machine (fixed 60s fatigue window → 30m insomnia window after ≥5 turns, per-night low willingness after >2 wakes, sleepy call auto-hangup on 60s silence) wired to procedural 3D VRM animations (waking stretch, drowsy yawning & head nod-off, normal idle on insomnia).

**Architecture:** Extend `sleep_chat_wakes` additively and add `sleep_insomnia_events` in `backend/app/v3/sleep_chat.py`; keep multi-user privacy isolation by writing low-willingness penalties exclusively to `persona_user_emotion` and insomnia life events to `persona_events` only for exclusive `user_penpals`; drive frontend transitions with a precise one-shot `wake_until` timer and offline-calibrated procedural poses (`wake_stretch`, `yawn_cover`) plus `drowsy` nod-off/yawn choreography in `VrmCanvas.tsx` and `seatedChoreography.ts`.

**Tech Stack:** Python 3.12 / FastAPI / SQLite / pytest (`.venv/bin/pytest`), TypeScript / React 19 / Next.js 15 / Three.js / `@pixiv/three-vrm` / Vitest (`PATH="/opt/homebrew/bin:$PATH" npm --prefix frontend ...`).

**Spec:** `docs/superpowers/specs/2026-12-30-sleep-fatigue-3d-actions-design.md`

## Global Constraints

- SQLite migrations must be strictly additive and idempotent (`PRAGMA table_info` before `ALTER TABLE ADD COLUMN`, `CREATE TABLE IF NOT EXISTS`, updated `sleep_chat_friend_cleanup` and `*_live_friend` triggers).
- Preserve `SE_SLEEP_CHAT_ENABLED=0` behavior unchanged.
- Never write to public `personas.emotion_state`; low-willingness emotion drops write exclusively to `persona_user_emotion`.
- Only write an insomnia `persona_events` row when `user_penpals` confirms exclusive `(user_id, persona_id)` ownership.
- Configurable env defaults: `SE_WAKE_FATIGUE_SECONDS=60`, `SE_WAKE_INSOMNIA_TURNS=5`, `SE_WAKE_INSOMNIA_IDLE_SECONDS=1800`, `SE_WAKE_LOW_WILLINGNESS_THRESHOLD=2`.
- No `.vrma` / `.fbx` external animation assets; all 3D poses must use offline anti-clipping calibration and deterministic Mulberry32 PRNG with finite bounded outputs.
- Preserve prompt safety guardrails: no insults, attacks, guilt-tripping, or emotional dependency demands.
- Frontend Node/Vitest commands must prepend `/opt/homebrew/bin` to `PATH` (`PATH="/opt/homebrew/bin:$PATH"`).

## Review Focus

1. Legacy `sleep_chat_wakes` rows created before migration (`wake_started=0`, `phase=''`) must fall back to `started`/`touched` and `'fatigued'` cleanly without throwing or stranding awake/asleep state (pinned in Task 1: `test_legacy_sleep_chat_wakes_migration_fallback`).
2. Voice/image/queued-while-awake paths in `chat_service.py` must count at most 1 turn per user message, and a 5th turn at `t = wake_started + 60s` promotes to `insomnia` while a turn at `t = wake_started + 61s` does not (pinned in Task 1: `test_fatigue_fixed_60s_window_resleeps_without_5_turns` & `test_five_turns_within_60s_promotes_to_insomnia_30m_idle_and_records_events`; Task 2: `test_single_turn_counting_for_voice_image_and_pending_queue`).
3. Non-penpal / shared personas must never have `personas.emotion_state` or `persona_events` mutated by private wake fatigue/insomnia (pinned in Task 1: `test_low_willingness_threshold_isolates_emotion_and_non_penpal_events`).
4. Daytime calls with 60s of silence and nighttime calls where the user already spoke ≥1 turn must never be hung up by the sleepy call watcher (pinned in Task 3: `test_sleepy_call_stays_connected_after_user_speaks` & `test_daytime_call_never_auto_hangs_up_on_silence`).
5. Rapid `wake_until` updates (`fatigued` 60s → `insomnia` 30m) must cancel previous timers cleanly, and `woken` must play `wake_stretch` without lifting the phone while `drowsy` merges yawn mouth/blink expressions cleanly (pinned in Task 4: `seatedChoreography.test.ts` & Task 5: `schedules and replaces wake_until expiry refresh timer cleanly when wake_until changes`).

---

### Task 1: Backend Sleep Fatigue, Insomnia State Machine & Persistence

**Files:**
- Modify: `backend/app/v3/sleep_chat.py`
- Create: `backend/tests/test_sleep_chat_fatigue.py`
- Modify: `backend/tests/test_m4_penpal_wake_and_practice.py:310-335`

**Interfaces:**
- Consumes: `app.v3.daily_schedules`, `app.v3.privacy.{get_user_persona_emotion, save_user_persona_emotion}`, `app.v3.emotion.{normalize_state, default_state}`, `app.v3.life_events.add_event`, `user_penpals` table.
- Produces:
  - `sleep_chat.status(db, friend, *, now=None) -> dict` returning existing keys (`state`, `next_wake_at`, `wake_until`, `sleep_start`) plus additive keys:
    - `wake_phase: Literal['none', 'fatigued', 'insomnia']`
    - `wake_count: int`
    - `low_willingness: bool`
    - `wake_turns: int`
    - `insomnia_turns_target: int`
    - `wake_started_at: str | None`
    - `insomnia_recorded: bool`
  - `sleep_chat.touch(db, friend, *, now=None, count_turn: bool = True) -> dict`
  - `sleep_chat.record_wake_event(...) -> dict` (applies per-user low-willingness penalty when `wake_count > threshold`; resets `phase='fatigued'`, `wake_started=now_ts`, `window_turns=0`, `insomnia_at=0`, `active_wake_event_id=event_id`).
  - `sleep_chat.wake_prompt_context(...) -> dict | None` returning additive keys: `wake_phase`, `wake_turns`, `low_willingness`, `insomnia_recorded`, `insomnia_local_time`.

- [ ] **Step 1: Write failing tests in `backend/tests/test_sleep_chat_fatigue.py`**

Include tests with concrete assertions:
- `test_fatigue_fixed_60s_window_resleeps_without_5_turns`: wake at `t0`, call `touch(count_turn=True)` 4 times inside `[t0, t0+50s]`, assert `status(t0+55s)` has `state == 'awake'`, `wake_phase == 'fatigued'`, `wake_turns == 4`, `wake_until` still anchored at `t0 + 60s` (not extended by touches); at `t0 + 61s`, assert `state == 'waiting_sleep'`, `wake_phase == 'none'`, and calling `touch(count_turn=True)` at `t0 + 61s` does NOT promote to `insomnia`.
- `test_five_turns_within_60s_promotes_to_insomnia_30m_idle_and_records_events`: wake at `t0`, send 5th `touch(count_turn=True)` at `t0 + 60s`, assert `wake_phase == 'insomnia'`, `insomnia_recorded is True`, `wake_until == t0 + 60s + 1800s`; verify touching every 20m keeps the penpal awake past the old 2h cap until `sleep_end`; verify after 30m idle `state == 'waiting_sleep'`; assert exactly 1 row in `sleep_insomnia_events` (re-touching does not duplicate) and 1 row in `persona_events` (`source_type='sleep_insomnia'`) for an exclusive `user_penpals` penpal; delete the friend and verify `sleep_insomnia_events` row is cascade-deleted.
- `test_low_willingness_threshold_isolates_emotion_and_non_penpal_events`: wake #1 and #2 keep `low_willingness is False`; wake #3 sets `low_willingness is True`, drops `persona_user_emotion` `energy` by `0.18` and `social_battery` by `0.22` (clamped `[0, 1]`) and raises `stress` by `0.10`, while `personas.emotion_state` remains bit-for-bit identical; for a non-`user_penpals` friend, promoting to `insomnia` writes `sleep_insomnia_events` but 0 rows in `persona_events`; at natural wake time after `sleep_end`, `low_willingness is False` and `wake_count == 0`.
- `test_legacy_sleep_chat_wakes_migration_fallback`: insert a legacy row directly into `sleep_chat_wakes` with `wake_started=0`, `phase=''`, `window_turns=0`, `insomnia_at=0`; assert `status()` falls back to `started`/`touched` and `'fatigued'` without raising and cleanly marks `waiting_sleep` once elapsed past `fatigue_sec`.

- [ ] **Step 2: Run the new tests to verify they fail**

Run: `.venv/bin/pytest backend/tests/test_sleep_chat_fatigue.py -v`
Expected: FAIL (missing `wake_phase`, `sleep_insomnia_events`, `count_turn`, etc.).

- [ ] **Step 3: Implement schema migration, env thresholds, state machine, and triggers in `backend/app/v3/sleep_chat.py`**

- Add env helpers with defaults: `_fatigue_seconds()` (`SE_WAKE_FATIGUE_SECONDS=60`), `_insomnia_turns()` (`SE_WAKE_INSOMNIA_TURNS=5`), `_insomnia_idle_seconds()` (`SE_WAKE_INSOMNIA_IDLE_SECONDS=1800`), `_low_willingness_threshold()` (`SE_WAKE_LOW_WILLINGNESS_THRESHOLD=2`).
- In `ensure_schema(db)`:
  - Add columns to `sleep_chat_wakes` if missing via `PRAGMA table_info`: `wake_started REAL NOT NULL DEFAULT 0`, `phase TEXT NOT NULL DEFAULT 'fatigued'`, `window_turns INTEGER NOT NULL DEFAULT 0`, `insomnia_at REAL NOT NULL DEFAULT 0`, `active_wake_event_id TEXT NOT NULL DEFAULT ''`.
  - Create `sleep_insomnia_events` table with `id`, `user_id`, `persona_id`, `friend_id`, `sleep_start`, `wake_event_id`, `created_at`, `timezone`, `local_time`, `turns_in_window`, `summary`, plus indexes `idx_sleep_insomnia_owner(user_id, friend_id, sleep_start)` and unique index `idx_sleep_insomnia_unique(user_id, friend_id, sleep_start, wake_event_id)`.
  - Rebuild `sleep_chat_friend_cleanup` trigger when `'sleep_insomnia_events'` is missing from its SQL so friend deletion cascades `sleep_chat_queue`, `sleep_chat_batches`, `sleep_chat_wakes`, `wake_events`, and `sleep_insomnia_events`.
  - Add `sleep_insomnia_events` to the `*_live_friend` `BEFORE INSERT` trigger loop.
- In `_status_unlocked`: return all existing + additive fields (`wake_phase`, `wake_count`, `low_willingness`, `wake_turns`, `insomnia_turns_target`, `wake_started_at`, `insomnia_recorded`), using `wake_started > 0 ? wake_started : (started > 0 ? started : touched)` and `(phase or 'fatigued')` fallback for legacy rows; `fatigued` deadline is `min(wake_started + fatigue_sec, sleep_end)`; `insomnia` deadline is `min(touched + insomnia_idle_sec, sleep_end)` (no 2h cap).
- In `record_wake_event`: keep `started` on conflict, update `wake_started=now_ts`, `touched=now_ts`, `phase='fatigued'`, `window_turns=0`, `insomnia_at=0`, `active_wake_event_id=event_id`; if `wake_count > threshold`, apply low-willingness penalty via `privacy.get_user_persona_emotion` / `privacy.save_user_persona_emotion` (falling back to `emotion.default_state` if empty, never touching `personas.emotion_state`).
- In `touch(db, friend, *, now=None, count_turn: bool = True)`: inside `BEGIN IMMEDIATE`, increment `window_turns` only when `count_turn=True`, `phase=='fatigued'`, and `now_ts <= wake_started + fatigue_sec`; promote to `insomnia` when `window_turns >= insomnia_turns`, insert `sleep_insomnia_events` (`INSERT OR IGNORE`), and after checking `user_penpals` for `(uid, pid)`, idempotently record a `completed` `persona_events` row via `life_events.add_event` (`event_type='unexpected_event'`, `source_type='sleep_insomnia'`, `dedupe_key=f"sleep_insomnia:{uid}:{pid}:{sleep_start}:{wake_event_id}"`).
- In `wake_prompt_context`: add `wake_phase`, `wake_turns`, `low_willingness`, `insomnia_recorded`, and `insomnia_local_time`.

- [ ] **Step 4: Update legacy assertions in `backend/tests/test_m4_penpal_wake_and_practice.py:310-335`**

Align the test at lines 315–325 with the new contract: verify `ctx_followup` during the 60s fatigued window (`sleep_utc + timedelta(seconds=20)`), and verify resleeping after 65s without 5 turns (`sleep_utc + timedelta(seconds=65)`) before waking a second time.

- [ ] **Step 5: Run backend sleep tests to verify they pass**

Run: `.venv/bin/pytest backend/tests/test_sleep_chat_fatigue.py backend/tests/test_m4_penpal_wake_and_practice.py backend/tests/test_sleep_chat.py -v`
Expected: PASS

- [ ] **Step 6: Commit**

```bash
git add backend/app/v3/sleep_chat.py backend/tests/test_sleep_chat_fatigue.py backend/tests/test_m4_penpal_wake_and_practice.py
git commit -m "feat(sleep): add 60s fatigue window, 5-turn insomnia events, and low-willingness isolation"
```

---

### Task 2: Prompt Injection & Single-Count Turn Wiring

**Files:**
- Modify: `backend/app/v3/prompt_composer.py:1400-1442`
- Modify: `backend/app/v2/chat_service.py:834-837,960-965,1605-1616,1815-1820,2014-2025`
- Test: `backend/tests/test_sleep_chat_fatigue.py`

**Interfaces:**
- Consumes: Task 1 `sleep_chat.touch(db, friend, *, now=None, count_turn: bool = True)` and `sleep_chat.wake_prompt_context(...)`.
- Produces: `[Wake event]` prompt block reflecting `fatigued`, `insomnia` (`insomnia_local_time`), and `low_willingness` in both `"text"` and `"call"` modes; guaranteed single-count `touch(..., count_turn=True)` across stream text, sync text, voice, image, and `_sleep_turn`.

- [ ] **Step 1: Add failing prompt and single-count tests to `backend/tests/test_sleep_chat_fatigue.py`**

- `test_wake_prompt_variants_for_fatigued_insomnia_and_low_willingness`: compose both `mode="text"` and `mode="call"` prompts for:
  - `fatigued`: assert `[Wake event]` mentions being very sleepy / brief groggy replies and risking falling right back asleep.
  - `insomnia`: assert `[Wake event]` mentions being wide awake / unable to fall back asleep and includes `insomnia_local_time`.
  - `low_willingness`: assert `[Wake event]` mentions low willingness to chat (short, reluctant replies, avoid follow-up questions) and still contains the safety rule (`Never insult, attack, or guilt-trip`).
- `test_single_turn_counting_for_voice_image_and_pending_queue`: verify that one `send_voice` turn, one `send_image` turn, one `send_image` turn with `pending()` true (routed to `_sleep_turn`), and a wake initial reply + `drain` never double-count or falsely increment `window_turns`.

- [ ] **Step 2: Run new tests to verify they fail**

Run: `.venv/bin/pytest backend/tests/test_sleep_chat_fatigue.py -k "prompt_variants or single_turn_counting" -v`
Expected: FAIL

- [ ] **Step 3: Update `_build_wake_event` in `backend/app/v3/prompt_composer.py` and `touch` call sites in `backend/app/v2/chat_service.py`**

- In `prompt_composer._build_wake_event`: branch guidance lines cleanly for `info.get("wake_phase") == "fatigued"`, `info.get("wake_phase") == "insomnia"` (including `info.get("insomnia_local_time")`), and `info.get("low_willingness")`, while preserving the existing `[Wake event]` header and safety boundary sentence verbatim.
- In `chat_service.py`:
  - `send_voice` (around line 836): pass `count_turn=False` (because it delegates into `_handle_user_text`, which performs the single `count_turn=True` call).
  - `send_image` (around line 1607): pass `count_turn=False` before saving image / checking `pending()`; add `await asyncio.to_thread(sleep_chat.touch, self.db, friend, count_turn=True)` right after the `if sleep_protocol and (not sleep_admitted or sleep_chat.pending(...))` guard.
  - `_sleep_turn` (around line 2020): pass `count_turn=bool(admitted)` so queued messages sent while asleep do not count, while admitted messages diverted through `_sleep_turn` count once.
  - Confirm `stream_text` (line 962) and `_handle_user_text` (line 1819) call `sleep_chat.touch(..., count_turn=True)` once after duplicate/pending guards.

- [ ] **Step 4: Run backend prompt & sleep tests**

Run: `.venv/bin/pytest backend/tests/test_sleep_chat_fatigue.py backend/tests/test_m4_penpal_wake_and_practice.py -v`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add backend/app/v3/prompt_composer.py backend/app/v2/chat_service.py backend/tests/test_sleep_chat_fatigue.py
git commit -m "feat(sleep): inject fatigue/insomnia/low-willingness prompts and deduplicate turn counting"
```

---

### Task 3: Voice Call Sleepy Auto-Hangup (Backend + Frontend Call Session)

**Files:**
- Modify: `backend/app/v3/calls.py:140-200,275-425,495-530`
- Modify: `frontend/src/w4/v3/callSession.ts`
- Test: `backend/tests/test_call_api.py`
- Test: `frontend/src/w4/v3/callSession.test.ts`

**Interfaces:**
- Consumes: Task 1 `sleep_chat.status` (`state`, `wake_phase`, `wake_until`) and `sleep_chat.touch`.
- Produces:
  - `calls.finish_call(app, call_id, user, *, erase=False, reason: str = "", message: str = "")` sending optional `reason` and `message` fields in the WS `{"type": "ended", ...}` event.
  - `call_stream` sleepy watcher task terminating the call via `finish_call(..., reason="fell_asleep", message="对方太困，迷迷糊糊睡着挂断了电话")` ONLY when the call began in `wake_phase == 'fatigued'`, `wake_until` expires to `state == 'waiting_sleep'`, AND `len(runtime.seen_turns) == 0`.
  - `CallEndNotice = { reason: string; message: string }` and `callSession.onEndNotice(listener: (notice: CallEndNotice) => void): () => void` in `frontend/src/w4/v3/callSession.ts`, invoked when WS receives `type === "ended"` with a non-empty `reason`.

- [ ] **Step 1: Write failing backend and frontend call tests**

- In `backend/tests/test_call_api.py`:
  - `test_sleepy_call_hangs_up_when_silent_past_fatigue_window`: mock/configure a `fatigued` sleep state expiring shortly (e.g., `wake_until` in ~0.15s transitioning to `waiting_sleep`), open WS with 0 spoken turns, assert server sends `{"type": "ended", "reason": "fell_asleep", ...}` and closes the socket.
  - `test_sleepy_call_stays_connected_after_user_speaks`: send one `text` turn inside the window, advance past `wake_until`, assert WS stays open and responds to `ping`.
  - `test_daytime_call_never_auto_hangs_up_on_silence`: naturally awake (`wake_phase == 'none'`), assert watcher does not end the call.
- In `frontend/src/w4/v3/callSession.test.ts`:
  - `it("emits fell_asleep end notice when server ends call due to sleepiness")`: subscribe with `callSession.onEndNotice(...)`, feed WS event `{ type: "ended", reason: "fell_asleep", message: "对方太困，迷迷糊糊睡着挂断了电话" }`, assert listener receives `{ reason: "fell_asleep", message: ... }` and call finishes cleanly.

- [ ] **Step 2: Run tests to verify they fail**

Run:
- `.venv/bin/pytest backend/tests/test_call_api.py -k "sleepy_call or daytime_call" -v`
- `PATH="/opt/homebrew/bin:$PATH" npm --prefix frontend test -- src/w4/v3/callSession.test.ts`
Expected: FAIL

- [ ] **Step 3: Implement sleepy watcher in `backend/app/v3/calls.py` and `onEndNotice` in `frontend/src/w4/v3/callSession.ts`**

- In `calls.py`:
  - Extend `finish_call` signature with `reason: str = ""` and `message: str = ""`; include them in the `ended` WS payload when non-empty.
  - In `call_stream`, read initial `sleep_chat.status` when `sleep_chat.enabled()` is true. Only if `initial.get("wake_phase") == "fatigued"` and `initial.get("wake_until")`, spawn a `sleepy_watcher` asyncio task that sleeps until `wake_until` (bounded to avoid tight spin, re-checking `sleep_chat.status` on wakeup) and cancels cleanly in `finally`. If `status["state"] == "waiting_sleep"` and `len(runtime.seen_turns) == 0`, call `finish_call(ws.app, call_id, call.user_id, reason="fell_asleep", message="对方太困，迷迷糊糊睡着挂断了电话")`.
  - In `start_text`, call `sleep_chat.touch(services.db, friend, count_turn=True)`.
- In `callSession.ts`:
  - Export `CallEndNotice = { reason: string; message: string }`, add `endNoticeListeners` Set and `onEndNotice(listener)` method.
  - In `case "ended":`, if `event.reason` is a non-empty string, notify listeners with `{ reason: String(event.reason), message: String(event.message ?? "") }` before calling `void this.finish(false)`.

- [ ] **Step 4: Run call tests to verify they pass**

Run:
- `.venv/bin/pytest backend/tests/test_call_api.py -v`
- `PATH="/opt/homebrew/bin:$PATH" npm --prefix frontend test -- src/w4/v3/callSession.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add backend/app/v3/calls.py backend/tests/test_call_api.py frontend/src/w4/v3/callSession.ts frontend/src/w4/v3/callSession.test.ts
git commit -m "feat(calls): auto-hangup sleepy fatigued calls after 60s of silence"
```

---

### Task 4: 3D VRM Choreography & Anti-Clipping Calibration

**Files:**
- Modify: `frontend/src/sonder-v2/vrm/types.ts:3-10`
- Modify: `frontend/src/sonder-v2/vrm/seatedChoreography.ts`
- Modify: `frontend/src/sonder-v2/vrm/VrmCanvas.tsx`
- Test: `frontend/src/sonder-v2/vrm/seatedChoreography.test.ts`

**Interfaces:**
- Produces:
  - `VrmMoodState` including `"drowsy"`.
  - `SeatedPostureId` including `"wake_stretch" | "yawn_cover"`.
  - `ChoreographyOutput` including `yawnAa: number`, `yawnOh: number`, `yawnBlink: number`, `drowsyBlink: number`.
  - `VrmCanvas.tsx` offline calibration for `leftWakeStretch` / `rightWakeStretch` (`wristMode: "stretch_open"`, `headClearance: 0.16`, curl `0.14`) and `rightYawnCover` (`wristMode: "yawn_cover"`, `headClearance: 0.095`, curl `0.42`); `wantPhone` fixed to `texting && stageModeRef.current !== "call"`; expression merging of `yawnAa`, `yawnOh`, `yawnBlink`, `drowsyBlink`, and drowsy facial tone.

- [ ] **Step 1: Add failing choreography tests in `frontend/src/sonder-v2/vrm/seatedChoreography.test.ts`**

- `it("plays wake_stretch with chest arch and squinted blink when mood is woken")`: run 3.6s with `mood: "woken"`, assert max `weights.wake_stretch > 0.7`, negative `chestPitch` / `spinePitch` arch, `stretchBlink > 0.5`, and `yawnOh > 0.1`.
- `it("plays yawning mouth/blink/yawn_cover and head nod-off droop + snap-back when mood is drowsy")`: run 20s with `mood: "drowsy"`, assert max `yawnAa > 0.7`, `yawnOh > 0.4`, `yawnBlink > 0.7`, `weights.yawn_cover > 0.7`, `drowsyBlink > 0.6`, and verify `headPitch` rises >0.18 then snaps back down (<0.08) during a nod-off cycle.
- `it("returns smoothly to normal idle cycle with zero yawn/drowsy bleed when leaving drowsy")`: run 10s `drowsy` then 4s `idle`, assert final `yawnAa < 0.05`, `yawnOh < 0.05`, `yawnBlink < 0.05`, `drowsyBlink < 0.05`, and `weights.yawn_cover < 0.05`.
- Extend the 120s bounded-finite sweep to include `"woken"` and `"drowsy"` segments and assert the 4 new channels are finite and in `[0, 1]`.

- [ ] **Step 2: Run choreography tests to verify they fail**

Run: `PATH="/opt/homebrew/bin:$PATH" npm --prefix frontend test -- src/sonder-v2/vrm/seatedChoreography.test.ts`
Expected: FAIL

- [ ] **Step 3: Implement `"drowsy"`, `"wake_stretch"`, and `"yawn_cover"` in `types.ts`, `seatedChoreography.ts`, and `VrmCanvas.tsx`**

- `types.ts`: add `"drowsy"` to `VrmMoodState`.
- `seatedChoreography.ts`:
  - Add `"wake_stretch"` and `"yawn_cover"` to `SeatedPostureId` and `POSTURE_IDS`; add `yawnAa`, `yawnOh`, `yawnBlink`, `drowsyBlink` to `ChoreographyOutput`.
  - When `mood === "woken"`: drive ~3.5s `wake_stretch` envelope (lift → gentle peak sway → exhale settle), `spinePitch -0.08`, `chestPitch -0.07`, `headPitch -0.09`, `stretchBlink` peak `0.82`, `yawnOh` ~`0.18`.
  - When `mood === "drowsy"`:
    - Trigger first yawn within `2.5–5.0s` (so it always fires inside the 60s fatigue window), then every `9.0–15.0s`, duration `3.2s`: blend to `yawn_cover`, `yawnAa` peak `0.84`, `yawnOh` peak `0.52`, `yawnBlink` peak `0.88`, gentle tilt back and chest expand; suppress nod-off during active yawn.
    - Outside active yawn, run nod-off cycle (`4.2–6.0s`): first 72% slow droop (`headPitch +0.04 -> +0.26`, `drowsyBlink 0.15 -> 0.78`), next ~12% quick wake-jerk snap-back (`headPitch -> +0.02`, `drowsyBlink -> 0.05`), short settle pause.
  - Leaving `woken` / `drowsy` into `idle` smoothly decays all yawn/drowsy channels to `0` and resumes normal idle cycle.
- `VrmCanvas.tsx`:
  - Extend `wristMode` union in `calibrateDeskArmPose` to `"palm_down" | "chin_cup" | "wave_front" | "stretch_open" | "yawn_cover"`.
  - Calibrate `leftWakeStretch` / `rightWakeStretch` (`targetHandPos: (±0.26, headWorld.y + 0.16, headWorld.z + 0.04)`, `headClearance: 0.16`, `curlForWrist: 0.14`) and `rightYawnCover` (`targetHandPos: (headWorld.x - 0.055, headWorld.y - 0.045, headWorld.z + 0.105)`, `headClearance: 0.095`, `curlForWrist: 0.42`).
  - Add `wake_stretch` and `yawn_cover` entries to `rightPostures`, `leftPostures`, `blendArmPose`, and finger-curl blending.
  - Change `wantPhone` from `(texting || woken) && stageModeRef.current !== "call"` to `texting && stageModeRef.current !== "call"`.
  - Merge expressions: `blink = sleeping ? ... : Math.max(blinkVal, choreo.stretchBlink, choreo.drowsyBlink, choreo.yawnBlink)`; `aa` takes `Math.max(speaking ? speech.aa : 0, choreo.yawnAa)`; `oh` takes `Math.max(speaking ? speech.oh : 0, choreo.yawnOh)`; in `drowsy`, omit default `happy`, add `relaxed ~0.28` and subtle `sad ~0.12`.

- [ ] **Step 4: Run choreography tests and typecheck**

Run: `PATH="/opt/homebrew/bin:$PATH" npm --prefix frontend test -- src/sonder-v2/vrm/seatedChoreography.test.ts && PATH="/opt/homebrew/bin:$PATH" npm --prefix frontend run typecheck`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add frontend/src/sonder-v2/vrm/types.ts frontend/src/sonder-v2/vrm/seatedChoreography.ts frontend/src/sonder-v2/vrm/VrmCanvas.tsx frontend/src/sonder-v2/vrm/seatedChoreography.test.ts
git commit -m "feat(vrm): add waking stretch, drowsy yawn, and head nod-off choreography"
```

---

### Task 5: Frontend Sleep Sync, `wake_until` Timer, Mood Priority & HUD

**Files:**
- Modify: `frontend/src/w4/v3/clientApi.ts:125-135`
- Modify: `frontend/src/sonder-v2/api.ts:304-332`
- Modify: `frontend/src/sonder-v2/ChatWorkspace.tsx`
- Modify: `frontend/src/sonder-v2/App.tsx`
- Modify: `frontend/src/sonder-v2/PanoramicHud.tsx`
- Test: `frontend/src/sonder-v2/sonderV2.test.tsx`

**Interfaces:**
- Consumes: Task 1 extended `SleepState` fields, Task 3 `callSession.onEndNotice`, Task 4 `VrmMoodState` (`"drowsy"`).
- Produces:
  - Extended `SleepState` interface with optional `wake_phase?: "none" | "fatigued" | "insomnia"`, `wake_count?: number`, `low_willingness?: boolean`, `wake_turns?: number`, `insomnia_turns_target?: number`, `wake_started_at?: string | null`, `insomnia_recorded?: boolean`.
  - Pure exported helper `resolveVrmMood(...)` in `frontend/src/sonder-v2/vrm/types.ts` (re-used by `App.tsx` and tested directly).
  - One-shot `wake_until + 350ms` expiry timer in `ChatWorkspace.tsx` with cleanup on `wake_until` change/unmount, plus optional `externalSleepRefreshSignal?: number` prop.
  - Updated `handleWoken` (3.6s), `handleTurnComplete` (skip `glanceSmileUntil` during `fatigued` / `low_willingness`), `callSession.onEndNotice` handler (`reason === "fell_asleep"` caption + increment `sleepRefreshSignal`), and `PanoramicHud.tsx` copy for `fatigued`, `low_willingness`, and `insomnia`.

- [ ] **Step 1: Add failing frontend tests in `frontend/src/sonder-v2/sonderV2.test.tsx`**

- `it("preserves extended wake_phase / wake_count / low_willingness / wake_turns fields in wakePenpal")`: stub `/wake` returning `wake_phase: "fatigued"`, `wake_count: 3`, `low_willingness: true`, `wake_turns: 2`, `insomnia_turns_target: 5`, `wake_started_at`, `insomnia_recorded: false`; assert `res.sleepState` preserves every field.
- `it("resolves vrmMood priority accurately across woken, fatigued, low_willingness, and insomnia")`: verify all 11 priority steps of `resolveVrmMood`, specifically that `wake_phase === "fatigued"` returns `"drowsy"`, `wake_phase === "insomnia"` returns `"idle"` (or `"thinking"`) **even when `low_willingness` is true**, and `low_willingness` with `wake_phase === "none"` returns `"drowsy"`.
- `it("schedules and replaces wake_until expiry refresh timer cleanly when wake_until changes")`: use fake timers, render `ChatWorkspace` with `wake_until` at `+10s`, rerender/update to `+60s`, advance `+10.5s` and assert `fetchSleepStatus` was NOT fired for the cancelled `+10s` timer, then advance to `+60.5s` and assert it fires once.

- [ ] **Step 2: Run `sonderV2.test.tsx` to verify new tests fail**

Run: `PATH="/opt/homebrew/bin:$PATH" npm --prefix frontend test -- src/sonder-v2/sonderV2.test.tsx`
Expected: FAIL

- [ ] **Step 3: Implement extended `SleepState`, `resolveVrmMood`, `wake_until` timer, call hangup listener, and HUD copy**

- `clientApi.ts`: extend `SleepState` with the optional wake fields listed above.
- `api.ts`: pass through all optional wake fields in `wakePenpal`.
- `vrm/types.ts`: export pure `resolveVrmMood(input)` implementing the exact 11-step priority order from Spec §5.5.
- `ChatWorkspace.tsx`:
  - Add optional `externalSleepRefreshSignal?: number` prop triggering `refreshSleep()` when incremented.
  - Add `useEffect` that schedules a single `setTimeout` for `Math.max(50, Date.parse(sleepState.wake_until) + 350 - Date.now())` when `sleepState?.state === "awake"` and `sleepState.wake_until` is valid, clearing any previous timeout on change or unmount.
- `App.tsx`:
  - Replace inline `vrmMood` ternary with `resolveVrmMood(...)`.
  - Change `handleWoken` timeout from `7500` to `3600` ms with caption `"刚被吵醒，正伸着懒腰…"`.
  - In `handleTurnComplete`, skip `glanceSmileUntil` when `sleepState?.wake_phase === "fatigued"` or `sleepState?.low_willingness`.
  - Subscribe to `callSession.onEndNotice`: when `notice.reason === "fell_asleep"`, show `pokeCaption` (`notice.message || "对方太困睡着挂断了"`) and increment `sleepRefreshSignal`.
- `PanoramicHud.tsx`:
  - When `!isSleeping` and `!pokeCaption`, show:
    - `sleepState?.wake_phase === "fatigued"` → `"犯困中 · 随时可能睡回去"`
    - `sleepState?.low_willingness && sleepState?.wake_phase !== "insomnia"` → `"被吵醒太多次，有点不想聊"`
    - `sleepState?.wake_phase === "insomnia"` → `"彻底聊精神了，现在睡不着"`

- [ ] **Step 4: Run full frontend & backend verification suite**

Run:
- `.venv/bin/pytest backend/tests/test_sleep_chat_fatigue.py backend/tests/test_m4_penpal_wake_and_practice.py backend/tests/test_sleep_chat.py backend/tests/test_call_api.py -v`
- `PATH="/opt/homebrew/bin:$PATH" npm --prefix frontend test && PATH="/opt/homebrew/bin:$PATH" npm --prefix frontend run typecheck`
Expected: PASS (0 failures, 0 TS errors).

- [ ] **Step 5: Commit**

```bash
git add frontend/src/w4/v3/clientApi.ts frontend/src/sonder-v2/api.ts frontend/src/sonder-v2/vrm/types.ts frontend/src/sonder-v2/ChatWorkspace.tsx frontend/src/sonder-v2/App.tsx frontend/src/sonder-v2/PanoramicHud.tsx frontend/src/sonder-v2/sonderV2.test.tsx
git commit -m "feat(v2-ui): sync wake_until expiry, fell-asleep call hangup, mood priority, and HUD copy"
```

---

### Post-Implementation Visual Check
- Start/open the local preview (`http://localhost:8000/`) and verify across preset VRM models (`vita`, `male_casual`, `shino`, `victoria`) that `wake_stretch` (no phone lift) and `drowsy` (yawn mouth/blink/cover + head nod-off) animate cleanly with zero desk/chair/face clipping.
