# Sonder v2 活人感 3D 陪伴重构计划书

> **文档状态**：已确认（主角命名：女主 桑妮薇娅 / 男主 桑尼维亚）
> **编制日期**：2026-12-30
> **适用范围**：个人本地自用项目（`http://localhost:8000/`），聚焦 100% VRM 路线

---

## 1. 项目愿景与核心定位（Intent & Why）

Sonder 的目标是打造一款个人自用的 **「SillyTavern 酒馆 + 活的 3D VRM 壳子」**：不再是戴着“AI 外国笔友”面具的外语练习工具，而是一个像真实人类一样有分寸、有时间与天气感知、有微信式聊天节奏、且会随着长期相处慢慢懂你的专属 3D 陪伴角色。

### 核心理念
- **双主角统一宇宙（1 男 + 1 女）**：每位主角拥有**固定脸部与固定声线**（类似《瑞克和莫蒂》Roy / 豆包式共同起点），不同用户或不同周目从同一张脸、同一个声音出发，靠独立的发型、穿搭与长期对话，各自养出独一无二的平行关系。
- **100% VRM 路线**：永久放弃 GNM 写实人头拼接方案（历史实验代码与资产已彻底清理），全面基于已验证通过的 VRoid Studio VRM 几何分离与无缝换装架构演进。
- **真实活人感铁律**：
  - 灵魂与记忆**黑盒运行**：像真实的人一样，用户无法手动打开“后台大脑”查看或编辑 Soul Prompt、侧写标签与原始记忆条目；
  - **初见绝不自来熟，也绝不审问**：角色也是第一次认识你，必须从真实的陌生人距离感起步，靠共同撞上的“神秘 App”自然破冰；
  - **纯沉浸活人视角**：不写“AI 生成”出戏提示；当用户试探“你是不是 AI”时，角色像真人被怀疑是机器人一样自然回怼/调侃；
  - **微信式逐条节奏**：不锁输入框，懂中文口语断句，半句话会安静等你 60 秒再自然表达困惑。

---

## 2. 目标、非目标与反目标

### Goals（要达成）
1. **原神式双主角选择 +「神秘 App」初见引导**：取消旧表单捏人，通过 3D 双主角择一 → 神秘 App 试探破冰三拍 → 后台静默定魂，完成零表单 onboarding。
2. **微信式分段消息与 60 秒困惑等待**：每条用户消息独立气泡落库、输入不锁、短停顿聚合、混合语义完整性判断；残缺消息挂起 60 秒等待下文，到期未补发则自然发表困惑。
3. **去外语化与去合规强提示**：移除外语教学/翻译/润色/表达本及公开 AI 合规公告；用户说什么语言，AI 就自然镜像什么语言（中文回中文、英文回英文、混搭回混搭）。
4. **北京时间 + 虚拟街区 + 本地实时天气**：全站时间锁定 `Asia/Shanghai`，界面不显示国家名与国旗；分配温馨虚拟街区；读取用户当地真实天气并同步驱动 3D 窗景光影与 AI 语境。
5. **黑盒侧写、4 级熟稔度约束与长期共演化**：前 2–3 轮静默完成第一印象侧写与隐藏人设底色匹配，熟稔度严格从 Stage 0（陌生人）起步，每 ~8 轮后台异步微调 `soul_adaptation`。
6. **精简手机 App UI + VRM 3 层换装**：右侧手机底部导航收敛为 `对话 / 名片` 两栏；阶段 3 将现有 2 层无缝换装扩为 `固定主角脸 + 独立发型 + 独立穿搭` 3 层架构。

### Non-Goals（不做）
- 不做公开多用户商业化、内容合规弹窗或防沉迷强锁定；
- 不做外语教学、语法批改、润色建议、翻译按钮与表达本；
- 不重新引入 GNM / MakeHuman 或任何写实人头拼接方案；
- 不构建跨设备离线 IM 推送队列或 WebSocket 消息网关（个人本地单窗口使用）。

### Anti-Goals（失败红线）
- 第 1 句就装熟、喊亲昵称呼、假装“早就懂你”；
- 连续问卷/户口本式审问；
- 界面残留“AI 外国笔友 / 对话由 AI 模型生成”等出戏文案，或用户发中文却被强行回英文；
- 发一条消息就锁死输入框，或用户刚发出“我”“那个”“我刚才看到”就强行抢答脑补；
- 前端暴露可查看或编辑 Soul Prompt、侧写 JSON 或原始记忆条目的管理界面。

---

## 3. 核心架构方案选型（Approaches）

