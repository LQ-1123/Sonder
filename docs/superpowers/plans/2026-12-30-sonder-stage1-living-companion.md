# Sonder v2 阶段 1：活人感初见与核心对话体验 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 实现 Sonder v2 阶段 1 核心重塑——去外语/合规化与语言镜像、北京时间+本地实时天气（后端+3D窗景）、双主角（桑妮薇娅/桑尼维亚）“神秘 App”初见引导与个人重开、以及微信式分段消息入库/混合完整度判定/60 秒困惑等待。

**Architecture:** 保留旧接口向后兼容，新增独立模块 `world_weather.py` 与 `message_buffer.py`，扩展 `penpal.py`、`prompt_composer.py` 与 `chat_service.py` 支持活人陪伴模式（按 `archetype_id.startswith("companion_")` 识别，避免破坏既有单测）；前端将 `PenpalStudio.tsx` 改造为双主角 3D 择一入口，并在 `ChatWorkspace.tsx` 接入 `chatBufferController.ts` 实现 `idle → burst_debouncing(2.2s) → evaluating → replying / waiting_more(60s)` 非阻塞分段收发状态机。

**Tech Stack:** Python 3 / FastAPI / SQLite / pytest；TypeScript / React / Next.js / Three.js / `@pixiv/three-vrm` / Vitest。

**Spec:** `docs/superpowers/specs/2026-12-30-sonder-living-companion-design.md`

---

## Global Constraints

- 主角正式命名与占位 VRM：女主 `桑妮薇娅`（`shino.vrm`）、男主 `桑尼维亚`（`male_casual.vrm`）；100% VRM，绝不引入 GNM。
- 纯沉浸活人世界观（选项 1）：绝不写入/展示 `AI_SYSTEM_NOTICE`、`AI 外国笔友`、`翻译`、`润色`、`表达本`；被问“你是不是 AI”时自然调侃反接。
- 语言镜像（Auto-Mirror）：默认中文，镜像用户本轮语言（中→中、英→英、混搭→混搭）；活人陪伴模式关闭后台 `suggestion` 与 `review_expressions`，跳过 `wrong_language` 硬拒收，`stt_stream` 默认 `"zh"`。
- 时间与隐私边界：全站统一北京时间 `Asia/Shanghai`，UI 不显示国家名与国旗；天气接口**绝不**返回或向 LLM 注入真实城市、省份、国家或原始 IP。
- 分段消息参数：连发防抖 `BURST_DEBOUNCE_MS = 2200`，残缺等待 `INCOMPLETE_WAIT_MS = 60_000`，混合判定 LLM 超时 `2.5s`（回退 `complete`）；1 次合并正常回复计 `+1` 轮，`incomplete_timeout` 困惑回复计 `+0` 轮且跳过记忆/侧写钩子。
- 前端构建与测试环境：`node`/`npm` 位于 `/opt/homebrew/bin`（命令前缀 `export PATH="/opt/homebrew/bin:$PATH"`），Python 虚拟环境为 `.venv/bin/python`。

## Review Focus

1. **流式回复进行中用户继续连发气泡（Task 7）**：AI 正在 `replying` 流式输出时用户又发新消息，必须立即独立上屏并 `enqueue` 入库，绝不阻塞或覆盖当前流；待当前流结束后自动发起新一轮 `burst_debouncing`。
2. **依赖上文的极短自然应答被误判为残片（Task 4）**：例如 AI 刚问“怎么称呼你？”用户回“阿林”或“嗯”，Layer 1 规则与带最近 1 条 AI 消息的 Layer 2 判定必须准确判为 `complete`，避免让用户干等 60 秒。
3. **网络重试或双击导致的重复提交（Task 3 & Task 4）**：`quick-start`（按 `request_id`）、`enqueue`（按 `client_message_id`）及 `reply/stream`（检测末条缓冲已存在对应 `reply_to_message_id`）必须严格幂等，防止重复气泡或双份 AI 回复。
4. **定位拒绝 / 缺少高德与墨迹 Key / Open-Meteo 超时断网（Task 1）**：`GET /api/v3/world/local-weather` 必须在超时内静默降级为温和兜底天气，绝不报错 500、不阻塞聊天、且返回值零现实地名泄露。
5. **在 60 秒等待中途点击「重新初见」重置角色（Task 3 & Task 7）**：前端必须立即清理所有活跃的 2.2s/60s 定时器并中止在途请求，避免向已删除的 `friend_id` 发起延迟 `incomplete_timeout` 触发 404。

---

### Task 1: 本地实时天气可插拔服务与接口（`world_weather.py`）

