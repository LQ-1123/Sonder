# 睡眠疲倦期、失眠事件与 3D 动作联动设计

## 1. 背景与意图

让 3D AI 笔友的夜间睡眠与叫醒体验更贴近真实人类作息：刚被吵醒时会伸懒腰并进入短暂的 **1 分钟疲倦期**；如果 1 分钟内没有聊热，TA 会犯困重新睡回去，需要再次唤醒并累计当晚唤醒次数；如果一晚上被反复吵醒超过阈值，聊天意愿会明显变低；如果在固定 1 分钟窗口内连续聊满 **5 轮以上**，TA 就会彻底清醒「睡不着了」，改为 **30 分钟无人理**才重新入睡，并持久化记录该事件。同时，每个睡眠子状态都与 3D 角色的肢体动作、表情和口型精准联动。

## 2. 目标、非目标与反目标

### 目标
- **服务端统一的两阶段唤醒状态机**：`fatigued`（从最近一次唤醒时刻起固定 60 秒窗口）→ `insomnia`（30 分钟无互动自动重睡，以本次睡眠时段自然结束为最终上限）。
- **当晚唤醒计次与低意愿**：按单次睡眠时段 `(owner, friend_id, sleep_start)` 累计 `wake_events` 次数；超过阈值（默认 `> 2` 次，即第 3 次起）触发 `low_willingness = true`，持续到本次睡眠时段结束（自然醒来后清零）。
- **软性降低聊天意愿**：通过用户隔离的关系情绪表 `persona_user_emotion` 下调 `energy` / `social_battery` 并略微上调 `stress`，同时在受保护的 `[Wake event]` 提示词中注入低意愿语气指导（回复明显变短、敷衍、不主动追问、可轻催用户去睡），不卡死或拒绝正常对话。
- **失眠事件记录**：在 60 秒窗口内完成 `>= 5` 轮用户对话时立即切入 `insomnia`，幂等写入 `sleep_insomnia_events`；若确认该笔友为 `user_penpals` 中的独占笔友，同时幂等写入一条 `completed` 的 `persona_events`，并注入当晚提示词，以便次日日常对话和记忆也能自然提起昨晚失眠。
- **前端精准到点同步**：根据服务端返回的 `wake_until` 挂载一次性定时器，到点立即刷新睡眠状态，消除 20 秒轮询延迟。
- **纯程序化 3D 动作联动**（沿用现有防穿模骨骼标定体系）：
  - **被唤醒（`woken`，约 3.6 秒）**：**伸懒腰**（双臂上举外展、挺胸轻仰头、微眯眼，不再抬手拿手机）。
  - **疲倦期 / 聊天意愿变低（`drowsy`）**：**打哈欠**（张嘴口型 `aa`/`oh` + 闭眼 + 微仰头 + 右手虚掩嘴侧防穿脸）与 **头一点一点的**（缓慢垂头、眼皮渐合 → 突然小幅抽动抬头回神）。
  - **睡不着（`insomnia`）**：**回归常态**（恢复正常坐姿待机轮换）。

### 非目标
- 不引入 `.vrma` / `.fbx` 外部关键帧动画文件或 `@pixiv/three-vrm-animation` 加载管线。
- 低意愿状态下不增加人为延迟、不拒绝/拦截用户的正常对话。
- 绝不修改公共表 `personas.emotion_state`（严格遵守多用户情绪隔离）。
- 不改动白天作息排班、自然醒来流程与睡眠排队合批机制（`sleep_chat_queue` / `sleep_chat_batches`）。

### 反目标
- 禁止仅靠前端本地计时模拟 1 分钟疲倦期（刷新或换端会绕过重新唤醒与计次）。
- 禁止新动作在 4 个内置 VRM（`vita`、`male_casual`、`shino`、`victoria`）或自定义模型上穿桌、穿椅背或穿脸。
- 禁止污染 `wake_events` 唤醒计次，或破坏 `request_id` 幂等、`retry_event_id` 重试、`wake_and_call` 以及好友/账号注销级联清理。
- 禁止在低意愿或起床气提示词中出现辱骂、攻击、道德绑架或表达情感依赖/索取关心。

## 3. 约束条件