最影响底层架构与稳定性的核心分叉是 **「分段消息缓冲 + 语义完整度判断 + 60 秒困惑等待」** 的实现方式。对比三个方案后，已选定 **方案 A**：

| 方案 | 机制简述 | 优点 | 代价 / 取舍 | 结论 |
| :--- | :--- | :--- | :--- | :--- |
| **方案 A：独立气泡先落库 + 服务端混合判定 + 前端驱动计时器** | 用户每发一条立刻调用轻量入库接口写入 SQLite（不触发 LLM）；前端停手 2.2s 后调用判定接口（规则秒判 + 轻量 LLM 边界兜底）；若 `incomplete`，前端挂起 60s 倒计时并联动 3D“看手机等下文”姿态，到期再走流式接口带 `incomplete_timeout` 标志生成困惑回复。 | 气泡真实独立持久化，刷新页面不糊成一条；兼顾中文口语断句准确率与零延迟常见句；无需引入 WebSocket 或服务端并发取消状态机；完美复用现有 NDJSON 流式回复链路。 | 60s 等待中途若直接关闭浏览器标签页，不会在离线状态下主动推送困惑消息（个人本地单窗口使用影响极小；重开页面时只温和恢复未回复状态，不自动刷屏）。 | **已选定** |
| **方案 B：全服务端 `asyncio` 状态机 + 长连接推送** | 前端只负责 POST 气泡，后端在内存维护 2.2s 防抖 + 60s 等待任务，到期主动生成回复并通过 SSE/WebSocket 推给前端。 | 关闭网页后 60s 仍可落库困惑回复，更贴近多端同步商业 IM。 | 需重写现有流式收发链路，并处理“第 59.9s 补发 vs 服务端刚开跑生成”的并发竞态锁，单机自用过度设计。 | 放弃 |
| **方案 C：纯前端内存草稿队列 + 纯正则规则判断** | 不改后端入库接口，前端暂存连发气泡并用正则猜完不完整，凑齐后拼成一条发给旧接口。 | 改动最小、上线最快。 | 中文口语完整度误判率高（该等不等或干等 1 分钟），且刷新后多条气泡合并为一条，失去真微信手感。 | 放弃 |

---

## 4. 六大核心模块详细设计

### 模块 1：双主角选择与「神秘 App」初见引导

**涉及文件**：
- 前端：`frontend/src/sonder-v2/PenpalStudio.tsx`、`frontend/src/sonder-v2/vrm/VrmCanvas.tsx`、`frontend/src/sonder-v2/vrm/phoneMesh.ts`、`frontend/src/sonder-v2/vrm/types.ts`
- 后端：`backend/app/v3/penpal.py`

**设计要点**：
1. **Act 1 · 双主角择一（无表单）**
   - 移除原有“城市/国家/语言/性格/职业/兴趣”创建表单，改为原神式全屏 3D 双主角选择界面：
     - **男主**：固定脸部 + 固定男声（阶段 1–2 暂用内置 `frontend/public/vrm/male_casual.vrm` 占位）；
     - **女主**：固定脸部 + 固定女声（阶段 1–2 暂用内置 `frontend/public/vrm/shino.vrm` 占位）。
   - 支持点击角色预览固定声线，确认后直接平滑进入书桌房间（不出现任何“AI 创建表单”或“锁定警告”）。
   - 预留标准主角资源路径配置，方便后续在 VRoid Studio 捏好正式男女主主模后无缝替换。

2. **Act 2 ·「神秘 App」初见破冰三拍**
   - 镜头推进到书桌房间，3D 角色原本安静坐着，随后低头/微倾看向桌上的手机（`phoneMesh.ts`），神情略带疑惑与好奇；右侧手机壳弹出第 1 条消息。
   - **第 1 拍（真实试探 · 0% 自来熟）**：
     > “……你好？有点奇怪，我手机桌面上刚才突然多出来这个 App，找不到卸载，点进来也只有这一个聊天窗口。试着发一句看看，对面真的有人吗？”
     - 借助《你的名字》/《女神异闻录》式的“共同悬念三角媒介”，同时解决“为什么聊起来”“为什么不能自来熟”“为什么不能像审问”“右边为什么是一个手机 App”四个问题。
     - 用户第一反应会自然暴露社交边界与温度：**脑洞入戏型 / 理性防骗型 / 随性吐槽型 / 高冷省字型**。
   - **第 2 拍（镜像温度 + 北京时间/实时天气奇妙核对）**：
     - 严格对齐用户回复的长度、语气与边界感（你警惕它就一起排查，你省字它就收短回复）；
     - 顺势用北京时间与本地实时天气做自然核对（**禁止提及现实城市或国家名**）：
       > 例：“还真是活人……刚才一度以为中病毒了。我看了下时间现在是[晚上七点多]，窗外还[在下着小雨 / 刚黑透]。你那边也是这个点、这种天气吗？如果是的话，这软件连的可能离我还没那么远。”
   - **第 3 拍（悬念落地 · 滑入日常）**：
     - 确认暂时删不掉也没危险后，自然定下称呼并把主动权交还给用户：
       > 例：“行吧，既然删不掉也没什么危险，就先留着看怎么回事好了。总不能一直叫‘对面’，怎么称呼你比较合适？——对了，我刚才突然弹这一条，没打断你原本在忙的事吧？”
   - **纯沉浸活人世界观（已确认选择选项 1）**：
     - 角色默认把自己当作住在另一间屋子里的普通人；
     - 若用户试探“你其实是 AI 吧？”，角色像真人被怀疑是机器人一样自然回怼或调侃（如“哈？你要这么说我还怀疑你是这个流氓软件内置的测试机器人呢”），除非用户极其明确地要求跳出设定。

