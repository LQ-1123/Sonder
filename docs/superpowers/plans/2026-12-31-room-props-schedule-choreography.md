# 3D Room Grounding, Desk Props & Daily Activity Choreography Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build a grounded 3D study room replacing the floating panorama sphere, expand the walnut desk with 6 tactile prop sets and procedural VRM activity/micro-break choreography, add daily non-repeating structured companion schedules synced into HUD and LLM prompts, and provide prototype quick-trigger action buttons on the HUD dock.

**Architecture:** Backend extends `daily_schedules.py` and `schedule_planner.py` with structured main desk activities (`laptop`, `drawing`, `gaming`, `reading`, `sleep`) and daily anti-repeat ordering for `companion_*` personas, paired with a TTL-backed `companion_activity.py` pulse store and `prompt_composer.py` injection. Frontend replaces the visible 18m panorama sphere in `roomScene.ts` with a real enclosed 3D room (retaining `room_*.jpg` strictly for hidden PMREM IBL), upgrades `deskProps.ts` + new `activityProps.ts` with 6 non-overlapping prop zones and per-leg contact AO, extends `seatedChoreography.ts` & `VrmCanvas.tsx` with dual-layer activity/micro-break IK + hand-held prop handoff, and wires live sync + prototype quick-trigger buttons in `App.tsx`, `ChatWorkspace.tsx`, and `PanoramicHud.tsx`.

**Tech Stack:** Python 3.12, FastAPI, SQLite, pytest; TypeScript, Next.js 15, React 19, Three.js 0.188, `@pixiv/three-vrm` 3.7, Vitest.

**Spec:** `docs/superpowers/specs/2026-12-31-room-props-schedule-choreography-design.md`

## Global Constraints

- Room interior bounds: `x ∈ [-3.2, 3.2]`, `z ∈ [-1.9, 5.0]`, `y ∈ [footY, footY + 2.95]`; camera zoom `dist ∈ [0.85, 3.6]` so orbit/zoom never clips outside walls.
- Desk dimensions: `deskW = 1.32m`, `deskD = 0.58m`; felt mat `0.74m × 0.34m` centered at `z = deskNearZ + 0.19`.
- Resting phone anchor preserved verbatim at `(-0.23, deskTopY + matThick, deskNearZ + 0.27)` with existing `rightPhonePickupPose` untouched; resting sketchbook placed at `(-0.46, deskNearZ + 0.26)`.
- Zero external `.glb` room models or `.vrma` animations; procedural PBR `CanvasTexture` + existing `calibrateDeskArmPose` solver only; keep `room_*.jpg` solely for hidden `PMREMGenerator` `scene.environment`.
- Companion matcher unified across modules: `archetype_id.startswith("companion_")` (legacy non-companion schedules/tests untouched).
- Main schedule activities: `"laptop" | "drawing" | "gaming" | "reading"` (+ `"sleep"`). `"tea"` and `"relaxing"` are NEVER valid schedule block activities (`validate_entries` raises `ValueError("invalid_schedule_activity")`; `schedule_planner.normalize()` coerces LLM slips).
- Activity pulse TTL: `120s` for `tea`/`relaxing` micro-actions, `300s` for prototype main-activity overrides; `GET /api/v2/friends/{friend_id}/status` exposes `schedule_activity`, `next_schedule_activity`, `micro_action`, and `override_activity` regardless of `SE_SLEEP_CHAT_ENABLED`.
- Soft-sleep companion `sleep_chat.status()` continues returning `state = "awake"` (never locks chat input); `desk_nap` triggers only in quiet idle when `schedule_activity.activity === "sleep"`.
- Must pass all existing regressions: `test_personalized_schedules.py`, `test_living_companion_prompt.py`, `test_dual_hero_quickstart.py`, `test_sleep_chat_fatigue.py`, `seatedChoreography.test.ts`, `sonderV2.test.tsx`.

## Review Focus

1. **Month/year boundary & post-midnight schedule reads** (`2026-12-31` → `2027-01-01`, `00:15` local time): consecutive days must never produce identical daytime activity orders or fail date rollover, and `read()` during late-night sleep must include `activity == "sleep"`. *(Pinned in Task 1)*
2. **Legacy schedule rows missing `activity` & LLM slipping `"tea"`/`"relaxing"`**: old JSON rows in `role_daily_schedules` without `activity` must infer valid activities on `read()`, and `schedule_planner.normalize()` must coerce forbidden `"tea"`/`"relaxing"` outputs from an LLM to a non-adjacent main activity without crashing or dropping the day's plan. *(Pinned in Task 1)*
3. **Cross-user pulse isolation, stale pulse expiry & `db=None` prompt safety**: User B calling `POST /activity-pulse` on User A's friend must get `403/404`; pulses older than TTL must expire out of `/status` and LLM prompts; `prompt_composer.compose_prompt(None, friend, ...)` must succeed cleanly. *(Pinned in Task 2)*
4. **Soft-sleep midnight `desk_nap` interrupted by texting/chat**: when `schedule_activity.activity === "sleep"` and `mood` switches from `"idle"` to `"texting"` or `"speaking"`, `seatedChoreography` must immediately drop `desk_nap` weight toward 0 and never freeze the character asleep while replying. *(Pinned in Task 3)*
5. **Rapid prototype switching & mid-micro-break interruption (zero prop doubling)**: triggering `tea`, immediately switching to `drawing` or `texting`, must keep every prop's resting mesh and hand-held mesh strictly mutually exclusive and reset stale micro-action state cleanly. *(Pinned in Task 3 & Task 5)*

---

## File Map