**Files:**
- Create: `backend/app/v3/world_weather.py`
- Modify: `backend/app/main.py`（挂载 `world_weather.router`）
- Test: `backend/tests/test_world_weather.py`

**Interfaces:**
- Consumes: 环境变量 `MOJI_APPCODE`、`AMAP_API_KEY`（均可选）
- Produces:
  - `WeatherSnapshot`: `dict` 仅允许字段 `condition`（`"clear"|"cloudy"|"rain"|"storm"|"snow"|"fog"`）、`label_zh`、`temp_c`（`int | None`）、`daylight_phase`（`"dawn"|"day"|"dusk"|"night"`）、`beijing_time`（`"HH:MM"`）、`source`（`"moji"|"amap"|"open_meteo"|"fallback"`）
  - `map_wmo_code(code: int) -> tuple[str, str]`
  - `beijing_daylight_phase(now: datetime | None = None) -> tuple[str, str]`
  - `resolve_local_weather(lat: float | None = None, lon: float | None = None, client_ip: str = "", *, http_get: Callable[..., Any] | None = None, now: datetime | None = None) -> dict[str, Any]`
  - `get_cached_weather_snapshot(user_key: str = "default", now: datetime | None = None) -> dict[str, Any]`（零网络阻塞，供 `prompt_composer` 同步读取）
  - `router`: `GET /api/v3/world/local-weather?lat=&lon=`（TTL `1800s` 按粗粒度格点/IP 缓存）

- [ ] **Step 1: Write the failing test**

在 `backend/tests/test_world_weather.py` 编写以下测试：
```python
from datetime import datetime, timezone
from app.v3 import world_weather

def test_map_wmo_code_and_beijing_daylight():
    assert world_weather.map_wmo_code(0) == ("clear", "晴")
    assert world_weather.map_wmo_code(61) == ("rain", "小雨")
    assert world_weather.map_wmo_code(95) == ("storm", "雷雨")
    assert world_weather.map_wmo_code(71) == ("snow", "小雪")
    assert world_weather.map_wmo_code(45) == ("fog", "雾")
    # UTC 11:30 == Beijing 19:30 -> night
    phase, hhmm = world_weather.beijing_daylight_phase(datetime(2026, 12, 30, 11, 30, tzinfo=timezone.utc))
    assert phase == "night" and hhmm == "19:30"

def test_provider_fallback_and_privacy_allowlist(monkeypatch):
    monkeypatch.delenv("MOJI_APPCODE", raising=False)
    monkeypatch.delenv("AMAP_API_KEY", raising=False)
    world_weather.clear_cache()

    def failing_get(url, **kwargs):
        raise TimeoutError("network down")

    snap = world_weather.resolve_local_weather(lat=31.23, lon=121.47, http_get=failing_get)
    assert snap["source"] == "fallback"
    assert snap["condition"] in {"clear", "cloudy", "rain", "storm", "snow", "fog"}
    for forbidden in ("city", "country", "region", "province", "ip", "adcode"):
        assert forbidden not in snap

def test_open_meteo_success_and_30min_cache(monkeypatch):
    monkeypatch.delenv("MOJI_APPCODE", raising=False)
    monkeypatch.delenv("AMAP_API_KEY", raising=False)
    world_weather.clear_cache()
    calls = []

    def fake_get(url, **kwargs):
        calls.append(url)
        return {"current": {"weather_code": 61, "temperature_2m": 16.4}}

    t0 = datetime(2026, 12, 30, 11, 20, tzinfo=timezone.utc)
    s1 = world_weather.resolve_local_weather(lat=31.231, lon=121.472, http_get=fake_get, now=t0)
    s2 = world_weather.resolve_local_weather(lat=31.234, lon=121.474, http_get=fake_get, now=t0)
    assert s1["source"] == "open_meteo" and s1["label_zh"] == "小雨" and s1["temp_c"] == 16
    assert s2 == s1 and len(calls) == 1
    assert world_weather.get_cached_weather_snapshot(now=t0)["label_zh"] == "小雨"
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && ../.venv/bin/python -m pytest tests/test_world_weather.py -v`
Expected: FAIL (`ModuleNotFoundError: No module named 'app.v3.world_weather'`)

- [ ] **Step 3: Implement `backend/app/v3/world_weather.py` and mount router in `backend/app/main.py`**