3. **Act 3 · 后台静默定魂 & 个人重开入口**
   - `backend/app/v3/penpal.py` 新增双主角极速创建接口 `POST /api/v3/penpal/quick-start`（仅接收 `{ gender: "male" | "female", request_id?: string }`，幂等）：
     - 内部固定 `timezone = "Asia/Shanghai"`、`language = "zh"`，不写入 `AI_SYSTEM_NOTICE`，初始化 `companion_souls`（`onboarding_phase = "first_contact"`, `relationship_stage = 0`），并将第 1 拍神秘 App 试探消息直接写入 `messages` 表；
     - 初始默认主角设定（工程默认占位，可随时在常量中替换）：女主暂用名 **「桑妮薇娅」**（`shino.vrm`）、男主暂用名 **「桑尼维亚」**（`male_casual.vrm`）；声线按性别自动从已配置 TTS 池中优选支持中英双语的音色，Act 1 点击试听走按需短句合成，未配置 TTS 时静默展示动作与字幕不报错。
   - 新增个人项目重开接口 `POST /api/v3/penpal/reset`：在单个 `BEGIN IMMEDIATE` 事务中硬删除当前用户的 `user_penpals` 锁定、`companion_souls`、`friends`（级联清理 `messages`、日程、记忆条目与墓碑）及对应私有 `personas` 行，并重置 `user_profiles.fact_sheet` 以便全新初见（**保留**用户账号与 IndexedDB 中手动导入的 `.vrm` 模型文件，仅清理旧 `friend_id` 的外观绑定）。前端仅在手机 `名片` 页底部角落放一个低存在感的「重新初见」按钮与二次确认弹窗。

---

### 模块 2：微信式分段消息聚合 + 语义完整性判断 + 60 秒困惑等待（方案 A）

**涉及文件**：
- 后端：新增 `backend/app/v3/message_buffer.py`；修改 `backend/app/v2/router.py`、`backend/app/v2/chat_service.py`、`backend/app/main.py`
- 前端：修改 `frontend/src/sonder-v2/ChatWorkspace.tsx`、`frontend/src/sonder-v2/api.ts`

**数据契约与接口**：
1. **`POST /api/v3/chat/{friend_id}/enqueue`（独立气泡入库）**
   - 请求体：`{ "text": string, "client_message_id": string }`
   - 行为：按 `client_message_id` 幂等，立刻将单条 `sender="user"` 文本气泡写入 `messages` 表，**不触发 LLM 回复**，立即返回公开消息对象（与现有 `_message_public` 格式一致）。
   - **未回复缓冲集合定义**：查询该 `friend_id` 中 `sender='user'` 且 `rowid > 最新一条非 system 的 sender='friend' 消息 rowid`（且未被本轮已回复游标覆盖）的全部文本气泡，按 `rowid ASC` 排序即为 `pending_messages`。