- **向后兼容与幂等迁移**：SQLite 变更必须全增量、幂等、兼容老库——先用 `PRAGMA table_info` 检查列后再 `ALTER TABLE ADD COLUMN`；新表使用 `CREATE TABLE IF NOT EXISTS`；同步更新 `sleep_chat_friend_cleanup`（`AFTER DELETE ON friends`）与 `*_live_friend`（`BEFORE INSERT`）触发器。
- **开关兼容**：保持 `SE_SLEEP_CHAT_ENABLED=0` 关闭睡眠拦截的现有语义不变。
- **可复现与安全边界**：`seatedChoreography.ts` 继续使用确定性伪随机（Mulberry32），所有输出角度必须有限且有安全上下界。

## 4. 架构方案对比与选定

| 方案 | 概要 | 取舍 | 结论 |
|---|---|---|---|
| **方案 A：现有表增量扩展 + 前端精准定时器 + 纯程序化 3D 动作** | 在 `sleep_chat_wakes` 增量加列、新增 `sleep_insomnia_events`；低意愿写 `persona_user_emotion`，独占笔友失眠写 `persona_events`；前端按 `wake_until` 挂定时器；复用离线网格搜索标定实现伸懒腰、打哈欠与点头。 | 服务端单一真源，跨端/刷新/语音通话全一致；零外部资产体积；兼容老库与全部自定义 VRM。需要更新旧测试里“默认醒 30 分钟”的断言。 | **已选定** |
| **方案 B：新建独立会话表 + 引入 `.vrma` 动画** | 另建 `sleep_wake_sessions` 表；引入 `@pixiv/three-vrm-animation` 播放关键帧动画。 | 关键帧表现力上限更高，但仓库无 `.vrma` 资产和管线，外部坐姿极易穿桌/椅背；双表维护同一睡眠租约易产生状态漂移。 | 未采纳 |
| **方案 C：仅前端本地计时模拟** | 后端不动，前端本地算 1 分钟疲倦期。 | 刷新/切换标签页即丢失状态，服务端依然放行消息而不要求重新唤醒，违背核心语义。 | 已排除 |

## 5. 详细设计

### 5.1 后端数据模型（`backend/app/v3/sleep_chat.py`）

1. **`sleep_chat_wakes` 增量新增列**（`PRAGMA table_info` 自动迁移）：
   - `wake_started REAL NOT NULL DEFAULT 0`：最近一次唤醒的 UTC 时间戳，用于计算固定 60 秒窗口。
   - `phase TEXT NOT NULL DEFAULT 'fatigued'`：当前唤醒子阶段，取值 `'fatigued'` | `'insomnia'`。
   - `window_turns INTEGER NOT NULL DEFAULT 0`：本次唤醒 60 秒窗口内累计的用户对话轮数。
   - `insomnia_at REAL NOT NULL DEFAULT 0`：进入 `insomnia`（睡不着）状态的 UTC 时间戳。
   - `active_wake_event_id TEXT NOT NULL DEFAULT ''`：关联的本次 `wake_events.id`。
   - **老数据兼容**：读取旧行时若 `wake_started <= 0`，回退取 `started`（若仍 `<= 0` 则取 `touched`）；若 `phase` 为空，按 `'fatigued'` 处理。

2. **新增表 `sleep_insomnia_events`**：
   - 字段：
     - `id TEXT PRIMARY KEY`（`sie_` 前缀）
     - `user_id TEXT NOT NULL`
     - `persona_id TEXT NOT NULL DEFAULT ''`
     - `friend_id TEXT NOT NULL`
     - `sleep_start TEXT NOT NULL`
     - `wake_event_id TEXT NOT NULL DEFAULT ''`
     - `created_at TEXT NOT NULL`
     - `timezone TEXT NOT NULL`
     - `local_time TEXT NOT NULL`
     - `turns_in_window INTEGER NOT NULL DEFAULT 5`
     - `summary TEXT NOT NULL DEFAULT ''`
   - 索引：
     - `idx_sleep_insomnia_owner(user_id, friend_id, sleep_start)`
     - 唯一索引 `idx_sleep_insomnia_unique(user_id, friend_id, sleep_start, wake_event_id)`（确保同一次唤醒最多落库一条失眠事件）。
   - 触发器：
     - 将 `DELETE FROM sleep_insomnia_events WHERE friend_id=OLD.id;` 纳入 `sleep_chat_friend_cleanup`（重建触发器时同时保留 `sleep_chat_queue`、`sleep_chat_batches`、`sleep_chat_wakes`、`wake_events`）。
     - 为 `sleep_insomnia_events` 增加 `sleep_insomnia_events_live_friend`（`BEFORE INSERT` 校验 `friends` 中存在 `id=NEW.friend_id AND owner_user_id=NEW.user_id`）。