按以下链条实现：
- 定位解析（仅服务端内部用于查天气，绝不回传地名）：传入 `lat`/`lon` 优先 → 配了 `AMAP_API_KEY` 走高德 IP 定位 → 无 Key 走 `ip-api.com`（2s 超时）→ 失败直接进 fallback；
- 天气查询（30 分钟内存缓存，按 `round(lat, 1), round(lon, 1)` 或 `adcode` 分桶）：配了 `MOJI_APPCODE` 优先墨迹 → 配了 `AMAP_API_KEY` 走高德实况 → 默认免 Key 走 Open-Meteo `https://api.open-meteo.com/v1/forecast`（2.5s 超时）→ 失败返回温和 `fallback`（`cloudy`, `多云`, `temp_c=None`）；
- `get_cached_weather_snapshot` 只读内存缓存，无缓存时立即返回 `beijing_daylight_phase` + `cloudy` fallback，绝不发起网络请求；
- 在 `backend/app/main.py` 引入并 `app.include_router(world_weather_router)`。

- [ ] **Step 4: Run test to verify it passes**

Run: `cd backend && ../.venv/bin/python -m pytest tests/test_world_weather.py -v`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add backend/app/v3/world_weather.py backend/app/main.py backend/tests/test_world_weather.py
git commit -m "feat(v3): add pluggable local weather service with privacy allowlist"
```

---

### Task 2: 活人陪伴 Prompt 规则、Auto-Mirror 语言与去外语后台减负

**Files:**
- Modify: `backend/app/v3/prompt_composer.py`（新增 `is_living_companion`，扩展 `compose(..., extra_directive: str = "")`，改造 `_build_global`、`_build_language`、`_build_scenario`、`_build_author_note`）
- Modify: `backend/app/v3/persona_context.py`（`_examples_for_language` 在 `auto`/`mirror` 下放行中文/中性示例）
- Modify: `backend/app/v3/quality_engine.py`（`_language_valid` 支持 `language in ("auto", "mirror")` 返回 `True`）
- Modify: `backend/app/v2/router.py:1637`（`stt_stream` 默认参数改为 `language: str = "zh"`）
- Test: `backend/tests/test_living_companion_prompt.py`

**Interfaces:**
- Consumes: `world_weather.get_cached_weather_snapshot`
- Produces:
  - `prompt_composer.is_living_companion(friend: Mapping[str, Any]) -> bool`（判定 `str(friend.get("archetype_id") or "").startswith("companion_")`）
  - `prompt_composer.compose(..., extra_directive: str = "")`
  - `quality_engine._language_valid(text: str, language: str) -> bool`

- [ ] **Step 1: Write the failing test**

在 `backend/tests/test_living_companion_prompt.py` 编写以下测试：
```python
from app.v3 import prompt_composer, quality_engine

def test_living_companion_prompt_immersion_and_auto_mirror():
    friend = {
        "id": "f1",
        "name": "桑妮薇娅",
        "archetype_id": "companion_female",
        "language": "zh",
        "reply_language": "zh",
        "timezone": "Asia/Shanghai",
        "total_turns": 1,
        "closeness_level": 1,
    }
    assert prompt_composer.is_living_companion(friend) is True
    composed = prompt_composer.compose(
        None, friend, None, "你是AI吗？",
        extra_directive="本轮对方只发了一半，请自然表示困惑。",
    )
    text = composed.text
    assert "Never deny being AI" not in text
    assert "foreign pen pal" not in text.lower()
    assert "mirror" in text.lower() or "镜像" in text
    assert "Asia/Shanghai" in text or "北京时间" in text
    assert "本轮对方只发了一半" in text
    assert quality_engine._language_valid("hi 你好 mixed", "auto") is True

def test_legacy_penpal_prompt_unchanged():
    legacy = {"id": "f2", "name": "Alice", "archetype_id": "penpal_en", "reply_language": "en"}
    assert prompt_composer.is_living_companion(legacy) is False
    composed = prompt_composer.compose(None, legacy, None, "hello")
    assert "foreign pen pal" in composed.text.lower()
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && ../.venv/bin/python -m pytest tests/test_living_companion_prompt.py -v`
Expected: FAIL (`AttributeError: module 'app.v3.prompt_composer' has no attribute 'is_living_companion'`)

- [ ] **Step 3: Implement companion-scoped prompt branches, Auto-Mirror, and `stt_stream` default**

- 在 `prompt_composer.py` 中仅当 `is_living_companion(ctx.friend)` 为 `True` 时启用：
  - `global`：纯沉浸活人设定（住在另一间屋子里的普通人；若被怀疑是 AI，像真人被怀疑是机器人一样自然调侃反接；不提“AI 外国笔友”、不提系统设定）；
  - `language`：严格镜像用户本轮语言（中文回中文、英文回英文、中英夹杂自然混搭），不做语言老师或纠错；
  - `scenario`：注入 `get_cached_weather_snapshot()` 提供的北京时间与窗外天气，并明令禁止提及现实城市/省份/国家名称；
  - `relationship_memory`：Stage 0（`total_turns <= 5`）明确禁止自来熟、亲昵称呼或臆测私事；
  - `author_note`：若 `extra_directive` 非空，追加到本轮指令末尾。
- 在 `quality_engine.py` 的 `_language_valid` 顶部添加 `if str(language or "").strip().lower() in ("auto", "mirror"): return True`。
- 在 `backend/app/v2/router.py:1637` 将 `async def stt_stream(websocket: WebSocket, language: str = "en")` 改为 `language: str = "zh"`。

- [ ] **Step 4: Run test to verify it passes and legacy prompt tests still pass**

Run: `cd backend && ../.venv/bin/python -m pytest tests/test_living_companion_prompt.py tests/test_prompt_composer.py -v`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add backend/app/v3/prompt_composer.py backend/app/v3/persona_context.py backend/app/v3/quality_engine.py backend/app/v2/router.py backend/tests/test_living_companion_prompt.py
git commit -m "feat(v3): add living companion prompt mode with auto-mirror and weather context"
```