2. **`POST /api/v3/chat/{friend_id}/evaluate-buffer`（混合语义完整性判定）**
   - 输入：可选 `{ "message_ids": string[] }`（为空时默认读取服务端全部 `pending_messages`）。
   - **Layer 1：零延迟规则秒判（`judge="rule"`）**
     - **明确残片 → `incomplete`**：
       - 单字人称/指示词：`我`、`你`、`他`、`她`、`它`、`这`、`那`、`咱`；
       - 典型悬空开头/连接词（单独出现或结尾悬空）：`那个`、`就是`、`其实`、`等下`、`等一下`、`话说`、`我跟你说`、`告诉你`、`因为`、`但是`、`不过`、`如果`、`虽然`、`所以`、`而且`、`然后`、`顺便`、`比如`；
       - 以未闭合标点结尾：`、`、`，`、`,`、`：`、`:`、`——`、`—`、`…`（单发悬空时）或未闭合引号/括号；
       - 明显动词宾语缺失短语（如“我刚才看到”“我想问你个”）。
     - **明确完整 → `complete`**：
       - 常见独立社交短应答：`你好`、`嗨`、`哈喽`、`在吗`、`在`、`嗯`、`嗯嗯`、`哦`、`好`、`好的`、`行`、`可以`、`哈哈`、`哈哈哈`、`没事`、`没关系`、`晚安`、`早安`、`谢谢`、`谢了`、`对`、`对的`、`是的`、`不是`、`没有`、`知道`、`知道了`、`再见`、`拜拜`；
       - 合并后含完整主谓/疑问/感叹且不以悬空标点结尾的句子。
     - **防无限挂起上限**：未回复气泡数 `>= 6` 或合并字符数 `>= 60` 且不以悬空标点结尾时，直接判 `complete`。
   - **Layer 2：轻量 LLM 边界兜底（`judge="llm"` / 超时回退 `"fallback"`）**
     - 仅在 Layer 1 无法高置信秒判时调用（如“刚才路上”“今天有点”“喜欢你”等高度依赖语境的口语短句）；
     - 输入仅包含：**最近 1 条 AI 消息**（用来理解省略主语的简短答复）+ **合并后的 `pending_messages`**；
     - 输出严格 JSON：`{"status": "complete" | "incomplete", "reason": "short"}`，`max_tokens <= 40`，超时 `2.5s`（超时或解析失败安全回退 `complete`）。
   - 返回：`{ "status": "complete" | "incomplete", "pending_ids": string[], "combined_text": string, "wait_seconds": 60, "judge": "rule" | "llm" | "fallback" }`。
3. **合并缓冲流式回复（扩展现有 `POST /api/v2/chat/{friend_id}/text/stream` 或新增 `POST /api/v3/chat/{friend_id}/reply/stream`）**
   - 推荐新增 `POST /api/v3/chat/{friend_id}/reply/stream`（避免破坏现有兼容测试与旧调用方），请求体：
     ```json
     {
       "buffered_message_ids": ["msg_1", "msg_2", "msg_3"],
       "mode": "normal",
       "client_reply_id": "uuid"
     }
     ```
   - `mode = "normal"`：按 `buffered_message_ids` 取出已落库气泡，合并成整句用户语义交给 `chat_service` 生成 NDJSON 流式回复，**不再重复插入用户消息行**，AI 回复落库后自然推进“最新 friend rowid”边界；**一次合并回复固定计为 1 轮对话（`total_turns + 1`）**，而非按用户连发气泡条数计。
   - `mode = "incomplete_timeout"`：在 prompt 中注入一次性本轮指令，指示角色结合当前熟稔度对未说完的残缺消息自然发表困惑（初见期：“……嗯？你刚才那句好像只发了一半，是被什么事打断了吗？”；熟人期：“你这说一半吊人胃口呢，后面呢？”）。此类困惑回复**不计入** `total_turns` / `adapted_turn_count`，且**跳过** `run_initial_profiling`、`run_soul_adaptation` 与 `memory.after_turn` 记忆提炼，防止残缺半句污染侧写或提前结束初见。
4. **语音与图片消息规则**：
   - 语音转写完成或发送图片默认视为完整事件，若有前面尚未回复的文字缓冲，一并合并触发回复。

**前端状态机（`ChatWorkspace.tsx`）**：
```
idle
  └─ 用户发送一条消息 → 立刻乐观上屏 + 调 enqueue(不锁输入框) → burst_debouncing (2.2s)
burst_debouncing
  ├─ 2.2s 内又发新消息 → 立刻上屏 + enqueue → 重置 2.2s 计时器
  └─ 2.2s 到期 → evaluating (调 evaluate-buffer)
evaluating
  ├─ status == "complete" → replying (流式输出 reply/stream)
  └─ status == "incomplete" → waiting_more (60s 计时器，3D 角色切“看手机等下文”姿态)
waiting_more
  ├─ 60s 内用户发新消息 → 取消 60s 计时器 → burst_debouncing (2.2s)
  └─ 60s 到期无新消息 → replying (mode = "incomplete_timeout")
replying
  ├─ 流式期间用户又发新消息 → 照常上屏 + enqueue，置 hasQueuedWhileReplying = true
  └─ 流式结束 → 若 hasQueuedWhileReplying 为真，立即进入 burst_debouncing，否则回 idle
```
- 页面重开时，若存在历史未回复用户气泡，**不自动弹出困惑刷屏**，而是静默保持显示并在用户下次发送时自然衔接，避免打扰。