- **Backend**:
  - Modify: `backend/app/v3/daily_schedules.py` — structured `activity` field, `is_companion_persona`, `infer_activity`, `_companion_template` with daily anti-repeat ordering.
  - Modify: `backend/app/v3/schedule_planner.py` — add `archetype_id` to `PUBLIC_FIELDS`, pass `yesterday_activities` for companions, coerce LLM `tea`/`relaxing` slips in `normalize()`.
  - Modify: `backend/app/v3/penpal.py` — seed initial companion daily schedule on `quick_start_companion`; clear activity pulse on `reset_user_companion`.
  - Create: `backend/app/v3/companion_activity.py` — thread-safe TTL store for `micro_action` (120s) and prototype `override_activity` (300s).
  - Modify: `backend/app/v2/router.py` — add `POST /api/v2/friends/{friend_id}/activity-pulse`; extend `GET /api/v2/friends/{friend_id}/status`.
  - Modify: `backend/app/v3/prompt_composer.py` — inject live main activity, prototype override, recent micro-action, and next planned slot inside `_build_scenario` for living companions.
  - Create tests: `backend/tests/test_companion_daily_schedules.py`, `backend/tests/test_companion_activity_state.py`.
- **Frontend**:
  - Modify: `frontend/src/sonder-v2/vrm/types.ts` — `DeskActivityId`, `MicroActionId`, `MicroActionTrigger`, `computeScheduleRefreshDelayMs`.
  - Modify: `frontend/src/sonder-v2/vrm/seatedChoreography.ts` & `seatedChoreography.test.ts` — 6 new postures, dual-layer main activity + micro-break scheduling, procedural outputs.
  - Modify: `frontend/src/sonder-v2/vrm/roomScene.ts` & create `roomScene.test.ts` — real enclosed 3D study room shell, recessed window, exterior sky/weather, hidden PMREM IBL, `ROOM_BOUNDS`, `clampCameraInsideRoom`.
  - Create: `frontend/src/sonder-v2/vrm/activityProps.ts` & `deskProps.test.ts`; Modify: `frontend/src/sonder-v2/vrm/deskProps.ts` — expanded `1.32m × 0.58m` desk, per-leg contact AO, 6 non-overlapping prop sets, pure collision & mutual-exclusion helpers.
  - Modify: `frontend/src/sonder-v2/vrm/VrmCanvas.tsx` — IK calibration for new poses, hand-prop handoff, procedural activity overlays, `lookAtTarget`, camera containment, expanded shadow frustum.
  - Modify: `frontend/src/w4/v3/clientApi.ts`, `frontend/src/sonder-v2/types.ts`, `frontend/src/sonder-v2/api.ts`, `frontend/src/sonder-v2/ChatWorkspace.tsx`, `frontend/src/sonder-v2/PanoramicHud.tsx`, `frontend/src/sonder-v2/App.tsx`, `frontend/src/sonder-v2/styles.css`, `frontend/src/sonder-v2/sonderV2.test.tsx`.

---

### Task 1: Backend Structured Daily Schedules with Everyday Anti-Repeat Ordering

**Files:**
- Modify: `backend/app/v3/daily_schedules.py`
- Modify: `backend/app/v3/schedule_planner.py`
- Modify: `backend/app/v3/penpal.py`
- Test: `backend/tests/test_companion_daily_schedules.py`

**Interfaces:**
- Consumes: existing `daily_schedules.template`, `validate_entries`, `stable_entries`, `ensure`, `read`, `get_current`, `run_due`; `schedule_planner.PUBLIC_FIELDS`, `generate`, `normalize`; `penpal.quick_start_companion`.
- Produces:
  - `daily_schedules.COMPANION_MAIN_ACTIVITIES = ("laptop", "drawing", "gaming", "reading")`
  - `daily_schedules.ALLOWED_SCHEDULE_ACTIVITIES = ("laptop", "drawing", "gaming", "reading", "sleep", "idle")`
  - `daily_schedules.is_companion_persona(persona: dict | None) -> bool`
  - `daily_schedules.infer_activity(kind: str, title: str, seed_key: str = "") -> str`
  - `daily_schedules._companion_template(persona: dict, day: str, previous: dict | None = None, *, now: datetime | None = None, yesterday_activities: list[str] | None = None) -> list[dict]`
  - `schedule_planner.PUBLIC_FIELDS` includes `"archetype_id"`
  - Schedule entries returned by `read()` / `get_current()` always include `"activity"` (inferred on read for legacy rows).

- [ ] **Step 1: Write failing tests in `backend/tests/test_companion_daily_schedules.py`**

Cover:
1. `test_is_companion_persona_matches_archetype_prefix_only`: `companion_female` / `companion_male` return `True`; legacy penpal with empty or `penpal_en` archetype returns `False`.
2. `test_companion_template_consecutive_days_and_year_rollover_never_repeat`: across `["2026-12-29", "2026-12-30", "2026-12-31", "2027-01-01", "2027-01-02"]`, daytime blocks have 6–8 entries, all `activity` in `COMPANION_MAIN_ACTIVITIES` (never `"tea"`/`"relaxing"`), no two adjacent blocks share an `activity`, and consecutive days never share the same sequence or first daytime `activity`.
3. `test_validate_entries_rejects_tea_and_relaxing`: passing `activity="tea"`, `activity="relaxing"`, or `activity="surfing"` raises `ValueError("invalid_schedule_activity")`.
4. `test_read_infers_activity_for_legacy_rows_and_midnight_sleep`: insert a row into `role_daily_schedules` with no `activity` keys; verify `read()` returns `"activity"` on every entry, and at `00:15` local time `read()["current"]["activity"] == "sleep"`.
5. `test_planner_normalize_coerces_llm_tea_and_relaxing_slips`: companion LLM output containing `"activity": "tea"` and `"activity": "relaxing"` is coerced cleanly into non-adjacent main activities without raising, while keeping sleep boundaries intact.
6. `test_legacy_persona_template_unchanged`: a non-companion persona still receives generic template titles (`日常工作`, `兴趣与放松`).
7. `test_quick_start_companion_seeds_today_schedule`: `penpal.quick_start_companion` inserts a `role_daily_schedules` row for today with structured `activity` values.