---

### Task 3: 双主角极速初见（桑妮薇娅 / 桑尼维亚）、神秘 App 开场与个人重开

**Files:**
- Modify: `backend/app/v3/penpal.py`（新增 `HERO_PROTAGONISTS`、`MYSTERY_APP_OPENING`、`quick_start_companion`、`preview_hero_voice`、`reset_user_companion` 及对应 3 个路由）
- Modify: `backend/app/v3/sleep_chat.py`（新增 `is_soft_sleep_companion(friend)`，对 `companion_*` 朋友不再硬锁输入队列）
- Test: `backend/tests/test_dual_hero_quickstart.py`

**Interfaces:**
- Consumes: `prompt_composer.is_living_companion`
- Produces:
  - `HERO_PROTAGONISTS`:
    - `"female"`: `{ name: "桑妮薇娅", gender: "female", vrm_preset: "shino", archetype_id: "companion_female" }`
    - `"male"`: `{ name: "桑尼维亚", gender: "male", vrm_preset: "male_casual", archetype_id: "companion_male" }`
  - `MYSTERY_APP_OPENING = "……你好？有点奇怪，我手机桌面上刚才突然多出来这个 App，找不到卸载，点进来也只有这一个聊天窗口。试着发一句看看，对面真的有人吗？"`
  - `POST /api/v3/penpal/quick-start`（body: `{ gender: "male"|"female", request_id?: str }` → `{ created, idempotent, locked, penpal, hero }`）
  - `POST /api/v3/penpal/preview-voice`（body: `{ gender: "male"|"female" }` → `{ audio_url: str | None, fallback: bool, sample_text: str }`）
  - `POST /api/v3/penpal/reset`（→ `{ reset: True, had_penpal: bool }`）

- [ ] **Step 1: Write the failing test**

在 `backend/tests/test_dual_hero_quickstart.py` 编写测试，使用临时 SQLite DB 验证：
- `quick_start_companion(db, "u1", gender="female", request_id="r1")` 创建 `桑妮薇娅`、`archetype_id="companion_female"`、`timezone="Asia/Shanghai"`、`language="zh"`；
- `messages` 表**不包含** `AI_SYSTEM_NOTICE`，且包含 1 条 `sender="friend"` 的 `MYSTERY_APP_OPENING`；
- 相同 `request_id="r1"` 重复调用幂等返回 `created=False, idempotent=True` 且不新增第二条消息；
- `reset_user_companion(db, "u1")` 删除 `user_penpals`、`friends`、级联 `messages` 与私有 `personas` 行，清空 `user_profiles.fact_sheet`；随后再次 `quick_start_companion(db, "u1", gender="male", request_id="r2")` 成功创建 `桑尼维亚`；
- `preview_hero_voice(db, gender="female")` 在无 TTS Key 时返回 `fallback=True, audio_url=None` 不抛异常；
- `sleep_chat.is_soft_sleep_companion({"archetype_id": "companion_female"})` 返回 `True`。

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && ../.venv/bin/python -m pytest tests/test_dual_hero_quickstart.py -v`
Expected: FAIL (`AttributeError: module 'app.v3.penpal' has no attribute 'HERO_PROTAGONISTS'`)

- [ ] **Step 3: Implement dual-hero quick-start, voice preview fallback, soft sleep helper, and reset transaction**

- 在 `penpal.py` 新增 `HERO_PROTAGONISTS`、`MYSTERY_APP_OPENING`、`quick_start_companion`（单 `BEGIN IMMEDIATE` 事务，不论白天深夜均写入开场消息、不写 `AI_SYSTEM_NOTICE`）、`preview_hero_voice`（复用现有 TTS 池按性别匹配，失败静默 `fallback=True`）、`reset_user_companion`（单事务硬删锁/好友/私有角色/级联消息，清空 `user_profiles.fact_sheet`）；
- 注册路由 `POST /api/v3/penpal/quick-start`、`POST /api/v3/penpal/preview-voice`、`POST /api/v3/penpal/reset`；
- 在 `sleep_chat.py` 新增 `is_soft_sleep_companion(friend)`，并在 `enabled`/睡眠拦截判断中对 `companion_*` 放行。

- [ ] **Step 4: Run test to verify it passes alongside legacy single-penpal tests**

Run: `cd backend && ../.venv/bin/python -m pytest tests/test_dual_hero_quickstart.py tests/test_m2_single_penpal.py -v`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add backend/app/v3/penpal.py backend/app/v3/sleep_chat.py backend/tests/test_dual_hero_quickstart.py
git commit -m "feat(v3): add dual-hero quick-start (桑妮薇娅/桑尼维亚), mystery-app opening, and reset"
```