---

### 模块 3：去外语化、去合规化、北京时间 + 虚拟街区 + 本地实时天气

**涉及文件**：
- 后端：新增 `backend/app/v3/world_weather.py`；修改 `backend/app/v3/prompt_composer.py`、`backend/app/v3/persona_context.py`、`backend/app/v3/accounts.py`、`backend/app/v3/sleep_chat.py`、`backend/app/v3/penpal.py`、`backend/app/main.py`
- 前端：修改 `frontend/src/sonder-v2/ChatWorkspace.tsx`、`frontend/src/sonder-v2/PanoramicHud.tsx`、`frontend/src/sonder-v2/vrm/roomScene.ts`、`frontend/src/sonder-v2/vrm/VrmCanvas.tsx`

**设计要点**：
1. **语言自适应（Auto-Mirror）**：
   - 在 `prompt_composer.py` 的 `language` 与 `global` 模块中移除强制外语教学/纠错语句，默认中文自然对话，并写入核心规则：**“严格镜像用户当前使用的语言（中文→中文、英文→英文、中英夹杂→自然混搭），自然聊天，不要做语言老师。”**
   - 调整 `persona_context.py` 的 `_examples_for_language` 闸门，防止中文语境下误滤或混入英文教学示例；
   - 在活人陪伴模式（存在 `companion_souls` 行 / `reply/stream` 链路）中：**关闭**后台 `suggestion`（润色）与 `review_expressions` 提炼调用以节省延迟与 Token，并**跳过** `quality_engine.py` 对 `wrong_language` 的硬性拒收（防止中英混搭被误判重试）；同时 `stt_stream` 在 `language == "zh"` 时切换为中文优先/自动检测模式（原默认 `"en"`）。
2. **去外语学习与合规强提示**：
   - 停止向新会话写入 `AI_SYSTEM_NOTICE`（“你正在和亲手创建的 AI 外国笔友交流……”）；
   - 柔化 `sleep_chat.py` 在个人模式下的限制：深夜仅体现在角色困意与画面氛围（不锁死输入框阻断聊天）；
   - `ChatWorkspace.tsx` 移除气泡上的 `润色`、`翻译` 按钮与“AI 外国笔友”横幅；`PanoramicHud.tsx` 移除 `AI` 标签、`英语` 标签、国旗与国家名。
3. **北京时间与虚拟街区**：
   - 角色时钟与全站时段统一锁定 `Asia/Shanghai`；
   - 按初见隐性侧写自动分配 4 个温馨虚拟街区之一（无现实国家/城市名）：
     - `白桦街 · 阁楼书屋`（偏安静、细致、慢热）
     - `雨声巷 · 暖灯公寓`（偏温和、松弛、日常）
     - `海风渡口 · 街角小馆`（偏幽默、随性、好奇）
     - `星火工坊 · 顶楼画室`（偏理性、观察、脑洞）
4. **本地实时天气可插拔服务（`GET /api/v3/world/local-weather`）**：
   - **定位解析链**（仅在服务端内部用于查询天气，**绝不向前端展示或向 LLM 泄露真实城市/省份/国家名**）：
     1. 前端可选传入浏览器 GPS `lat` / `lon`（用户拒绝授权则静默跳过）；
     2. 配置 `AMAP_API_KEY` 时调高德 IP 定位；
     3. 免费无 Key IP 定位兜底（2s 超时）；
     4. 离线默认兜底。
   - **天气查询链**（30 分钟内存缓存，按粗粒度格点 / adcode 复用，聊天主链路零外部网络阻塞）：
     1. 配置 `MOJI_APPCODE` → 墨迹天气实况；
     2. 配置 `AMAP_API_KEY` → 高德实况天气；
     3. **免 Key 默认主路径**：Open-Meteo 实时天气 API（WMO 天气码映射为中文条件 + 温度）；
     4. 静态温和兜底（`cloudy` / `clear`）。
   - **标准返回**：
     ```json
     {
       "condition": "clear | cloudy | rain | storm | snow | fog",
       "label_zh": "小雨",
       "temp_c": 16,
       "daylight_phase": "dawn | day | dusk | night",
       "beijing_time": "19:20",
       "source": "moji | amap | open_meteo | fallback"
     }
     ```
   - **双端联动**：
     - 3D 场景（`roomScene.ts` / `VrmCanvas.tsx`）：结合 `daylight_phase` 与 `condition` 调整窗景亮度、色温与轻量天气氛围（如雨天冷灰微暗 + 轻量雨丝粒子，雾天柔化高光）；
     - AI Prompt（`prompt_composer.py` `scenario` 模块）：注入当前北京时间与窗外天气（如“现在是北京时间晚上 19:20，窗外正下着小雨，气温约 16℃；不要提及真实城市或国家名”）。