### 5.2 可配置阈值（环境变量，带默认值）

| 环境变量 | 默认值 | 含义 |
|---|---|---|
| `SE_WAKE_FATIGUE_SECONDS` | `60` | 疲倦期固定窗口长度（秒） |
| `SE_WAKE_INSOMNIA_TURNS` | `5` | 窗口内触发「睡不着」所需的最少对话轮数 |
| `SE_WAKE_INSOMNIA_IDLE_SECONDS` | `1800` | 进入「睡不着」后的无互动重睡阈值（30 分钟） |
| `SE_WAKE_LOW_WILLINGNESS_THRESHOLD` | `2` | 单次睡眠时段唤醒次数超过此值触发低意愿（即第 3 次起） |

### 5.3 状态机流转规则

涉及模块：`backend/app/v3/sleep_chat.py`、`backend/app/v2/chat_service.py`、`backend/app/v3/calls.py`。

1. **被唤醒（`record_wake_event`）**：
   - 校验当前处于 `sleep` 日程块且 `state == 'waiting_sleep'`，否则不写事件并返回 `woken: False`。
   - 写入 `wake_events`（保持现有 `request_id` 幂等与 `retry_event_id` 逻辑不变）。
   - UPSERT `sleep_chat_wakes`：保留同一 `sleep_start` 首次唤醒的 `started`，更新 `wake_started = now_ts`、`touched = now_ts`、`phase = 'fatigued'`、`window_turns = 0`、`insomnia_at = 0`、`active_wake_event_id = event_id`。
   - 统计该 `(owner, friend_id, sleep_start)` 下的 `wake_events` 总数 `wake_count`。当 `wake_count > threshold` 时，读取用户×人物私有情绪（`privacy.get_user_persona_emotion`，无记录则回退 `emotion.default_state`），施加低能量/低社交电量惩罚：`energy -0.18`、`social_battery -0.22`、`stress +0.10`，情绪倾向偏 `tired`/`irritated`，写回 `persona_user_emotion`（**绝不触碰 `personas.emotion_state`**）。

2. **对话计轮与切入「睡不着」（`touch(db, friend, *, now=None, count_turn=True)`）**：
   - 调用点：`chat_service.py` 中所有已放行的用户对话入口（流式文本、非流式文本、语音消息、图片消息、`_sleep_turn`），以及 `calls.py` 通话中每轮用户发言。
   - **不计轮边界**：点击「叫醒」按钮自动生成的首条起床气回复（`generate_wake_reply`）与叫醒瞬间补回的睡眠期间离线留言（`drain`）不计入 `window_turns`；幂等重试的重复 `client_message_id` 已在调用 `touch` 前短路，不会重复计轮。
   - **单轮只计一次**：`chat_service.py` 中每个用户消息入口（含图片分支在 `pending()` 为真时进入 `_sleep_turn` 的路径：`chat_service.py:1607` 与 `_sleep_turn:2020`）必须保证同一条用户消息最多调用一次 `touch(..., count_turn=True)`，避免单轮对话被重复计轮。
   - 在 `BEGIN IMMEDIATE` 事务中：
     - 若当前 `phase == 'fatigued'` 且 `now_ts <= wake_started + fatigue_sec`：将 `window_turns += 1`，并更新 `touched = now_ts`。
     - 当 `window_turns >= insomnia_turns`（默认 `5`）时，同一事务内将 `phase = 'insomnia'`、`insomnia_at = now_ts`，并幂等写入 `sleep_insomnia_events`（`summary` 记录当地时间和「连续聊满5轮以上，彻底清醒睡不着了」）。
     - 若 `phase == 'insomnia'`：仅更新 `touched = now_ts`。
   - 失眠写入 `persona_events`：检查 `user_penpals` 表确认 `(uid, persona_id)` 为当前用户独占笔友后，幂等写入一条 `completed` 事件（`event_type='unexpected_event'`、`source_type='sleep_insomnia'`、`dedupe_key=f"sleep_insomnia:{uid}:{pid}:{sleep_start}:{wake_event_id}"`），确保次日正常对话/记忆也能自然提起昨晚失眠。