---

### Task 4: 微信式分段消息入库、混合完整度判定与合并流式回复

**Files:**
- Create: `backend/app/v3/message_buffer.py`
- Modify: `backend/app/v2/chat_service.py`（新增 `handle_buffered_reply_stream`，活人陪伴模式下跳过 `suggestion`、`review_expressions`、`wrong_language`）
- Modify: `backend/app/main.py`（挂载 `message_buffer.router`）
- Test: `backend/tests/test_message_buffer.py`

**Interfaces:**
- Consumes: `prompt_composer.is_living_companion`, `prompt_composer.compose(..., extra_directive=...)`, `chat_service.ChatService`
- Produces:
  - `evaluate_completeness_rules(bubbles: list[str]) -> Literal["complete", "incomplete", "ambiguous"]`
  - `POST /api/v3/chat/{friend_id}/enqueue`（body: `{ text: str, client_message_id: str }` → `{ message: dict, inserted: bool }`）
  - `POST /api/v3/chat/{friend_id}/evaluate-buffer`（body: `{ message_ids?: list[str] }` → `{ status: "complete"|"incomplete", pending_ids: list[str], combined_text: str, wait_seconds: 60, judge: "rule"|"llm"|"fallback" }`）
  - `POST /api/v3/chat/{friend_id}/reply/stream`（body: `{ buffered_message_ids: list[str], mode: "normal"|"incomplete_timeout", client_reply_id?: str }` → NDJSON `delta` / `done`）

- [ ] **Step 1: Write the failing test**

在 `backend/tests/test_message_buffer.py` 编写测试：
- `test_rule_completeness`:
  - `["我"]` → `"incomplete"`；`["那个"]` → `"incomplete"`；`["我刚才看到"]` → `"incomplete"`；`["因为", "昨天"]` → `"ambiguous"` 或 `"incomplete"`；
  - `["我", "喜欢", "你"]` → `"complete"`；`["你好"]` → `"complete"`；`["在吗"]` → `"complete"`；`["嗯"]` → `"complete"`；
  - 6 条短气泡或合并 ≥60 字（非悬空标点结尾）→ `"complete"`。
- `test_llm_judge_context_and_timeout_fallback`:
  - 模拟 AI 上一句 `"怎么称呼你？"` + 用户 `"阿林"`，Layer 2 返回 `{"status":"complete"}` → `judge == "llm"`；
  - 模拟 LLM 超时 `>2.5s` → 安全回退 `status == "complete", judge == "fallback"`。