---

### 模块 4：黑盒灵魂（Soul）、4 级熟稔度硬约束与长期共演化

**涉及文件**：
- 后端：新增 `backend/app/v3/companion_soul.py`；挂接 `backend/app/v2/memory.py`（`after_turn` 旁路）、`backend/app/v3/prompt_composer.py`、`backend/app/v3/chat_service.py`

**数据库表 `companion_souls`（SQLite）**：
- `friend_id TEXT PRIMARY KEY`
- `user_id TEXT NOT NULL`
- `hero_gender TEXT NOT NULL`（`'male' | 'female'`）
- `virtual_neighborhood TEXT NOT NULL`
- `onboarding_phase TEXT NOT NULL`（`'first_contact' | 'profiling' | 'settled'`）
- `relationship_stage INTEGER NOT NULL DEFAULT 0`（`0..3`）
- `archetype_seed_json TEXT NOT NULL`（初见匹配出的隐藏气质底色）
- `user_impression_json TEXT NOT NULL`（隐性用户第一印象侧写：社交边界、节奏偏好、感性/理性、兴趣线索等）
- `soul_adaptation_json TEXT NOT NULL`（动态演化的互动策略：平均字数倾向、幽默度、主动度、共情方式、偏好话题、禁忌雷点）
- `adapted_turn_count INTEGER NOT NULL DEFAULT 0`
- `updated_at TEXT NOT NULL`

**4 级熟稔度硬约束（写入 Prompt 的 `relationship_memory` 层）**：
| 阶段 | 建议轮次区间 | 行为与语气硬约束 |
| :--- | :--- | :--- |
| **Stage 0 · 初见** | 第 1–5 轮 | 礼貌、克制、有分寸感、略带好奇；**严禁**亲昵称呼、自以为懂用户、或强行打探隐私；围绕神秘 App 与眼下共享当下交流。 |
| **Stage 1 · 眼熟** | 约 6–18 轮 | 褪去生硬客套，不再反复问“没打扰吧”；开始自然提及前面聊过的偏好与细节。 |
| **Stage 2 · 熟人/朋友** | 约 19–45 轮 | 逐步展现出契合用户偏好的互动风格（调侃/安静陪伴/共同兴趣），自然分享“自己这边的小事”。 |
| **Stage 3 · 默契陪伴** | 45+ 轮 | 拥有专属默契与自然记忆呼应，语言节奏高度贴合用户长期习惯。 |

**零额外延迟的异步演化链路（与现有 `closeness_level` 关系）**：
- 当存在 `companion_souls` 行时，`relationship_stage` 作为 Prompt 中**唯一的关系阶段数据源**（覆盖旧 `social.closeness_level` 文本，避免新旧指令冲突）；
- **初见定魂（`run_initial_profiling`）**：第 2–3 轮有效合并回复结束后，在后台异步执行一次轻量 LLM 侧写，生成 `user_impression_json`、`archetype_seed_json` 与 `virtual_neighborhood`，把 `onboarding_phase` 切为 `settled`（前端无弹窗、无转场中断）；
- **阶段晋级与长期共演化（`run_soul_adaptation`）**：阶段阈值检查在每轮有效对话结束后轻量执行（零 LLM 耗时，确保 Stage 0→1 在第 6 轮左右及时生效）；LLM 后台共演化 `run_soul_adaptation` 每累积约 **8 轮**有效对话触发一次，根据近期对话摘要渐进微调 `soul_adaptation_json`（绝不突变人格）。
- **黑盒原则**：后端不向前端返回 `archetype_seed_json`、`user_impression_json` 或 `soul_adaptation_json`，前端仅能读取展示在名片里的 `virtual_neighborhood` 与认识天数。

---

### 模块 5：精简真实感手机 UI & 3D 场景 HUD 收敛

**涉及文件**：
- 前端：`frontend/src/sonder-v2/PhoneAppShell.tsx`、`frontend/src/sonder-v2/App.tsx`、`frontend/src/sonder-v2/PenpalDossier.tsx`、`frontend/src/sonder-v2/PanoramicHud.tsx`、`frontend/src/sonder-v2/types.ts`、`frontend/src/sonder-v2/styles.css`