3. **实时状态判定（`_status_unlocked`）**：
   - **非睡眠时段**：`state='awake'`、`wake_phase='none'`、`wake_count=0`、`low_willingness=False`、`wake_turns=0`、`insomnia_recorded=False`、`next_wake_at=None`、`wake_until=None`。
   - **睡眠时段内**：
     - `wake_count` 为本 `sleep_start` 的 `wake_events` 条数；`low_willingness = wake_count > threshold`（持续到该 `sleep_start` 结束，自然醒来自动清零）。
     - 若无唤醒行：`state='waiting_sleep'`、`wake_phase='none'`。
     - 若 `phase == 'fatigued'`：`until = min(wake_started + fatigue_sec, sleep_end)`（固定 60 秒窗口，**不因单轮对话重置**）；`now < until` 时 `state='awake'`、`wake_phase='fatigued'`，否则 `state='waiting_sleep'`、`wake_phase='none'`。
     - 若 `phase == 'insomnia'`：`until = min(touched + insomnia_idle_sec, sleep_end)`（30 分钟无互动才重睡，移除原 2 小时硬上限，以睡眠时段自然结束为最终上限）；`now < until` 时 `state='awake'`、`wake_phase='insomnia'`，否则 `state='waiting_sleep'`、`wake_phase='none'`。

4. **语音通话犯困挂断规则（`backend/app/v3/calls.py`、`frontend/src/w4/v3/callSession.ts`）**：
   - 仅在睡眠时段被唤醒进入 `fatigued` 的通话中生效（白天自然清醒时的通话不受影响）。
   - `call_stream` 内监测当前唤醒的 60 秒疲倦窗口截止时间 `wake_until`：若到达 `wake_until` 时状态已回落为 `waiting_sleep` 且本通电话内用户**一句话都没说**（`len(runtime.seen_turns) == 0`），服务端主动调用 `finish_call(..., reason="fell_asleep")` 结束通话，向客户端发送 `{"type": "ended", "reason": "fell_asleep", "message": "对方太困，迷迷糊糊睡着挂断了电话"}` 并关闭 WebSocket（code `1000`）。
   - 若用户在 60 秒内已开口说话（`len(runtime.seen_turns) >= 1`），通话进行中**不会**强行掐断；每轮发言照常计轮（60 秒内满 5 轮则照常晋级 `insomnia`），挂断后若未晋级失眠则按状态机自然回到 `waiting_sleep`。

### 5.4 接口契约与提示词注入

1. **接口增量字段**（`GET /api/v2/friends/{id}/status` 与 `POST /api/v2/friends/{id}/wake`）：
   - 保留原有字段：`state`、`next_wake_at`、`wake_until`、`sleep_start`。
   - 增量返回：`wake_phase`（`'none' | 'fatigued' | 'insomnia'`）、`wake_count`、`low_willingness`、`wake_turns`、`insomnia_turns_target`、`wake_started_at`、`insomnia_recorded`。

2. **`[Wake event]` 提示词上下文**（`sleep_chat.wake_prompt_context` 与 `prompt_composer._build_wake_event`，文字与通话均覆盖）：
   - `fatigued`：提示极度困倦、眼皮打架、回应简短迷糊，如果没聊热随时会睡回去。
   - `insomnia`：提示已被连续聊精神、现在彻底睡不着了（注入 `insomnia_local_time`），对话中可自然流露睡意全无。
   - `low_willingness`：提示今晚已被吵醒太多次、聊天意愿明显降低——回复简短敷衍、不主动拓展或追问、可轻声表达想回去睡觉；保留原有安全边界（不辱骂、不攻击、不道德绑架、不表达情感依赖或索取关心）。

### 5.5 前端状态同步与 3D 动作映射

涉及文件：`frontend/src/w4/v3/clientApi.ts`、`frontend/src/sonder-v2/api.ts`、`frontend/src/sonder-v2/ChatWorkspace.tsx`、`frontend/src/sonder-v2/App.tsx`、`frontend/src/sonder-v2/PanoramicHud.tsx`。