- `test_enqueue_idempotency_and_buffered_reply_turn_counting`:
  - 连调 3 次 `enqueue`（`"我"`/`"喜欢"`/`"你"`），重复同 `client_message_id` 返回 `inserted=False`；
  - 调 `handle_buffered_reply_stream(..., mode="normal")`：不新增用户消息行数、`total_turns` 只加 `+1`；
  - 重复用同一批 `buffered_message_ids` 调用 → 幂等返回已有 friend 回复；
  - 调 `handle_buffered_reply_stream(..., mode="incomplete_timeout")`：`total_turns` 不变（`+0`）、不调用 `memory.after_turn`。

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && ../.venv/bin/python -m pytest tests/test_message_buffer.py -v`
Expected: FAIL (`ModuleNotFoundError: No module named 'app.v3.message_buffer'`)

- [ ] **Step 3: Implement `backend/app/v3/message_buffer.py`, `ChatService.handle_buffered_reply_stream`, and mount router**

- `enqueue`：幂等写 `messages`（`sender='user'`, `msg_type='text'`），不调 LLM；
- `evaluate-buffer`：读取 `rowid > 最新非 system friend rowid` 的未回复用户文本气泡；先跑 `evaluate_completeness_rules`，返回 `"ambiguous"` 时仅喂最近 1 条 AI 消息 + 合并文本调 LLM（`max_tokens=40`, `asyncio.wait_for(..., timeout=2.5)`）；
- `handle_buffered_reply_stream`：
  - 若 `buffered_message_ids` 的最后一条消息已存在 `messages.reply_to_message_id == last_id` 的 friend 消息，直接 yield `done`（幂等）；
  - `mode="normal"`：合并气泡文本作为用户语义，生成流式回复并落库（`reply_to_message_id=last_id`），仅给 `friends.total_turns` 记 `+1`（不重复插入用户消息行），活人陪伴模式下跳过 `suggestion` 与 `review_expressions`；
  - `mode="incomplete_timeout"`：通过 `extra_directive` 注入自然困惑指令（结合当前阶段：初见期礼貌询问是否被打断），**跳过** `total_turns` 递增与 `self._schedule_memory(friend_id)`；
- 在 `backend/app/main.py` 挂载 `message_buffer.router`。

- [ ] **Step 4: Run test to verify it passes**

Run: `cd backend && ../.venv/bin/python -m pytest tests/test_message_buffer.py -v`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add backend/app/v3/message_buffer.py backend/app/v2/chat_service.py backend/app/main.py backend/tests/test_message_buffer.py
git commit -m "feat(v3): add multi-bubble enqueue, hybrid completeness judge, and buffered reply stream"
```

---

### Task 5: 前端 API 契约、本地天气同步、3D 窗景天气氛围与 HUD 去外语化

**Files:**
- Modify: `frontend/src/sonder-v2/types.ts`
- Modify: `frontend/src/sonder-v2/api.ts`
- Modify: `frontend/src/sonder-v2/vrm/types.ts`（新增 `WeatherCondition`）
- Modify: `frontend/src/sonder-v2/vrm/roomScene.ts`（`update` 增加可选 `weather: WeatherCondition = "clear"`，叠加雨/雾/阴/雪色温与轻量雨丝粒子）
- Modify: `frontend/src/sonder-v2/vrm/VrmCanvas.tsx`（透传 `weather` 与 `waitingMore` 姿态：等下文时安静微低头看手机）
- Modify: `frontend/src/sonder-v2/PanoramicHud.tsx`（去掉 `AI`、`英语`、国旗、国家名；展示北京时间 `Asia/Shanghai`、虚拟街区与实时天气标签+温度）
- Test: `frontend/src/sonder-v2/worldWeatherHud.test.tsx`

**Interfaces:**
- Produces:
  - `types.ts`: `LocalWeatherSnapshot`, `WeatherCondition`
  - `api.ts`: `quickStartHero(gender, requestId?)`, `previewHeroVoice(gender)`, `resetCompanion()`, `fetchLocalWeather(coords?)`, `enqueueChatBubble(friendId, text, clientMessageId)`, `evaluateChatBuffer(friendId, messageIds?)`, `streamBufferedReply(friendId, params, callbacks)`
  - `VrmCanvasProps`: 新增可选 `weather?: WeatherCondition`、`waitingMore?: boolean`

- [ ] **Step 1: Write the failing test**

在 `frontend/src/sonder-v2/worldWeatherHud.test.tsx` 编写 Vitest 测试：
- 渲染 `PanoramicHud`（传入 `friend` + `weather={{ condition: "rain", label_zh: "小雨", temp_c: 16, daylight_phase: "night", beijing_time: "19:20", source: "open_meteo" }}`）；
- 断言不包含 `"AI"` 徽章、`"英语"`、国旗、`United Kingdom` / `London`；
- 断言包含 `"桑妮薇娅"`、`"小雨"`、`"16°"`；
- 测试 `fetchLocalWeather` 在 `fetch` 异常时返回 `{ condition: "cloudy", source: "fallback", ... }` 不抛出未捕获异常。

- [ ] **Step 2: Run test to verify it fails**

Run: `export PATH="/opt/homebrew/bin:$PATH" && cd frontend && npx vitest run src/sonder-v2/worldWeatherHud.test.tsx`
Expected: FAIL

- [ ] **Step 3: Implement API helpers, roomScene weather atmosphere, VrmCanvas `waitingMore`, and cleaned PanoramicHud**