**改动明细**：
- **右侧手机壳底部 Tab Bar**：由 `对话 / 印象 / 表达本 / 档案` 精简为 **2 个 Tab**：
  1. `对话`：真实私聊界面（支持连发气泡、语音、图片、通话、按需朗读）；
  2. `名片`：轻量真人好友名片（3D 头像快照、角色名、虚拟街区、当前天气/状态、已认识天数、简洁生活感简介；移除所有 `印象` 记忆编辑、`表达本`、`AI 外国笔友` 标签；最底部角落放一个低存在感的「重新初见」按钮+二次确认弹窗）。
- **左侧 3D 场景 HUD（`PanoramicHud.tsx`）**：
  - 左上角保留：角色名、虚拟街区、北京时间 + 天气小图标、此刻状态（移除 `AI` 徽章、`英语` 标签、国旗与国家名）；
  - 左下角保留：仅直接作用于 3D 画面与人物的操作（`换装`、`收起手机/看全景`、`重置视角`）。

---

### 模块 6：VRM 3 层模块化换装升级（阶段 3）

**涉及文件**：
- 前端：`frontend/src/sonder-v2/vrm/vrmOutfitSwap.ts`、`frontend/src/sonder-v2/vrm/types.ts`、`frontend/src/sonder-v2/vrm/storage.ts`、`frontend/src/sonder-v2/vrm/VrmCanvas.tsx`、`frontend/src/sonder-v2/vrm/VrmCustomizerPopover.tsx`

**架构演进**：在已验证通过的 2 层无缝换装（Head-Only Base + Full-Body Outfit，0% 穿模、`0.00 mm` 颈径差、`rawHead` 锁定、52 骨骼同步）基础上，拆分为 3 层独立可替换资产：
1. **Layer 1 · 固定主角脸（Hero Face Base）**：仅渲染 `Face.baked` + `Body_00_SKIN prim[3]`（后脑/耳朵），彻底隐藏 `Hair`、`HairBack`、`prim[0..2]` 与 `CLOTH`，锁定专属脸型与固定声线；
2. **Layer 2 · 独立可换发型（Hair VRM）**：加载独立发型 VRM（或从任意 VRoid VRM 中仅显示 `Hair` / `HairBack` 网格），精确锚定在主模 `rawHead` 骨骼并运行独立的头发 `springBoneManager` 物理与发色微调；
3. **Layer 3 · 独立可换穿搭（Outfit VRM）**：沿用现有已验证的完整身体 + 衣物渲染（`prim[0..2]` + `CLOTH`）、52 骨骼同步、严格肤色像素对齐与衣摆物理。

**配套存储与 UI**：
- `storage.ts` 的 IndexedDB 扩展 `${key}::hair` 槽位（与现有 `${key}::outfit` 并列）；
- `VrmCanvas.tsx` 支持 `hairVrm` 与 `outfitVrm` 独立热切换与资源销毁，互不重建房间/书桌/主模；
- `VrmCustomizerPopover.tsx` 分区提供 `发型款式 + 导入发型 .vrm` 与 `穿搭款式 + 导入衣服 .vrm`；
- 附带 **VRoid Studio 自捏男女主主模导出要点**：统一使用 VRoid 默认骨架与 `Body_00_SKIN` 网格拆分、避免非常规头身比缩放，导出标准 VRM 0.x/1.0 即可即插即用。

---

## 5. 三阶段实施路线与验收标准