- [ ] **Step 2: Run test to verify it fails**

Run: `.venv/bin/pytest backend/tests/test_companion_daily_schedules.py -v`
Expected: FAIL (`AttributeError: module 'app.v3.daily_schedules' has no attribute 'is_companion_persona'`).

- [ ] **Step 3: Implement structured companion activities in `backend/app/v3/daily_schedules.py`**

- Add `COMPANION_MAIN_ACTIVITIES`, `ALLOWED_SCHEDULE_ACTIVITIES`, `is_companion_persona(persona)` checking `str((persona or {}).get("archetype_id") or "").strip().startswith("companion_")`, and `infer_activity(kind, title, seed_key="")` mapping sleep→`"sleep"`, drawing/sketch/画/速写/手账→`"drawing"`, game/掌机/游戏→`"gaming"`, read/book/书/阅读/翻→`"reading"`, laptop/电脑/代码/照片/笔记→`"laptop"`, else deterministic fallback for companion or `"idle"`.
- Add `_companion_template(persona, day, previous=None, *, now=None, yesterday_activities=None)` using `sha256(f"{persona['id']}:{day}:companion-v2")`:
  - Keep sleep pair identical to `_sleep()` / `previous` carryover.
  - Partition `wake..bed` into 6–8 contiguous blocks (60–150 min, ±15/30 min date-seeded jitter, weekend/weekday variation).
  - Weighted shuffle over all 4 `COMPANION_MAIN_ACTIVITIES` (e.g., `companion_female` slightly favors `drawing`/`reading`, `companion_male` slightly favors `laptop`/`reading`, all 4 covered daily), enforcing zero adjacent duplicates.
  - Compare daytime sequence against `yesterday_activities` (fetched from DB `day - 1` or recomputed recursively with depth=1); rotate/reshuffle if identical sequence or identical first daytime activity.
  - Assign rotating natural Simplified Chinese indoor titles per activity pool (never mentioning `tea`/`relaxing` as a block activity).
- Update `template()` to delegate to `_companion_template()` when `is_companion_persona(persona)`.
- Update `validate_entries()` to accept optional `activity` in `ALLOWED_SCHEDULE_ACTIVITIES`, raising `ValueError("invalid_schedule_activity")` for `"tea"`, `"relaxing"`, or unknown values.
- Update `read()` to attach inferred `"activity"` onto every entry that lacks it.
- Update `run_due()` so companion personas with `existing["source"] == "template"` remain eligible for LLM upgrade (preserving started entries and never overwriting `source == "manual"`).

- [ ] **Step 4: Update `backend/app/v3/schedule_planner.py` and `backend/app/v3/penpal.py`**

- In `schedule_planner.py`:
  - Add `"archetype_id"` to `PUBLIC_FIELDS`.
  - In `generate()`: when `schedules.is_companion_persona(persona)`, compute/pass `yesterday_activities` in the user payload and instruct the LLM to output 6–10 contiguous indoor desk blocks with `{"start","end","kind","activity","title"}`, avoiding yesterday's order and avoiding `"tea"`/`"relaxing"` blocks.
  - In `normalize()`: for companion personas, if an LLM block omits `activity` or emits `"tea"`/`"relaxing"`/unknown, coerce via `schedules.infer_activity(kind, title)` and if still invalid or identical to the preceding block, pick a deterministic non-adjacent entry from `COMPANION_MAIN_ACTIVITIES`.
- In `penpal.py` `quick_start_companion()`: inside the creation transaction (or immediately after commit before returning), seed today's `role_daily_schedules` row using `daily_schedules.ensure(db, persona_id, local_day, source="template", now=moment)`.

- [ ] **Step 5: Run tests and verify**

Run: `.venv/bin/pytest backend/tests/test_companion_daily_schedules.py backend/tests/test_personalized_schedules.py backend/tests/test_dual_hero_quickstart.py -v`
Expected: PASS

- [ ] **Step 6: Commit**

```bash
git add backend/app/v3/daily_schedules.py backend/app/v3/schedule_planner.py backend/app/v3/penpal.py backend/tests/test_companion_daily_schedules.py
git commit -m "feat(schedule): add daily non-repeating structured companion activities"
```

---

### Task 2: Backend Activity Pulse Store, Extended Status API & Living-Companion Prompt Injection

**Files:**
- Create: `backend/app/v3/companion_activity.py`
- Modify: `backend/app/v2/router.py`
- Modify: `backend/app/v3/prompt_composer.py`
- Modify: `backend/app/v3/penpal.py`
- Test: `backend/tests/test_companion_activity_state.py`

**Interfaces:**
- Consumes: `daily_schedules.read`, `daily_schedules.is_companion_persona`, `prompt_composer.is_living_companion`, `current_user_id`.
- Produces:
  - `companion_activity.DEFAULT_MICRO_TTL_SECONDS = 120.0`
  - `companion_activity.DEFAULT_OVERRIDE_TTL_SECONDS = 300.0`
  - `companion_activity.record_pulse(user_id: str, friend_id: str, *, micro_action: str | None = None, label: str = "", override_activity: str | None = None, override_label: str = "", now: float | None = None) -> dict`
  - `companion_activity.get_recent(user_id: str, friend_id: str, *, now: float | None = None) -> dict` (returns `{"micro_action": dict | None, "override_activity": dict | None}`)
  - `companion_activity.clear_friend(user_id: str, friend_id: str) -> None`
  - `companion_activity.clear_friends(friend_ids: Iterable[str]) -> None`
  - HTTP route `POST /api/v2/friends/{friend_id}/activity-pulse`
  - Extended `GET /api/v2/friends/{friend_id}/status` JSON adding: `schedule_activity`, `next_schedule_activity`, `micro_action`, `override_activity` (always included regardless of `SE_SLEEP_CHAT_ENABLED`).

