# 3D 真实书房接地、桌面道具、每日变奏日程与动作编排设计

> **文档状态**：待确认
> **编制日期**：2026-12-31
> **适用范围**：Sonder v2 活人陪伴模式（`is_living_companion`），`frontend/src/sonder-v2/` 与 `backend/app/v3/`

---

## 1. 背景与意图

当前版本的 3D 书桌房间与待机状态存在三个明显影响「活人感」与真实感的短板：

1. **书桌漂浮失真**：[roomScene.ts](file:///Users/sunyulin/Documents/Sonder/frontend/src/sonder-v2/vrm/roomScene.ts) 将角色与核桃木书桌放在半径 `18m` 的 360° 全景贴图球（`room_*.jpg`）中，场景里只有透明阴影接收面与一个大圆盘接触 AO，缺乏真实 3D 地板/墙体透视和逐腿接触阴影，斜视或拖动视角时桌椅显得悬空，且背景图中自带弯曲地板与另一张书桌，容易穿帮。
2. **桌面道具单一、待机像发呆**：[deskProps.ts](file:///Users/sunyulin/Documents/Sonder/frontend/src/sonder-v2/vrm/deskProps.ts) 仅包含咖啡杯、打开的笔记本与笔、平放手机；[seatedChoreography.ts](file:///Users/sunyulin/Documents/Sonder/frontend/src/sonder-v2/vrm/seatedChoreography.ts) 仅在 `desk_relaxed` / `chin_rest` / `lean_back` 三种静态坐姿间轮换，缺少“角色自己正在做事”的手持道具互动。
3. **日程与对话脱节、缺乏每日变化**：[prompt_composer.py](file:///Users/sunyulin/Documents/Sonder/backend/app/v3/prompt_composer.py) 在活人陪伴模式下只注入北京时间和天气，没有把当前日程与正在做的事写进对话上下文；[daily_schedules.py](file:///Users/sunyulin/Documents/Sonder/backend/app/v3/daily_schedules.py) 的模板标题过于宽泛且每天固定重复，缺少能驱动 3D 动作的结构化活动字段。

本次设计通过**自建真实 3D 书房建筑壳 + 6 组常驻实体道具 + 双层 3D 动作编排 + 每日不重复的结构化日程 + 实时状态/Prompt 闭环**，让角色真正“坐在自己的屋子里、每天按不重样的节奏过日子、并清楚知道自己此刻手头正在干什么”。

---

## 2. 目标、非目标与反目标

### 目标（Goals）
- **彻底消除漂浮感**：以真实 3D 书房建筑壳（木地板、编织地毯、墙面、踢脚线、内凹大木窗与薄纱帘、书架/绿植/暖光台灯/挂画、窗外独立昼夜天空与雨雪粒子）替换全景贴图球，为书桌 4 条腿与椅子 4 条腿逐一铺设接触 AO 并配合 PCF 软阴影。保留 `room_*.jpg` 仅作为隐藏的 PMREM 环境反射贴图，维持金属与陶瓷质感。
- **6 组常驻不重叠桌面道具**：书桌扩展至 `1.32m × 0.58m`，常驻摆放**纸笔/素描本+笔筒、可开合轻薄电脑、复古双摇杆掌机、精装书+小书堆、陶瓷茶壶+茶杯+杯垫、现有平放钛金属手机**。
- **双层 3D 待机动作体系（纯程序化 IK 标定 + 平滑混合）**：
  - **长时段主活动（绑定每日日程）**：`laptop`（敲电脑/浏览）、`drawing`（右手握笔在素描本运笔、左手扶纸）、`gaming`（双手捧掌机拇指操作）、`reading`（双手托书阅读 + 周期翻页）、`sleep`（夜间趴桌小憩）；
  - **短时穿插微动作（绝不占长日程块）**：`tea`（16–22 秒，暂停主活动 → 端杯喝茶 → 放回杯垫 → 继续）、`relaxing`（12–18 秒，后靠伸展/望窗放空 → 继续）；
  - 与聊天、拿手机、语音通话、被戳、叫醒、犯困严格按优先级打断并无缝恢复（手头道具自然归位）。
- **每日不重复的结构化日程编排**：白天日程块附带结构化 `activity` 字段；AI 规划（`schedule_planner.py`）与无 LLM 本地确定性模板（`daily_schedules.py`）均按 `(persona_id, local_date)` 并参考昨日日程去重，确保**相邻两天的活动顺序与具体内容都不重复**（同一天相邻块也不连续重复同一主活动），且不把 `tea`/`relaxing` 排成长时段块。
- **状态与对话闭环**：扩展 `GET /api/v2/friends/{id}/status` 返回当前/下一日程块与近期微动作；新增 `POST /api/v2/friends/{id}/activity-pulse` 接收前端短时微动作（TTL 120s）；`prompt_composer.py` 在活人陪伴模式将主活动、近期微动作与稍后计划注入 `[Current scene]`；前端 HUD 与 3D 实时同步，并在时段边界 `end_at + 500ms` 自动刷新。

### 非目标（Non-Goals）
- 不引入外部 `.glb` 房间模型或 `.vrma` 关键帧动画管线。
- 不做“离开房间出门”的室外场景切换（活人日程均围绕书房桌面与休息展开）。
- 不修改旧版非活人陪伴笔友（legacy penpal）的通用模板标题与既有管理端工坊行为。
- 原型验证期在 HUD 底部工具栏直接常驻一组轻量动作快捷触发按钮（`自动` / `电脑` / `画画` / `游戏` / `看书` / `喝茶` / `放空` / `小憩`），方便快速检查全部 3D 动作与对话联动；后续正式版可收敛回 `?preview=1` 调试模式。

### 反目标（Anti-Goals）
- 禁止桌椅腿悬空、或相机拖动/缩放穿出房间墙体。
- 禁止手、前臂、笔、书、掌机、茶杯在 4 个内置 VRM（`vita`、`male_casual`、`shino`、`victoria`）及换装 VRM 上穿桌、穿胸、穿脸或道具间相互重叠。
- 禁止把 `tea` 或 `relaxing` 排成长日程块；禁止相邻两天出现完全相同的白天活动顺序。
- 禁止破坏既有 `test_personalized_schedules.py`、`test_living_companion_prompt.py`、`test_dual_hero_quickstart.py`、`test_sleep_chat_fatigue.py`、`seatedChoreography.test.ts` 与现有手机拿起/震动/口型同步。

---

## 3. 约束条件

- **空间坐标系与相机防穿墙**：角色坐于 `(0, footY, 0)` 面向 `+Z`（`-X` 为角色右手/画面左侧，`+X` 为角色左手/画面右侧）；相机在 `+Z` 一侧。房间内壁尺寸设在 `x ∈ [-3.2, 3.2]`、`z ∈ [-1.9, 5.0]`、`y ∈ [footY, footY + 2.95]`，相机最大缩放距离收敛为 `dist ∈ [0.85, 3.6]`，确保所有允许的 orbit/zoom 组合下相机严格处于室内不穿墙。
- **加载与运行时性能**：房间几何与材质全部采用程序化 PBR `CanvasTexture`，不新增大体积静态资源；新增 IK 姿势复用现有离线标定求解器，在 VRM 加载阶段一次性收敛，避免运行时逐帧搜索。
- **向后兼容与零破坏迁移**：
  - `role_daily_schedules.entries` JSON 中 `activity` 为可选字段，读取历史数据时通过 `infer_activity(kind, title)` 自动补全，无需破坏性改表；
  - 瞬时微动作状态使用带 120s TTL 的线程安全内存存储（按 `(user_id, friend_id)` 隔离），并在好友删除/重置时同步清理；
  - `compose_prompt(None, ...)` 在无 `db` 场景下安全跳过日程与微动作查询。
- **软睡眠语义兼容**：保留 `is_soft_sleep_companion` 下 `sleep_chat.status()` 返回 `state="awake"`（永不锁输入栏）；当 `schedule_activity.activity === "sleep"` 且处于安静待机态时，3D 呈现 `desk_nap`，收到/发送消息时自然切到拿手机回复。

---

## 4. 架构方案对比与选定

| 方案 | 概要 | 取舍 | 结论 |
|---|---|---|---|
| **方案 1：自建真实 3D 书房壳子 + 窗外昼夜天空/天气 + 实体道具真手持互动 + 日程/Prompt 闭环** | 移除可见全景贴图球，用同等级 PBR 程序化材质搭真实 3D 书房与内凹大木窗，保留 `room_*.jpg` 仅作隐藏 PMREM 环境反射；扩展书桌为 6 组实体道具并实现真手持互动；打通每日变奏日程、HUD 与 Prompt。 | 根治漂浮与双书桌穿帮；无外部大体积资产依赖，加载快、昼夜光影与天气粒子完全可控；代价是没有原 2D 插画全景里铺满整墙的细碎杂物感，替换为干净统一的真实 3D 温馨书房。 | **已选定** |
| **方案 2：保留 360° 全景球 + 仅在脚下补 3D 地板/地毯** | 继续渲染 `room_*.jpg` 全景球，只在桌椅脚下加 3D 地板与接触阴影；道具、动作、日程同方案 1。 | 改动较小，但原全景图自带曲面地板与另一张书桌，拖动视角时 3D 地板边缘与 2D 墙角透视割裂明显，无法彻底消除漂浮感。 | 未采纳 |
| **方案 3：引入外部 3D 书房 `.glb` 模型** | 挑选外部 `.glb` 房间资产替换全景球；道具、动作、日程同方案 1。 | 若找到合适资产视觉细节上限较高，但仓库无现成资产，需额外做尺度/碰撞对齐、体积大（十余 MB），且昼夜窗光与天气联动不如自建灵活。 | 未采纳 |

---

## 5. 详细设计

### 5.1 真实 3D 书房空间与接地光影

涉及文件：`frontend/src/sonder-v2/vrm/roomScene.ts`、`frontend/src/sonder-v2/vrm/deskProps.ts`、`frontend/src/sonder-v2/vrm/VrmCanvas.tsx`。

1. **建筑围合尺寸**：
   - 宽 `6.4m`（`x ∈ [-3.2, 3.2]`）、深 `6.9m`（`z ∈ [-1.9, 5.0]`）、高 `2.95m`（`y ∈ [footY, footY + 2.95]`）。
   - 含四面哑光暖白/燕麦灰墙面（程序化轻微灰泥纹理）、木质踢脚线与简洁天花板（避免任何穿帮视角露黑底）。
2. **地面与编织地毯**：
   - **地板**：PBR 暖橡木拼接木地板（程序化木纹、板缝与 bump 贴图，`receiveShadow = true`）。
   - **地毯**：置于桌椅正下方，尺寸 `2.20m × 1.80m × 0.006m`（居中 `x = 0, z = 0.30`），带轻微倒角边缘、编织纹理与柔和几何边框（`receiveShadow = true`）。
3. **逐腿接触阴影（Per-Leg Contact AO）**：
   - 在 `deskProps.ts` 的 `addSplayedLeg` / 接地组中，为书桌 4 条腿与椅子 4 条腿的脚底逐一铺设柔边径向接触 AO 贴片（位于地毯面 `+0.0015` 或 `footY + 0.0018`），叠加双鞋底接触阴影与真实 `PCFSoftShadowMap` 软阴影，彻底钉牢地面关系。
4. **后墙内凹大木窗与窗外独立环境**：
   - 后墙 `z = -1.90` 由四段真实墙体围出窗洞（宽 `2.2m`、高 `1.55m`、窗台 `footY + 0.72`），配备深核桃木窗框、十字窗格、窗台小绿植/陶瓶以及两侧微透亚麻薄纱窗帘（随时间做极轻幅摆动）。
   - **窗外天空与远景层**（`z ∈ [-2.2, -5.5]`）：独立弧形天空幕布（按 `dawn` / `day` / `dusk` / `night` 与 `weather` 平滑插值渐变、微弱云层或月亮星光）、低饱和远处城市/街区屋顶剪影（夜间点缀零星暖色小窗灯）。
   - **天气粒子**：雨/雪粒子严格限制在窗外空间（`z ∈ [-2.25, -3.2]`），不再飘进室内。
5. **室内温馨陈设**（视觉克制，不抢主角与书桌重心）：
   - 左后角：核桃木书架（程序化彩色哑光书块 + 小摆件）、落地盆栽、墙面装裱挂画。
   - 右侧区域：柔和落地暖灯（`dusk` / `night` 自动点亮暖色 `PointLight` 并提升灯罩自发光）、简约矮边柜与墙面挂画。
   - 室内空气中保留少量轻柔悬浮微尘。
6. **隐藏 PMREM 环境反射与灯光校准**：
   - 继续异步加载 `room_*.jpg` 并仅喂给 `PMREMGenerator` 设置 `scene.environment`（**不再添加可见全景球网格**），保持金属、玻璃与陶瓷材质的自然高光反射。
   - `VrmCanvas.tsx` 调整 Key 方向光阴影视锥完整覆盖 `1.32m` 书桌、椅子与整块地毯，按昼夜/天气平滑调节色温与室内暖灯亮度；相机 `dist` 上限收敛为 `3.6m`。

### 5.2 书桌升级与 6 组常驻道具布局

涉及文件：`frontend/src/sonder-v2/vrm/deskProps.ts`、新增 `frontend/src/sonder-v2/vrm/activityProps.ts`。

- 核桃木书桌扩展至 `deskW = 1.32m`、`deskD = 0.58m`，毛毡桌垫同步扩展为 `0.74m × 0.34m`（居中 `z = deskNearZ + 0.19`）。
- 6 组道具明确分区坐标（均相对 `deskTopY` 与 `deskNearZ`，相互间保持 `≥ 3cm` 安全间距，不侵入默认手部静放区；注意 `-X` 为角色右手/画面左侧，`+X` 为角色左手/画面右侧）：

| 编号 | 道具组 | 休眠停放坐标 `(x, z)` | 激活/互动行为 |
|---|---|---|---|
| 1 | **轻薄银色笔记本电脑（`laptop`）** | `(-0.02, +0.43)` | 含可动转轴 `lidGroup`：`laptop` 时前移至 `z = +0.34` 并平滑开盖至 `108°`，点亮程序化编辑器/网页 Canvas 屏幕与局部柔光；其他活动/睡觉时合盖至 `12°` 息屏并退回后缘让出中央工作区。 |
| 2 | **素描本/纸 + 铅笔 + 陶瓷笔筒（`drawing`）** | 笔筒 `(-0.56, +0.44)`；素描本 `(-0.46, +0.26)` | `drawing` 时素描本滑至工作区 `(-0.03, +0.20)`，桌上铅笔隐藏，右手挂载手持铅笔随运笔轨迹绘图。 |
| 3 | **复古双摇杆掌机（`gaming`）** | `(+0.43, +0.20)` | `0.165m × 0.074m × 0.016m` 磨砂机身 + 十字键/ABXY/双摇杆 + 发光屏；`gaming` 时桌面掌机隐藏，平滑过渡至双手捧持的手持掌机网格（屏幕动态微光 + 局部反光）。 |
| 4 | **精装书 + 装饰小书堆（`reading`）** | 书堆 `(+0.50, +0.43)`；阅读书 `(+0.36, +0.37)` | 可翻开精装书（双封面 + 弧面书页 + 排版纹理 + 可翻动画页片）；`reading` 时桌面书隐藏，平滑过渡至双手托持的微倾阅读位，右页支持周期性翻页动画。 |
| 5 | **陶瓷茶壶 + 粗陶茶杯 + 杯垫（`tea`）** | 茶壶 `(+0.48, +0.31)`；茶杯 `(+0.34, +0.23)` | 热气与昼夜/睡眠联动；`tea` 微动作时桌面茶杯隐藏，平滑接入左手端杯路径（举至唇侧轻倾抿饮 → 稳稳放回杯垫）。 |
| 6 | **钛金属智能手机（`phone`）** | `(-0.23, +0.27)`（沿用现有坐标） | 保持现有 `deskPhonePos` 与 `rightPhonePickupPose` 标定不变（不回归已调优的两段式拿手机 IK）；书桌扩宽后与休眠素描本 `(-0.46, +0.26)` 保持充足间距。 |

> 以上所有道具均由 `activityProps.ts` 与 `deskProps.ts` 统一暴露可见性与插值句柄，避免出现“桌面和手上同时出现两份同一道具”的重影穿帮。

### 5.3 双层 3D 动作编排与防穿模 IK 标定

涉及文件：`frontend/src/sonder-v2/vrm/types.ts`、`frontend/src/sonder-v2/vrm/seatedChoreography.ts`、`frontend/src/sonder-v2/vrm/VrmCanvas.tsx`。

1. **类型扩展**：
   - `DeskActivityId = "laptop" | "drawing" | "gaming" | "reading" | "sleep" | "idle"`
   - `MicroActionId = "none" | "tea" | "relaxing"`
   - `SeatedPostureId` 新增：`"act_laptop"`、`"act_drawing"`、`"act_gaming"`、`"act_reading"`、`"micro_tea_reach"`、`"micro_tea_sip"`（`relaxing` 复用并增强 `lean_back` + 舒展看窗）。

2. **状态优先级（高 → 低，阻尼平滑过渡，无瞬移）**：
   1. `speaking` / `call`
   2. `woken`（约 3.6s 伸懒腰）
   3. `texting` / `waitingMore`（先自然归位活动道具 → 两段式拿手机）
   4. `sleeping`（或软睡眠陪伴在 `schedule_activity === "sleep"` 且安静待机时的 `desk_nap`）
   5. `poked`（约 2s 挥手/歪头）
   6. `drowsy`（打哈欠/点头犯困）
   7. `thinking`（托腮思考）
   8. **日常待机（`idle`）**：执行日程驱动的主活动；按确定性 PRNG 每约 `2.5–4.5 分钟` 穿插一次短时微动作（`tea` 约 `16–22s`、`relaxing` 约 `12–18s`），微动作期间临时覆盖主活动，结束后自动恢复。

3. **主活动与微动作 IK 标定及微循环**：
   - **`act_laptop`**：双手悬于键盘上方（`x = ±0.10, y = dY + 0.055, z = dZ + 0.22`），交替节奏打字手指微动 + 偶尔停手扫视屏幕。
   - **`act_drawing`**：左手轻按素描本左侧（`x = +0.10, y = dY + 0.044, z = dZ + 0.19`），右手握笔在纸面（`x = -0.04 + strokeX, y = dY + 0.058, z = dZ + 0.20 + strokeZ`）做有机椭圆/折线运笔循环 + 偶尔略抬头端详画面。
   - **`act_gaming`**：双手抬起捧持掌机于胸前桌上方（`x = ±0.095, y = dY + 0.145, z = chestWorld.z + 0.29`），双拇指交替按键/推摇杆微动 + 身体微前倾与轻度专注起伏。
   - **`act_reading`**：双手左右托住打开的书（`x = ±0.125, y = dY + 0.13, z = chestWorld.z + 0.28`），眼球与微弱头部随行从左向右扫读，每 `10–16s` 触发一次右手自然翻页弧线动画。
   - **`micro_tea_reach` → `micro_tea_sip`**：两段式端杯喝茶——阶段 `0→1` 左手伸向 `(+0.34, dY + 0.05, dZ + 0.23)` 握杯；阶段 `1→2` 平稳举杯至唇侧前方（严格 `headClearance >= 0.09`）轻倾 `2.5s` 并舒适微闭眼抿茶；随后原路放回软木杯垫，严格零穿脸/穿桌。
   - **`relaxing`**：向后靠在椅背（增强 `lean_back`），轻舒肩膀、转头望向窗外 `2–4s` 后回神。
   - 所有新增姿势复用 `calibrateDeskArmPose` 离线防穿模求解器（保留手腕直线度约束、桌面净空与头部净空），并在换装 VRM（`syncOutfitVrmPose`）上自动同步。

### 5.4 每日不重复的结构化日程编排

涉及文件：`backend/app/v3/daily_schedules.py`、`backend/app/v3/schedule_planner.py`、`backend/app/v3/penpal.py`。

1. **结构化活动枚举**：
   - `COMPANION_MAIN_ACTIVITIES = ("laptop", "drawing", "gaming", "reading")`（睡眠固定为 `"sleep"`）；
   - `tea` 与 `relaxing` **禁止**作为日程块的 `activity`；
   - `validate_entries` 与 `stable_entries` 保留可选 `activity` 字段（允许值：`"laptop" | "drawing" | "gaming" | "reading" | "sleep" | "idle"`），对显式传入的 `"tea"`、`"relaxing"` 或未知值直接抛出 `ValueError("invalid_schedule_activity")`；
   - 在 `schedule_planner.normalize()` 处理 LLM 输出时，若活人陪伴日程中某白天块缺失 `activity` 或误填 `"tea"` / `"relaxing"`，先按标题调用 `infer_activity(kind, title)` 归类，仍无法归类或与前一块重复时回退到不相邻的 `COMPANION_MAIN_ACTIVITIES` 主活动，避免模型偶发措辞导致整天日程作废重试；
   - `read()` / `get_current()` 对不含 `activity` 的历史记录通过 `infer_activity(kind, title)` 自动推断补全，零迁移风险。
2. **活人陪伴角色判定**：
   - 新增 `is_companion_persona(persona)`：与现有 `prompt_composer.is_living_companion`、`sleep_chat.is_soft_sleep_companion` 保持**完全同一真源**，统一判断 `str(persona.get("archetype_id") or "").strip().startswith("companion_")`；并在 `schedule_planner.PUBLIC_FIELDS` 中保留 `archetype_id`（仅用于判定，不泄露私有字段）。
   - 非陪伴 legacy persona 100% 沿用既有 `template()`、`generic()` 与工作坊测试逻辑，不受影响。
3. **每日不重复确定性模板（`_companion_template`）**：
   - 将醒着的时间（`wake` → `bed`）切分为 **6–8 个连续时段**（每段 `60–150` 分钟，按日期种子做 `±15/30` 分钟边界微调，并区分工作日/周末节奏）。
   - 以 `sha256(f"{persona_id}:{local_date}:companion-v2")` 为种子，结合角色偏好权重（如桑妮薇娅略偏 `drawing`/`reading`，桑尼维亚略偏 `laptop`/`reading`，但每日均覆盖全部 4 类主活动），生成**无相邻重复**的活动序列。
   - 读取昨日日程（优先查数据库 `local_date - 1`，无记录时用同算法推算昨日序列）：若今日序列与昨日完全相同或首块主活动相同，则自动旋转/重排，**强保证相邻两天的白天活动顺序严格不同**。
   - 每类活动内置多组自然中文场景标题池（如“整理这周拍的窗景照片”“在素描本上画桌角绿植”“打两局像素冒险掌机”“翻一会儿散文集”），按日期轮换不重复。
   - `quick_start_companion` 创建主角时直接初始化当日日程写入 `role_daily_schedules`。
4. **AI 个性化日程升级（`schedule_planner.py`）**：
   - 针对 `is_companion_persona(persona)`：要求为 6–10 个白天室内书桌时段输出 `{"start","end","kind","activity","title"}`，并把昨日日程 `yesterday_activities` 传入上下文，明确要求模型**不要照抄昨天的顺序与时间切分，且不要把泡茶/放空单列为长时段**。
   - `run_due` 对 companion 角色允许将 `source == "template"` 升级为 `source == "llm"`（保留已开始时段与手工编辑）。

### 5.5 实时状态同步、微动作上报与对话 Prompt 注入

涉及文件：新增 `backend/app/v3/companion_activity.py`；修改 `backend/app/v2/router.py`、`backend/app/v3/prompt_composer.py`、`frontend/src/sonder-v2/api.ts`、`frontend/src/sonder-v2/types.ts`、`frontend/src/sonder-v2/ChatWorkspace.tsx`、`frontend/src/sonder-v2/App.tsx`、`frontend/src/sonder-v2/PanoramicHud.tsx`。

1. **短时微动作存储（`companion_activity.py`）**：
   - 线程安全内存字典，键为 `(user_id, friend_id)`，值 `{ "kind": "tea" | "relaxing", "label": str, "active": bool, "updated_at": float }`。
   - 默认 TTL `120s`，超时自动返回 `None`；好友删除或「重新初见」时调用清理函数移除对应键。
2. **后端接口契约**：
   - **新增 `POST /api/v2/friends/{friend_id}/activity-pulse`**：
     - 鉴权并校验好友归属（非本人返回 403/404）；
     - 请求体：`{ "micro_action": "tea" | "relaxing" | null, "label"?: string }`；
     - 返回：`{ "ok": true, "micro_action": ... }`。
   - **扩展 `GET /api/v2/friends/{friend_id}/status`**（增量可选字段，向后兼容）：
     - 保留现有 `services.db.get_friend(friend_id)` 查询行为以免影响既有轮询与测试；读取微动作时使用 `(str(friend.get("owner_user_id") or ""), friend_id)` 作为键，与 `POST /activity-pulse` 严格一致；
     - `schedule_activity`、`next_schedule_activity` 与 `micro_action` **不受 `SE_SLEEP_CHAT_ENABLED` 开关门控**，关闭睡眠聊天拦截时依然同步房间活动与微动作；
     ```json
     {
       "schedule_activity": {
         "id": "se_...",
         "kind": "leisure",
         "activity": "drawing",
         "title": "在素描本上画窗外光影",
         "start_at": "2026-12-31T06:00:00+00:00",
         "end_at": "2026-12-31T08:00:00+00:00"
       },
       "next_schedule_activity": {
         "kind": "leisure",
         "activity": "gaming",
         "title": "玩一会儿掌机解谜关",
         "start_at": "2026-12-31T08:00:00+00:00",
         "end_at": "2026-12-31T09:30:00+00:00"
       },
       "micro_action": {
         "kind": "tea",
         "label": "刚端起热茶抿了一口",
         "active": true
       }
     }
     ```
     （仅对活人陪伴角色或有日程记录的角色填充；无活动/微动作过期时为 `null`。）
3. **对话 Prompt 注入（`prompt_composer.py` `_build_scenario`）**：
   - 在 `if is_living_companion(ctx.friend):` 分支，当 `ctx.db` 非空且能解析出 `persona_id` 时，读取 `daily_schedules.read(ctx.db, persona_id)` 与 `companion_activity.get_recent(uid, friend_id)`，注入自然中文状态行：
     - 白天主活动：`- 你此刻正在书桌前做的事：{title}（{activity_zh}，{start_hhmm}–{end_hhmm}）。`
     - 夜间睡眠块：`- 现在已经很晚了，你原本在书桌边犯困小憩（{start_hhmm}–{end_hhmm}），刚被手机消息吸引注意。`
     - 近期微动作（120s 内有效）：`- 刚刚顺手做了个小动作：{micro_label}（短暂歇一下，马上继续手头的事）。`
     - 下一项计划：`- 稍后打算：{next_title}（约 {next_hhmm}）。`
     - 表达护栏：`- 若对方问起你在干嘛，自然围绕此刻手头的事聊即可，不要像背诵日程表一样报时。`
   - `ctx.db is None` 时安全跳过，保证既有单测无副作用。
4. **前端联动**：
   - `ChatWorkspace.tsx` 复用每 20s 的 `fetchSleepStatus` 轮询，并额外挂载精确到 `schedule_activity.end_at + 500ms` 的一次性定时器，跨日程块时立即刷新，动作与 HUD 秒级切换。
   - `VrmCanvas.tsx` 接收 `currentActivity`（主活动）与 `forcedMicroAction`（仅预览模式用），并在微动作开始/结束时回调 `onMicroActionChange(action)`；`App.tsx` 更新本地 HUD 微状态并异步 fire-and-forget 上报 `POST /api/v2/friends/{id}/activity-pulse`。
   - `PanoramicHud.tsx` 优先显示实时 `schedule_activity.title`；若正在喝茶/放空则柔和拼接展示（如 `在素描本上画窗外光影 · 刚端起热茶抿了一口`）；消息输入/被戳/叫醒/犯困等即时提示优先级更高；同步更新 `稍后：{next_schedule_activity.title}`。
   - **原型动作快捷触发按钮条**（当前原型阶段直接常驻于 HUD 底部工具栏，不局限于 `?preview=1`）：
     - 提供 `自动` / `电脑` / `画画` / `游戏` / `看书` / `喝茶` / `放空` / `小憩` 按钮；
     - 点击主活动按钮（`电脑` / `画画` / `游戏` / `看书` / `小憩`）立即覆盖 3D 姿势与 HUD 文案，并异步调用 `POST /api/v2/friends/{id}/activity-pulse` 写入 `override_activity`（TTL `300s`），方便马上发消息验证“你在干嘛”是否同步；
     - 点击微动作按钮（`喝茶` / `放空`）立即触发对应短时微动作周期并上报 `micro_action`（TTL `120s`）；
     - 点击 `自动` 清除覆盖并恢复实时每日日程编排。

---

## 6. 留给实现阶段决定的细节

- 房间装饰（书架书脊配色、挂画几何图案、盆栽叶片排布、落地灯造型）的具体视觉参数。
- 3D 动作 IK 阻尼系数、翻页弧线、运笔轨迹、打字手指节奏与端杯停顿时长在真实浏览器 WebGL 下的细调。
- 前后端单元测试的具体日期夹具、边界用例与断言组织方式。

---

## 7. 验证标准

- **后端 `pytest`**：
  - 活人陪伴模板连续多天日程顺序不重复、同一天相邻时段主活动不重复、`tea`/`relaxing` 不出现在日程块中；
  - `activity` 字段校验、历史无 `activity` 记录自动推断、legacy persona 行为完全不变；
  - `/api/v2/friends/{id}/status` 返回当前/下一日程与微动作，`POST /activity-pulse` 鉴权隔离与 120s TTL 过期有效；
  - `prompt_composer.py` 在活人陪伴模式正确注入主活动、近期微动作与稍后计划，且 `db=None` 时安全降级；
  - 既有 `test_personalized_schedules.py`、`test_living_companion_prompt.py`、`test_dual_hero_quickstart.py`、`test_sleep_chat_fatigue.py` 全部通过。
- **前端 `vitest`**：
  - `seatedChoreography.test.ts` 覆盖 4 种主活动（`laptop`/`drawing`/`gaming`/`reading`）、`tea`/`relaxing` 微动作穿插、高优先级状态打断与恢复、全输出角度有限且有界；
  - `sonderV2.test.tsx` 覆盖新增状态字段解析、HUD 实时活动与微动作文案、`end_at` 定时刷新与 `?preview=1` 预览切条。
- **浏览器端可视化验收**：
  - 真实 3D 书房无漂浮感，书桌 4 腿与椅子 4 腿均有清晰接触阴影且落在编织地毯/地板上；
  - 拖动环视与滚轮缩放严格处于室内不穿墙，窗外昼夜渐变与雨雪粒子不飘入屋内；
  - 依次检查 `laptop` / `drawing` / `gaming` / `reading` / `tea` / `relaxing` / 拿手机切换，确认道具无重影、无穿桌/穿胸/穿脸；
  - 在对话中输入“你在干嘛”，确认角色回答与当前画面及 HUD 显示的活动一致。