1. **类型与透传**：`SleepState` 增量扩展上述可选字段，`wakePenpal` 完整透传。
2. **精准倒计时**：`ChatWorkspace.tsx` 在保留 20 秒轮询与每轮发完后 `refreshSleep()` 的基础上，当 `sleepState.state === 'awake'` 且 `sleepState.wake_until` 有效时，挂载一个精确到 `wake_until + 350ms` 的一次性 `setTimeout` 立即拉取最新状态，确保 60 秒疲倦期或 30 分钟失眠期一到点立刻切回入睡。
3. **`App.tsx` 情绪与动作优先级**：
   - `handleWoken` 触发 `wokenUntil = Date.now() + 3600`（3.6 秒伸懒腰过渡）。
   - 在 `fatigued` 或 `low_willingness` 状态下，回合结束后不触发 `glanceSmileUntil` 开心微笑，避免冲淡犯困感。
   - `vrmMood` 判定顺序：
     1. `speaking || callSpeaking` → `"speaking"`
     2. `wokenUntil > nowTs` → `"woken"`（约 3.6 秒伸懒腰）
     3. `texting || previewTexting || callThinking` → `"texting"`
     4. `isSleeping && !isCallFullScreen` → `pokedUntil > nowTs ? "poked" : "sleeping"`
     5. `pokedUntil > nowTs` → `"poked"`
     6. `wake_phase === "fatigued"` → `"drowsy"`
     7. `wake_phase === "insomnia"` → `thinking ? "thinking" : "idle"`（**回归常态**；即使当晚已超唤醒阈值触发 `low_willingness`，聊到睡不着后 3D 动作仍按约定回归常态，仅对话语气保持低意愿/吐槽睡不着）
     8. `low_willingness` → `"drowsy"`
     9. `glanceSmileUntil > nowTs` → `"poked"`
     10. `thinking` → `"thinking"`
     11. 默认 → `"idle"`
4. **`PanoramicHud.tsx` 活动状态文案**：
   - `wake_phase === "fatigued"`：`犯困中 · 随时可能睡回去`
   - `low_willingness`（且非失眠）：`被吵醒太多次，有点不想聊`
   - `wake_phase === "insomnia"`：`彻底聊精神了，现在睡不着`
5. **语音通话犯困挂断前端联动（`callSession.ts`、`App.tsx`）**：
   - 当 WebSocket 收到 `type: "ended"` 且 `reason === "fell_asleep"` 时，干净关闭通话浮层，通过简短提示（如 `pokeCaption` / 聊天提示）告知用户「对方太困睡着挂断了」，并立即触发 `refreshSleep()`，让 3D 笔友直接切换回 `desk_nap` 入睡动作。

### 5.6 3D 动作编排与防穿模标定

涉及文件：`frontend/src/sonder-v2/vrm/types.ts`、`frontend/src/sonder-v2/vrm/seatedChoreography.ts`、`frontend/src/sonder-v2/vrm/VrmCanvas.tsx`。

1. **类型扩展**：
   - `VrmMoodState` 新增 `"drowsy"`。
   - `SeatedPostureId` 新增 `"wake_stretch"` 与 `"yawn_cover"`。

2. **离线网格搜索标定（`VrmCanvas.tsx`）**：
   - `leftWakeStretch` / `rightWakeStretch`：目标双手抬至头侧上方舒展（`±0.26, headWorld.y + 0.16, headWorld.z + 0.04`），`headClearance >= 0.16`，手指微张（curl `0.14`）。
   - `rightYawnCover`：右手轻抬虚掩口部侧下方（`headWorld.x - 0.055, headWorld.y - 0.045, headWorld.z + 0.105`），严格 `headClearance >= 0.095` 防穿脸/眼镜，左手保持 `desk_relaxed`。
   - **修正 `wantPhone`**：由 `(texting || woken)` 改为仅 `texting`，避免 `woken` 伸懒腰时把手机举起来。