- [ ] **Step 1: Write failing tests in `backend/tests/test_companion_activity_state.py`**

Cover:
1. `test_pulse_store_ttl_and_clear`: `micro_action="tea"` expires after `120s`; `override_activity="gaming"` expires after `300s`; `micro_action=None` / `override_activity=None` clears that channel; `clear_friends([fid])` removes all entries for `fid`.
2. `test_activity_pulse_route_ownership_and_status_sync`: owner posts `micro_action="tea"` and `override_activity="drawing"` → `GET /api/v2/friends/{id}/status` returns `schedule_activity`, `next_schedule_activity`, `micro_action`, `override_activity` even when `SE_SLEEP_CHAT_ENABLED=0`; another user calling `POST /activity-pulse` receives `403` or `404`.
3. `test_prompt_composer_injects_schedule_and_micro_action_and_handles_db_none`: living companion with DB schedule + active micro-action injects current activity title, micro-action label, and next planned title into `[Current scene]` (plus `不要像背诵日程表一样报时`); with `override_activity`, prompt uses the override as current desk activity; with `db=None`, `compose_prompt` succeeds cleanly without crashing.

- [ ] **Step 2: Run test to verify it fails**

Run: `.venv/bin/pytest backend/tests/test_companion_activity_state.py -v`
Expected: FAIL (`ModuleNotFoundError: No module named 'app.v3.companion_activity'`).

- [ ] **Step 3: Create `backend/app/v3/companion_activity.py`**

Implement thread-safe `threading.Lock()` + dict keyed by `(str(user_id), str(friend_id))` storing optional `micro_action` (`kind` in `("tea", "relaxing")`, `label`, `active`, `updated_at`) and optional `override_activity` (`activity` in `ALLOWED_SCHEDULE_ACTIVITIES`, `label`, `updated_at`). Validate inputs strictly (raise `ValueError` for invalid kinds/activities), apply default Chinese labels when omitted (`"刚端起热茶抿了一口"` / `"刚后靠舒展了一下，看了看窗外"`), prune expired entries on read using `time.time()` (or injected `now`).

- [ ] **Step 4: Wire `POST /activity-pulse`, extended `GET /status`, `penpal` cleanup, and `prompt_composer.py`**

- In `backend/app/v2/router.py`:
  - Add `POST /friends/{friend_id}/activity-pulse`: strict ownership check (`owner_user_id == current_user_id()`, else `404`/`403`), call `companion_activity.record_pulse(...)`, return `{"ok": True, **result}`.
  - In `GET /friends/{friend_id}/status`: preserve existing `services.db.get_friend(friend_id)` lookup; independently of `sleep_chat.enabled(request)`, read `schedule = daily_schedules.read(services.db, persona_id)` (when `persona_id` exists) and `pulse = companion_activity.get_recent(str(friend.get("owner_user_id") or ""), friend_id)`, and include `schedule_activity` (from `schedule["current"]`), `next_schedule_activity` (first `planned` entry), `micro_action`, and `override_activity`.
- In `backend/app/v3/prompt_composer.py` `_build_scenario()` under `if is_living_companion(ctx.friend):`:
  - When `ctx.db is not None` and `persona_id` resolves, read `daily_schedules.read(ctx.db, persona_id)` and `companion_activity.get_recent(owner_id, friend_id)`.
  - Append natural Chinese lines for active override or current daytime activity, sleep-block nap note (`原本在书桌边犯困小憩`), recent micro-action (`刚刚顺手做了个小动作：...`), next planned activity (`稍后打算：...`), and the guardrail line (`若对方问起你在干嘛，自然围绕此刻手头的事聊即可，不要像背诵日程表一样报时。`).
- In `backend/app/v3/penpal.py` `reset_user_companion()`: call `companion_activity.clear_friends(friend_ids)` after commit.

- [ ] **Step 5: Run tests and verify**

Run: `.venv/bin/pytest backend/tests/test_companion_activity_state.py backend/tests/test_living_companion_prompt.py backend/tests/test_sleep_chat_fatigue.py -v`
Expected: PASS

- [ ] **Step 6: Commit**

```bash
git add backend/app/v3/companion_activity.py backend/app/v2/router.py backend/app/v3/prompt_composer.py backend/app/v3/penpal.py backend/tests/test_companion_activity_state.py
git commit -m "feat(companion): add activity pulse API, status sync, and prompt injection"
```

---

### Task 3: Frontend Activity Types & Dual-Layer Seated Choreographer

**Files:**
- Modify: `frontend/src/sonder-v2/vrm/types.ts`
- Modify: `frontend/src/sonder-v2/vrm/seatedChoreography.ts`
- Modify: `frontend/src/sonder-v2/vrm/seatedChoreography.test.ts`

**Interfaces:**
- Consumes: existing `VrmMoodState`, `VrmStageMode`, `ChoreographyInput`, `ChoreographyOutput`.
- Produces:
  - `DeskActivityId = "laptop" | "drawing" | "gaming" | "reading" | "sleep" | "idle"`
  - `MicroActionId = "none" | "tea" | "relaxing"`
  - `MicroActionTrigger = { kind: Exclude<MicroActionId, "none">; seq: number }`
  - `computeScheduleRefreshDelayMs(endAtIso: string | null | undefined, nowMs?: number): number | null`
  - `SeatedPostureId` extended with: `"act_laptop" | "act_drawing" | "act_gaming" | "act_reading" | "micro_tea_reach" | "micro_tea_sip"`
  - `ChoreographyInput` optional fields: `activity?: DeskActivityId`, `microActionTrigger?: MicroActionTrigger | null`
  - `ChoreographyOutput` added fields: `activeMicroAction: MicroActionId`, `teaStage: number` (`[0, 2]`), `drawStrokeX: number`, `drawStrokeZ: number`, `gameThumbL: number`, `gameThumbR: number`, `pageTurnPhase: number` (`[0, 1]`), `laptopTapL: number`, `laptopTapR: number`.