- 在 `roomScene.ts` 添加轻量雨丝/微雾 `Points` 图层（仅 `rain`/`storm`/`snow` 可见），并按天气系数微调全景亮度与色温；
- 在 `VrmCanvas.tsx` 接收 `weather` 与 `waitingMore`，`waitingMore` 为真时切换至“安静低头看手机等下文”姿态；
- 在 `PanoramicHud.tsx` 统一用 `Asia/Shanghai` 渲染时钟，移除 `AI`、`英语`、`flag` 与 `country`，展示虚拟街区（`friend.city` 或默认 `雨声巷 · 暖灯公寓`）与实时天气小图标+温度。

- [ ] **Step 4: Run test and typecheck to verify they pass**

Run: `export PATH="/opt/homebrew/bin:$PATH" && cd frontend && npx vitest run src/sonder-v2/worldWeatherHud.test.tsx && npm run typecheck`
Expected: PASS (0 TS errors)

- [ ] **Step 5: Commit**

```bash
git add frontend/src/sonder-v2/types.ts frontend/src/sonder-v2/api.ts frontend/src/sonder-v2/vrm/types.ts frontend/src/sonder-v2/vrm/roomScene.ts frontend/src/sonder-v2/vrm/VrmCanvas.tsx frontend/src/sonder-v2/PanoramicHud.tsx frontend/src/sonder-v2/worldWeatherHud.test.tsx
git commit -m "feat(sonder-v2): add local weather sync, 3D weather atmosphere, and clean Beijing-time HUD"
```

---

### Task 6: 原神式双主角 3D 选择引导页（桑妮薇娅 / 桑尼维亚）与外壳串联

**Files:**
- Modify: `frontend/src/sonder-v2/PenpalStudio.tsx`（重构为全屏 3D 双主角选择：女主 `桑妮薇娅` / 男主 `桑尼维亚`，支持固定声线试听与一键进入房间，零表单）
- Modify: `frontend/src/sonder-v2/App.tsx`（挂载与每 30 分钟拉取 `fetchLocalWeather`；透传 `weather`、`waitingMore`；默认时区 `Asia/Shanghai`）
- Modify: `frontend/src/sonder-v2/styles.css`（双主角全屏选择与天气徽章样式）
- Test: `frontend/src/sonder-v2/sonderV2.test.tsx`

**Interfaces:**
- Consumes: `quickStartHero`, `previewHeroVoice`, `fetchLocalWeather`, `VrmCanvas`

- [ ] **Step 1: Write the failing test**

在 `frontend/src/sonder-v2/sonderV2.test.tsx` 新增/更新双主角引导测试：
- 渲染 `PenpalStudio`，断言可见 `"桑妮薇娅"` 与 `"桑尼维亚"`，且**不存在**旧表单字段（国家、城市、外语下拉框、锁定警告）；
- 点击切换男主 `"桑尼维亚"` 并点击进入按钮，断言调用 `quickStartHero("male", ...)` 且保存的 `appearance.presetId` 为 `"male_casual"`。

- [ ] **Step 2: Run test to verify it fails**

Run: `export PATH="/opt/homebrew/bin:$PATH" && cd frontend && npx vitest run src/sonder-v2/sonderV2.test.tsx`
Expected: FAIL

- [ ] **Step 3: Implement fullscreen dual-hero `PenpalStudio.tsx`, wire weather/`waitingMore` in `App.tsx`, and add styles**

- `PenpalStudio.tsx`：全屏 3D 背景渲染当前选中的主角（`shino` ↔ `male_casual`），下方极简悬浮切换按钮（`桑妮薇娅` / `桑尼维亚`）、「试听声音」按钮（调用 `previewHeroVoice`，降级时静默提示）及「进入房间」主按钮（调用 `quickStartHero` 并把 `appearance` 持久化至 `friend.id`）。
- `App.tsx`：挂载时可选尝试浏览器 Geolocation（超时/拒绝静默跳过）并调 `fetchLocalWeather`，每 30 分钟刷新一次；连接 `waitingMore` 状态到 `VrmCanvas` 与 `ChatWorkspace`。

- [ ] **Step 4: Run test and typecheck to verify they pass**