3. **动作编排（`seatedChoreography.ts`）**：
   - **`woken` → 伸懒腰**：持续约 3.5 秒的平滑包络（抬起 → 顶点微晃伸展 → 呼气回落），叠加胸脊微后挺（`spinePitch -0.08`、`chestPitch -0.07`）、轻仰头（`headPitch -0.09`）、舒展闭眼（`stretchBlink` 峰值 `0.82`）与轻呼气口型（`yawnOh ~0.18`）。
   - **`drowsy` → 打哈欠 + 头一点一点的**：
     - **头一点一点的（Nod-Off）**：非打哈欠期间循环（周期 `4.2–6.0s`），前 72% 缓慢垂头（`headPitch +0.04 -> +0.26`）+ 眼皮渐重（`drowsyBlink 0.15 -> 0.78`）+ 轻微歪头与前倾；随后约 12% 突然小幅抽动抬头回神（`headPitch -> +0.02`、`drowsyBlink -> 0.05`）；最后短暂停顿进入下一周期。
     - **打哈欠（Yawn）**：进入 `drowsy` 后 `2.5–5.0s` 触发第一次（确保在 60 秒疲倦期内必能看到），之后每 `9.0–15.0s` 触发一次，单次持续 `3.2s`；激活期间暂停点头、平滑过渡至 `yawn_cover`，驱动 `yawnAa`（峰值 `0.84`）、`yawnOh`（峰值 `0.52`）、`yawnBlink`（峰值 `0.88`）、微仰头与扩胸。
   - **`idle`（含 `insomnia` 回归常态）**：恢复原有坐姿轮换，所有 `yawn*` / `drowsyBlink` 平滑衰减为 0。

4. **表情与口型合并（`VrmCanvas.tsx`）**：
   - `blink` 取 `Math.max(naturalBlink, stretchBlink, drowsyBlink, yawnBlink)`（睡眠态除外）。
   - `aa` / `oh` 分别与 `choreo.yawnAa` / `choreo.yawnOh` 取最大值后再阻尼写入 `vrm.expressionManager`，确保不说话时打哈欠也能张大嘴。
   - `drowsy` 态不叠加默认 `happy`，保留微困的 `relaxed`（约 `0.28`）和轻微 `sad`（约 `0.12`）。

## 6. 留给实现阶段决定的细节

- 各骨骼欧拉角幅度、阻尼系数（lambda）在真实 WebGL 浏览器预览下的细调。
- `PanoramicHud` 状态文案的视觉样式微调。
- 单元测试与集成测试的具体时间戳夹具组织方式。

## 7. 验证标准

- **后端 `pytest`**：
  - 固定 60 秒疲倦期超时重睡（即使期间有 1–4 轮对话也不重置 60 秒窗口）。
  - 第 59 秒内发满 5 轮晋级 `insomnia`；不足 5 轮满 60 秒后仍回到 `waiting_sleep`。
  - 唤醒次数超过阈值触发 `low_willingness`，且仅写入 `persona_user_emotion`（验证 `personas.emotion_state` 未被修改）。
  - 失眠后 30 分钟无互动重睡（并在持续互动时可超过原 2 小时上限直到睡眠时段结束）。
  - `sleep_insomnia_events` 与独占笔友 `persona_events` 幂等落库，非独占笔友不写入公共 `persona_events`。
  - 删除好友时 `sleep_insomnia_events` 等表级联清理且 `BEFORE INSERT` 触发器阻止写入孤儿数据。
  - `[Wake event]` 在 `fatigued` / `insomnia` / `low_willingness` 三态下的提示词差异与安全边界。
  - 语音通话犯困挂断：睡眠中被叫醒发起通话且 60 秒内 0 发言 → 服务端推送 `ended (reason="fell_asleep")` 并关闭通话；若 60 秒内已有发言则不强行挂断。
  - 图片/排队消息单轮不重复计轮。
  - 更新 `test_m4_penpal_wake_and_practice.py` 中依赖旧 30 分钟租约的断言。
- **前端 `vitest`**：
  - `seatedChoreography.test.ts` 验证伸懒腰、打哈欠、头一点一点的、回归常态及所有输出角度有限且有界。
  - `sonderV2.test.tsx` 验证新 `SleepState` 字段解析、`wake_until` 定时刷新与 `vrmMood` 优先级。
- **浏览器可视化检查**：在本地页面确认伸懒腰与打哈欠在内置 VRM 模型上无穿模、口型与闭眼自然流畅。