- [ ] **Step 1: Write failing tests in `frontend/src/sonder-v2/vrm/seatedChoreography.test.ts`**

Add tests for:
1. Main activities (`laptop`, `drawing`, `gaming`, `reading`) settle to matching `act_*` posture weights `> 0.85` and emit non-zero procedural channels (`laptopTapL/R`, `drawStrokeX/Z`, `gameThumbL/R`, `pageTurnPhase`).
2. `microActionTrigger` with `{ kind: "tea", seq: 1 }` drives `activeMicroAction === "tea"`, ramps `teaStage` from `0` → `2` → `0`, activates `micro_tea_reach` then `micro_tea_sip`, and returns cleanly to the underlying main activity afterwards.
3. `microActionTrigger` with `{ kind: "relaxing", seq: 2 }` activates `lean_back` > `0.7` and returns cleanly to the main activity.
4. Priority interruption: during `activity: "sleep"` (`desk_nap`) or mid-`tea`, switching `mood` to `"texting"` or `"speaking"` immediately drives `activeMicroAction === "none"`, `teaStage` down toward `0`, and `weights.desk_nap` below `0.15`.
5. All new outputs remain finite and safely bounded across 180 seconds; `computeScheduleRefreshDelayMs` returns `endAt - now + 500`, clamps past timestamps to `50`, and returns `null` for empty/invalid inputs.

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --dir frontend test src/sonder-v2/vrm/seatedChoreography.test.ts`
Expected: FAIL (missing `act_laptop`, `activeMicroAction`, `computeScheduleRefreshDelayMs`).

- [ ] **Step 3: Implement types in `frontend/src/sonder-v2/vrm/types.ts` and choreography in `seatedChoreography.ts`**

- Add `DeskActivityId`, `MicroActionId`, `MicroActionTrigger`, and `computeScheduleRefreshDelayMs` (using `Date.parse`, adding `500ms`, clamping min to `50ms`).
- Extend `SeatedPostureId`, `ChoreographyInput`, and `ChoreographyOutput`.
- Maintain strict priority order inside `step()`: `speaking/call` → `woken` → `texting` → `sleeping` (or `isIdle && activity === "sleep"`) → `poked` → `drowsy` → `thinking` → active micro-action (`tea` 18s / `relaxing` 15s, triggered either by `microActionTrigger.seq` change or deterministic PRNG every 150–270s) → main activity (`act_laptop`/`act_drawing`/`act_gaming`/`act_reading`) → classic idle cycle (`desk_relaxed`/`chin_rest`/`lean_back`).
- Immediately cancel active micro-action when any higher-priority mood (`speaking`, `texting`, `woken`, `sleeping`, `poked`, `drowsy`, `thinking`) engages, smoothly ramping `teaStage` down to `0` so the cup returns cleanly.

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm --dir frontend test src/sonder-v2/vrm/seatedChoreography.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add frontend/src/sonder-v2/vrm/types.ts frontend/src/sonder-v2/vrm/seatedChoreography.ts frontend/src/sonder-v2/vrm/seatedChoreography.test.ts
git commit -m "feat(vrm): add dual-layer activity and micro-break seated choreography"
```

---

### Task 4: Real Enclosed 3D Study Room Shell, Recessed Window & Exterior Sky/Weather

**Files:**
- Modify: `frontend/src/sonder-v2/vrm/roomScene.ts`
- Create: `frontend/src/sonder-v2/vrm/roomScene.test.ts`

**Interfaces:**
- Consumes: `DaylightPhase`, `WeatherCondition` from `./types`.
- Produces:
  - `ROOM_BOUNDS = { minX: -3.2, maxX: 3.2, minZ: -1.9, maxZ: 5.0, height: 2.95, maxCameraDist: 3.6 }`
  - `clampCameraInsideRoom(pos: { x: number; y: number; z: number }, footY?: number): { x: number; y: number; z: number }`
  - `buildPanoramaEnvironment(THREE, renderer, scene, footY?, initialPhase?, horizonY?): PanoramicRoomHandle` (signature kept 100% compatible with `VrmCanvas.tsx` while replacing the visible panorama sphere with the real enclosed 3D study room).

- [ ] **Step 1: Write failing tests in `frontend/src/sonder-v2/vrm/roomScene.test.ts`**

Cover:
1. `ROOM_BOUNDS` matches spec dimensions (`minX: -3.2, maxX: 3.2, minZ: -1.9, maxZ: 5.0, height: 2.95, maxCameraDist: 3.6`).
2. `clampCameraInsideRoom` clamps positions outside any wall, floor, or ceiling safely inside with a wall margin (`>= 0.22m`) while leaving interior positions unchanged.

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --dir frontend test src/sonder-v2/vrm/roomScene.test.ts`
Expected: FAIL (`ROOM_BOUNDS` not exported).

- [ ] **Step 3: Rebuild `frontend/src/sonder-v2/vrm/roomScene.ts` as an enclosed 3D study room**

- Export `ROOM_BOUNDS` and `clampCameraInsideRoom` (margin `0.22m` from walls, `0.25m` above `footY`, `0.22m` below ceiling).
- **Remove** the visible 18m `panoSphere` mesh so the character never floats in a curved 2D background.
- Keep async `TextureLoader` + `PMREMGenerator` for `room_*.jpg` **strictly** to update `scene.environment` for realistic metal/ceramic reflections.
- Build procedural PBR textures (`CanvasTexture` with `SRGBColorSpace` + bump maps): warm oak plank floor (`receiveShadow`), woven beveled area rug (`2.20m × 1.80m × 0.006m` centered at `(0, footY + 0.003, 0.30)`), matte warm plaster walls with baseboards & ceiling.
- Build 4-segment recessed back wall at `z = -1.90` framing a `2.20m × 1.55m` window opening (sill at `footY + 0.72`), with walnut casing, cross mullions, sill pot plant, and translucent linen curtains swaying gently.
- Build exterior sky dome + low-saturation skyline silhouettes + tiny night window lights behind `z = -2.2`, smoothly modulated by `daylight` and `weather`; move precipitation (`rain`/`storm`/`snow`) strictly outside (`z ∈ [-2.25, -3.2]`).
- Build restrained interior decor: left-back walnut bookshelf (matte colorful book blocks), potted floor plant, framed wall art; right-side warm floor lamp (`PointLight` + emissive shade turning on at `dusk`/`night`/`sleeping` dim) and low credenza; subtle floating dust motes.
- Keep shadow receiver floor and soft character shoe contact AO disc cleanly layered with zero z-fighting.

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm --dir frontend test src/sonder-v2/vrm/roomScene.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add frontend/src/sonder-v2/vrm/roomScene.ts frontend/src/sonder-v2/vrm/roomScene.test.ts
git commit -m "feat(scene): replace floating panorama sphere with grounded 3D study room"
```