| 阶段 | 核心交付物 | 关键涉及文件 | 验收标准 |
| :--- | :--- | :--- | :--- |
| **阶段 1：核心体验重塑** | 去外语/合规化、Auto-Mirror 语言、北京时间与虚拟街区、可插拔本地实时天气服务、双主角“神秘 App”初见引导与个人重开、微信式分段消息（`enqueue` + 混合判定 + 60s 等待 + 困惑回复） | `backend/app/v3/{world_weather,message_buffer,penpal,prompt_composer,persona_context,sleep_chat,accounts}.py`、`backend/app/v2/{router,chat_service}.py`、`backend/app/main.py`、`frontend/src/sonder-v2/{PenpalStudio,ChatWorkspace,PanoramicHud,api,types}.tsx`、`frontend/src/sonder-v2/vrm/{roomScene,VrmCanvas}.tsx` | 1. 新手无表单选择男/女进入房间，收到第 1 条“神秘 App”试探消息（无 AI/外语/自来熟提示）；<br>2. 连发“我”→“喜欢”→“你”，3 条气泡独立入库并合并为 1 次自然回复；<br>3. 单发“我”或“我刚才看到”，不抢答、挂起等待并切换 3D 看手机姿态；满 60s（测试可调短）无新消息时自然发表困惑；<br>4. 实时天气接口返回标准化结果驱动窗景与对话语境（无真实城市/国家名）；<br>5. 中文回中文、英文回英文。 |
| **阶段 2：黑盒活人灵魂与 UI 精简** | `companion_souls` 表、4 级熟稔度硬约束、第 2–3 轮静默初见侧写、每 ~8 轮异步 `soul_adaptation` 共演化、右侧手机精简为 `对话 / 名片`（隐藏表达本与原始记忆编辑，角落保留「重新初见」） | `backend/app/v3/{companion_soul,prompt_composer}.py`、`backend/app/v2/memory.py`、`frontend/src/sonder-v2/{PhoneAppShell,App,PenpalDossier,styles}.*` | 1. 对话前 5 轮严格保持克制初见分寸，随轮次增多自然演化；<br>2. 聊天响应耗时零增加（侧写与共演化全部后台异步）；<br>3. 手机端无 `表达本`、`印象` 编辑器及任何 Soul/侧写 JSON 暴露；<br>4. 「重新初见」可干净清空状态重走双主角引导。 |
| **阶段 3：VRM 3 层换装升级** | `Fixed Hero Face + Swappable Hair VRM + Swappable Body/Outfit VRM` 3 层热切换与 IndexedDB 独立槽位、自定义发型/穿搭导入 UI | `frontend/src/sonder-v2/vrm/{vrmOutfitSwap,types,storage,VrmCanvas,VrmCustomizerPopover}.*` | 1. 固定主角脸切换任意发型与穿搭均无穿模、颈缝对齐、肤色一致；<br>2. 发型与衣摆物理独立自然，热切换不重建场景且无 WebGL 内存泄漏；<br>3. `vitest` 单测、`tsc --noEmit` 与浏览器实机回归全通过。 |

---

## 6. 留给实施阶段的默认参数约定（Calls Made）

以下默认值由工程侧预设，方便开干时直接落地，用户可随时调整：
1. **分段消息节奏**：连发防抖 `BURST_DEBOUNCE_MS = 2200`（2.2 秒）、残缺等待 `INCOMPLETE_WAIT_MS = 60_000`（60 秒）、混合判定轻量 LLM 超时 `2.5s`（超时自动回退 `complete`）。
2. **后台共演化频率**：初见定魂在第 2–3 轮有效用户回复后触发；长期 `soul_adaptation` 每累积 `8` 轮有效对话触发一次；熟稔度默认参考阈值 `Stage 0 (1–5) / Stage 1 (6–18) / Stage 2 (19–45) / Stage 3 (45+)`。
3. **天气数据源零配置开箱可用**：`MOJI_APPCODE` 与 `AMAP_API_KEY` 均为可选环境变量；未配置时自动无缝走免费免 Key IP 定位 + Open-Meteo（30 分钟缓存），并支持浏览器主动授权 GPS 提升精度。
4. **主角初期占位模型**：阶段 1–2 暂用内置 `shino.vrm`（女）与 `male_casual.vrm`（男）占位；阶段 3 就绪后可直接替换为自捏 VRoid Studio 男女主主模。
5. **个人模式开关与兼容策略**：`POST /api/v3/chat/{friend_id}/reply/stream` 作为新入口独立提供，避免破坏已有旧接口与既有单测；历史迁移的旧笔友若无 `companion_souls` 行，首次访问时静默补建默认行（不丢失聊天记录）。
6. **主角占位命名与 TTS 降级**：女主暂定默认名「桑妮薇娅」、男主暂定默认名「桑尼维亚」（均为集中常量，随时可改）；Act 1 试听走按需 TTS 合成，未配置 TTS 时仅播角色动作与字幕不报错。
7. **关系计数与旁路洁净度**：多条连发合并后的 1 次 AI 正常回复计为 1 轮；`incomplete_timeout` 困惑回复不计轮次、不触发侧写与记忆提炼；活人陪伴模式下关闭后台 `suggestion`/`review_expressions` 并绕过 `wrong_language` 硬拒收。
8. **重开清理范围**：「重新初见」清理数据库中的笔友/会话/灵魂/记忆并重置 `user_profiles.fact_sheet`，但保留用户账号与 IndexedDB 中手动导入的 `.vrm` 模型资产。