Run: `export PATH="/opt/homebrew/bin:$PATH" && cd frontend && npx vitest run src/sonder-v2/sonderV2.test.tsx && npm run typecheck`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add frontend/src/sonder-v2/PenpalStudio.tsx frontend/src/sonder-v2/App.tsx frontend/src/sonder-v2/styles.css frontend/src/sonder-v2/sonderV2.test.tsx
git commit -m "feat(sonder-v2): replace legacy form with dual-hero 3D onboarding (桑妮薇娅/桑尼维亚)"
```

---

### Task 7: 微信式分段收发状态机与聊天区去外语/合规清理（`ChatWorkspace.tsx`）

**Files:**
- Create: `frontend/src/sonder-v2/chatBufferController.ts`
- Modify: `frontend/src/sonder-v2/ChatWorkspace.tsx`（接入分段控制器、移除发送锁、移除 `润色`/`翻译` 按钮、隐藏 `AI_SYSTEM_NOTICE`、移除刚性睡眠输入锁、新增 `onWaitingMoreChange?: (waiting: boolean) => void`、卸载或 `friend.id` 变更时清理全部定时器）
- Test: `frontend/src/sonder-v2/chatBufferController.test.ts` & `frontend/src/sonder-v2/sonderV2.test.tsx`

**Interfaces:**
- Consumes: `enqueueChatBubble`, `evaluateChatBuffer`, `streamBufferedReply`
- Produces:
  - `createChatBufferController(deps)`：`send(text)`, `dispose()`, 状态含 `phase: "idle"|"burst_debouncing"|"evaluating"|"waiting_more"|"replying"`
  - 默认常量：`BURST_DEBOUNCE_MS = 2200`、`INCOMPLETE_WAIT_MS = 60_000`

- [ ] **Step 1: Write the failing test**

在 `frontend/src/sonder-v2/chatBufferController.test.ts` 使用 Vitest fake timers 覆盖：
1. 连续发送 `"我"` → `"喜欢"` → `"你"`（间隔 300ms）→ 触发 3 次 `enqueue`、1 次 `evaluate`（最后一条后 2200ms）、1 次 `replyStream(mode="normal")`；
2. 单发 `"我刚才看到"` → 判 `incomplete` → `onWaitingMoreChange(true)` → 推进 `60_000ms` → 触发 `replyStream(mode="incomplete_timeout")` 且 `onWaitingMoreChange(false)`；
3. 单发 `"我"` 进 60s 等待后第 10s 补发 `"喜欢你"` → 取消 60s 计时器 → 2.2s 后重判 `complete` → 正常合并回复；
4. AI 正在 `replying` 期间用户发新气泡 → 立刻 `enqueue` 且不并发开第二条流，待当前流结束立即进入新一轮 `burst_debouncing`；
5. 调用 `dispose()`（模拟卸载/重新初见重置）→ 推进 `60_000ms` 零额外请求。

- [ ] **Step 2: Run test to verify it fails**

Run: `export PATH="/opt/homebrew/bin:$PATH" && cd frontend && npx vitest run src/sonder-v2/chatBufferController.test.ts`
Expected: FAIL (`Cannot find module './chatBufferController'`)

- [ ] **Step 3: Implement `chatBufferController.ts` and integrate into `ChatWorkspace.tsx`**

- `chatBufferController.ts` 实现干净的无 React 依赖状态机，支持注入自定义 `burstDebounceMs` / `incompleteWaitMs` 便于测试；
- `ChatWorkspace.tsx` 移除发消息时的输入框禁用锁，移除气泡 `润色`/`翻译` 操作，过滤不渲染 `AI_SYSTEM_NOTICE` 系统文案，移除刚性睡眠输入锁，并在 `useEffect` 清理函数与 `friend.id` 变化时调用 `controller.dispose()`。

- [ ] **Step 4: Run all Sonder v2 tests, typecheck, and backend build**

Run: `export PATH="/opt/homebrew/bin:$PATH" && cd frontend && npx vitest run src/sonder-v2/ && npm run typecheck && cd .. && npm run build:backend`
Expected: All Vitest tests PASS, 0 TS errors, backend static bundle built cleanly.

- [ ] **Step 5: Commit**

```bash
git add frontend/src/sonder-v2/chatBufferController.ts frontend/src/sonder-v2/chatBufferController.test.ts frontend/src/sonder-v2/ChatWorkspace.tsx frontend/src/sonder-v2/sonderV2.test.tsx
git commit -m "feat(sonder-v2): add WeChat-style multi-bubble buffering and 60s wait controller"
```

---

## 阶段 1 整体验收命令
- 后端：`cd backend && ../.venv/bin/python -m pytest tests/test_world_weather.py tests/test_living_companion_prompt.py tests/test_dual_hero_quickstart.py tests/test_message_buffer.py tests/test_prompt_composer.py tests/test_m2_single_penpal.py -v`
- 前端：`export PATH="/opt/homebrew/bin:$PATH" && cd frontend && npx vitest run src/sonder-v2/ && npm run typecheck`
- 构建与实机：执行 `npm run build:backend` 后在浏览器访问 `http://localhost:8000/` 验收双主角选择（`桑妮薇娅` / `桑尼维亚`）、神秘 App 开场、连发合并回复、半句话等待 60s 困惑回复、实时天气窗景与零外语/合规提示。