---

### Task 5: Expanded Study Desk, Per-Leg Contact AO & 6 Non-Overlapping Desk/Hand Prop Sets

**Files:**
- Create: `frontend/src/sonder-v2/vrm/activityProps.ts`
- Modify: `frontend/src/sonder-v2/vrm/deskProps.ts`
- Create: `frontend/src/sonder-v2/vrm/deskProps.test.ts`

**Interfaces:**
- Consumes: `DaylightPhase`, `DeskActivityId`, `MicroActionId` from `./types`; `DeskAnchors` from `./deskProps`.
- Produces:
  - `DESK_METRICS = { width: 1.32, depth: 0.58, matWidth: 0.74, matDepth: 0.34, matCenterZOffset: 0.19 }`
  - `PROP_RESTING_ZONES` containing resting `(x, zOffset, halfW, halfD)` footprints (phone strictly at `x: -0.23, zOffset: 0.27`, sketchbook at `x: -0.46, zOffset: 0.26`, penCup at `(-0.56, 0.44)`, laptopParked at `(-0.02, 0.43)`, console at `(+0.43, 0.20)`, readingBook at `(+0.36, 0.37)`, bookStack at `(+0.50, 0.43)`, teapot at `(+0.48, 0.31)`, teacup at `(+0.34, 0.23)`).
  - `checkPropZonesClear(zones): Array<[string, string]>` (returns any overlapping pairs).
  - `resolvePropVisibilityState(input: { activeActivity: DeskActivityId; activeMicroAction: MicroActionId; teaStage: number; holdingPhone: boolean })` returning strict mutually exclusive booleans for desk vs hand phone/pencil/console/book/cup.
  - `buildDeskActivityProps(THREE, anchors)` and `buildHandActivityProps(THREE)`.
  - `SeatedDeskHandle.update(...)` accepting optional `activityState?: { activity: DeskActivityId; microAction: MicroActionId; teaStage: number; pageTurnPhase: number; holdingPhone: boolean }` while staying backwards-compatible with existing 5-arg calls.

- [ ] **Step 1: Write failing tests in `frontend/src/sonder-v2/vrm/deskProps.test.ts`**

Cover:
1. `DESK_METRICS` matches spec (`1.32 × 0.58`, mat `0.74 × 0.34`).
2. `checkPropZonesClear(PROP_RESTING_ZONES)` returns `[]` (zero overlap among all resting props) and phone remains at `x: -0.23, zOffset: 0.27`.
3. `resolvePropVisibilityState` guarantees strict mutual exclusion across all combinations (`holdingPhone`, `drawing`, `gaming`, `reading`, `tea` at `teaStage = 0`, `0.5`, `1.2`, `2.0`): never returns both `desk*Visible: true` and `hand*Visible: true` for the same prop.

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --dir frontend test src/sonder-v2/vrm/deskProps.test.ts`
Expected: FAIL (missing `DESK_METRICS`, `PROP_RESTING_ZONES`, `activityProps`).

- [ ] **Step 3: Create `frontend/src/sonder-v2/vrm/activityProps.ts`**

- Define `PROP_RESTING_ZONES`, `checkPropZonesClear`, and `resolvePropVisibilityState`.
- Build `buildDeskActivityProps(THREE, anchors)`:
  - Articulated thin silver laptop (`lidGroup` hinged 12° closed ↔ 108° open, procedural code/browser Canvas screen + subtle soft screen light, parked `z + 0.43` ↔ active `z + 0.34`).
  - Ceramic pen cup (`-0.56, +0.44`) with resting brushes/pencils.
  - Open sketchbook (`-0.46, +0.26` parked ↔ `-0.03, +0.20` active) with pencil drawing Canvas texture + resting wooden pencil.
  - Retro dual-stick handheld console (`+0.43, +0.20`) with d-pad, ABXY buttons, sticks, and glowing screen.
  - Hardcover reading book (`+0.36, +0.37`) + decorative 2-book stack (`+0.50, +0.43`).
  - Stoneware teapot (`+0.48, +0.31`) paired with the desk teacup at `(+0.34, +0.23)`.
- Build `buildHandActivityProps(THREE)`:
  - `handPencil`, `handConsole` (with glowing pixel screen), `handBook` (open hinged pages + animated `turningLeaf` driven by `pageTurnPhase`), `handCup` (stoneware handle + coffee/tea meniscus).

- [ ] **Step 4: Update `frontend/src/sonder-v2/vrm/deskProps.ts`**

- Expand desk to `DESK_METRICS` (`1.32 × 0.58`), mat to `0.74 × 0.34` at `deskNearZ + 0.19`.
- Keep resting titanium phone at exact `(-0.23, deskTopY + matThick, deskNearZ + 0.27)` with existing notification/vibration logic untouched.
- Move the stoneware teacup + cork coaster to `(+0.34, deskNearZ + 0.23)` with visibility controllable by `deskCupVisible`.
- Inside `addSplayedLeg(...)`, attach a soft radial contact AO disc directly at each leg's `footPos` (`y = footPos.y + 0.002`) so all 4 desk legs and all 4 chair legs sit unmistakably grounded on the rug/floor.
- Mount `buildDeskActivityProps` inside `buildSeatedDeskSet` and drive lid angle, sketchbook slide, and prop visibility inside `update()`.

- [ ] **Step 5: Run test to verify it passes**

Run: `pnpm --dir frontend test src/sonder-v2/vrm/deskProps.test.ts`
Expected: PASS

- [ ] **Step 6: Commit**

```bash
git add frontend/src/sonder-v2/vrm/activityProps.ts frontend/src/sonder-v2/vrm/deskProps.ts frontend/src/sonder-v2/vrm/deskProps.test.ts
git commit -m "feat(desk): expand study desk with 6 tactile prop sets and per-leg contact AO"
```

---

### Task 6: VRM Canvas Activity IK Calibration, Hand-Prop Handoff & Camera Containment

**Files:**
- Modify: `frontend/src/sonder-v2/vrm/VrmCanvas.tsx`

**Interfaces:**
- Consumes: `DeskActivityId`, `MicroActionId`, `MicroActionTrigger` from `./types`; `createSeatedChoreographer` from `./seatedChoreography`; `ROOM_BOUNDS`, `clampCameraInsideRoom` from `./roomScene`; `buildHandActivityProps`, `resolvePropVisibilityState` from `./activityProps`.
- Produces: updated `VrmCanvasProps` adding optional `currentActivity?: DeskActivityId`, `microActionTrigger?: MicroActionTrigger | null`, `onMicroActionChange?: (action: MicroActionId) => void`.

- [ ] **Step 1: Add props and refs in `VrmCanvas.tsx`**

Add `currentActivity = "idle"`, `microActionTrigger = null`, and `onMicroActionChange` with live refs so rAF reads updates without rebuilding the WebGL scene.

- [ ] **Step 2: Expand directional shadow frustum & calibrate new seated arm poses**

- Widen `key.shadow.camera` `left/right` to `±1.85` (and `top/bottom` matching the wider desk + rug).
- Keep existing `rightPhonePickupPose` / `rightTextPose` / `leftTextPose` **verbatim untouched**.
- Calibrate via `calibrateDeskArmPose`:
  - `leftActLaptop` / `rightActLaptop` (above keyboard zone `x = ±0.10, y = dY + 0.055, z = dZ + 0.22`)
  - `leftActDrawing` (`+0.10, dY + 0.044, dZ + 0.19`) / `rightActDrawing` (`-0.04, dY + 0.058, dZ + 0.20`)
  - `leftActGaming` / `rightActGaming` (`±0.095, dY + 0.145, chestWorld.z + 0.29`)
  - `leftActReading` / `rightActReading` (`±0.125, dY + 0.13, chestWorld.z + 0.28`)
  - `leftMicroTeaReach` (`+0.34, dY + 0.05, dZ + 0.23`) / `leftMicroTeaSip` (`headWorld.x + 0.06, headWorld.y - 0.04, headWorld.z + 0.115`, `headClearance: 0.09`)
- Add all 6 new `SeatedPostureId` entries into `rightPostures`, `leftPostures`, and `blendArmPose`.

- [ ] **Step 3: Wire hand-held props, procedural motion overlays, gaze, micro-action callback & room camera clamping**

- Instantiate `handActivityProps = buildHandActivityProps(THREE)` and dispose on unmount.
- Inside `renderFrame`:
  - Pass `activity` and `microActionTrigger` into `choreographer.step(...)`.
  - Compute `propVis = resolvePropVisibilityState(...)` and pass it into `deskHandle.update(...)` and `handActivityProps.update(...)` so no prop ever appears in two places at once.
  - Attach/position `handPencil` near right fingers when `handPenVisible`, `handConsole` between hands when `handConsoleVisible`, `handBook` (driving `pageTurnPhase`) between hands when `handBookVisible`, and `handCup` at left hand (tilting smoothly near lips when `teaStage > 1.3`) when `handCupVisible`.
  - Apply subtle live motion overlays (`laptopTapL/R`, `drawStrokeX/Z`, `gameThumbL/R`).
  - Aim `lookAtTarget` naturally at laptop screen, sketchbook, console, book page, or window during `relaxing`.
  - Emit `onMicroActionChange?.(choreo.activeMicroAction)` strictly when `activeMicroAction` changes value.
  - Cap camera `dist` to `ROOM_BOUNDS.maxCameraDist` (`3.6`) and run `clampCameraInsideRoom` before assigning `camera.position`.

- [ ] **Step 4: Run typecheck and full frontend test suite**

Run: `pnpm --dir frontend typecheck && pnpm --dir frontend test`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add frontend/src/sonder-v2/vrm/VrmCanvas.tsx
git commit -m "feat(vrm): wire activity IK poses, hand-held props, and room camera containment"
```

---

### Task 7: Frontend Live Status Sync, Prototype Quick-Trigger Action Buttons & HUD Wiring

**Files:**
- Modify: `frontend/src/w4/v3/clientApi.ts`
- Modify: `frontend/src/sonder-v2/types.ts`
- Modify: `frontend/src/sonder-v2/api.ts`
- Modify: `frontend/src/sonder-v2/ChatWorkspace.tsx`
- Modify: `frontend/src/sonder-v2/PanoramicHud.tsx`
- Modify: `frontend/src/sonder-v2/App.tsx`
- Modify: `frontend/src/sonder-v2/styles.css`
- Modify: `frontend/src/sonder-v2/sonderV2.test.tsx`

**Interfaces:**
- Consumes: `DeskActivityId`, `MicroActionId`, `MicroActionTrigger`, `computeScheduleRefreshDelayMs` from `./vrm/types`; backend `GET /api/v2/friends/{id}/status` and `POST /api/v2/friends/{id}/activity-pulse`.
- Produces:
  - `SleepState` extended with optional `schedule_activity`, `next_schedule_activity`, `micro_action`, `override_activity`.
  - `sendActivityPulse(friendId: string, payload: { micro_action?: "tea" | "relaxing" | null; label?: string; override_activity?: DeskActivityId | null; override_label?: string }): Promise<void>` in `api.ts`.
  - Prototype quick-trigger action toolbar directly visible on `PanoramicHud` dock: `自动` / `电脑` / `画画` / `游戏` / `看书` / `喝茶` / `放空` / `小憩`.

- [ ] **Step 1: Write failing tests in `frontend/src/sonder-v2/sonderV2.test.tsx`**

Cover:
1. `PanoramicHud` renders live `schedule_activity.title`, appends active `micro_action` label (e.g. `在素描本上画窗外光影 · 刚端起热茶抿了一口`), shows `稍后：{next_schedule_activity.title}`, and renders all prototype quick-trigger buttons (`自动`, `电脑`, `画画`, `游戏`, `看书`, `喝茶`, `放空`, `小憩`) with active highlight state.
2. `sendActivityPulse` posts JSON to `/api/v2/friends/{id}/activity-pulse` cleanly.

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --dir frontend test src/sonder-v2/sonderV2.test.tsx`
Expected: FAIL (missing `sendActivityPulse` and prototype button labels).

- [ ] **Step 3: Implement status types, API helper, timer, HUD controls, and CSS**

- `clientApi.ts` / `types.ts`: define `ScheduleActivitySlot` and `MicroActionSnapshot`, extend `SleepState`.
- `api.ts`: implement `sendActivityPulse(friendId, payload)` (silent catch so transient errors never disrupt UX).
- `ChatWorkspace.tsx`: alongside `computeWakeExpiryDelayMs`, add a one-shot `setTimeout` using `computeScheduleRefreshDelayMs(sleepState?.schedule_activity?.end_at)` to refresh at every block boundary.
- `App.tsx`:
  - Derive `effectiveActivity`: `overrideActivity ?? (sleepState?.override_activity?.activity as DeskActivityId | undefined) ?? (sleepState?.schedule_activity?.activity as DeskActivityId | undefined) ?? (currentSlot?.activity as DeskActivityId | undefined) ?? "idle"`.
  - Handle prototype button clicks:
    - Main activity (`laptop` / `drawing` / `gaming` / `reading` / `sleep`): set `overrideActivity`, fire `sendActivityPulse` with `{ override_activity, override_label }`.
    - Micro-action (`tea` / `relaxing`): increment `microActionTrigger` seq, update `activeMicroAction`, fire `sendActivityPulse` with `{ micro_action, label }`.
    - `自动`: clear `overrideActivity` & `microActionTrigger`, fire `sendActivityPulse` with `{ override_activity: null, micro_action: null }`.
  - Pass `currentActivity`, `microActionTrigger`, and `onMicroActionChange` (updating HUD + fire-and-forget pulse) into `VrmCanvas`.
- `PanoramicHud.tsx` & `styles.css`: render live synced activity copy + compact frosted-glass prototype trigger strip cleanly on desktop HUD dock without overlapping the character or phone shell.

- [ ] **Step 4: Run typecheck and tests**

Run: `pnpm --dir frontend typecheck && pnpm --dir frontend test src/sonder-v2/sonderV2.test.tsx`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add frontend/src/w4/v3/clientApi.ts frontend/src/sonder-v2/types.ts frontend/src/sonder-v2/api.ts frontend/src/sonder-v2/ChatWorkspace.tsx frontend/src/sonder-v2/PanoramicHud.tsx frontend/src/sonder-v2/App.tsx frontend/src/sonder-v2/styles.css frontend/src/sonder-v2/sonderV2.test.tsx
git commit -m "feat(hud): sync live daily activities and add prototype quick-trigger action buttons"
```

---

### Task 8: Full Verification Suite, Static Build & Live Browser Visual Check

**Files:**
- None planned (fix-only if verification uncovers an issue).

- [ ] **Step 1: Run targeted backend regression suite**

Run: `.venv/bin/pytest backend/tests/test_companion_daily_schedules.py backend/tests/test_companion_activity_state.py backend/tests/test_personalized_schedules.py backend/tests/test_living_companion_prompt.py backend/tests/test_dual_hero_quickstart.py backend/tests/test_sleep_chat_fatigue.py -v`
Expected: All PASS.

- [ ] **Step 2: Run full frontend typecheck, tests, and backend static export**

Run: `pnpm --dir frontend typecheck && pnpm --dir frontend test && pnpm --dir frontend build:backend`
Expected: Zero TS errors, all tests PASS, clean build copied to backend static dir.

- [ ] **Step 3: Live browser verification on `http://localhost:8000/`**

Delegate to `browser` subagent to open `http://localhost:8000/`, verify:
1. Enclosed 3D study room renders cleanly with zero floating desk legs (visible rug, oak floor, contact shadows under desk/chair legs, recessed window with exterior sky).
2. Click prototype buttons sequentially: `电脑`, `画画`, `游戏`, `看书`, `喝茶`, `放空`, `小憩`, `自动` — confirm poses change smoothly, props swap without doubling/clipping, and HUD status text updates.
3. Orbit/zoom the camera to confirm it stays cleanly inside the room walls.
4. Send `"你在干嘛"` while an activity override (e.g. `画画`) is active and verify the companion's reply naturally references drawing.
