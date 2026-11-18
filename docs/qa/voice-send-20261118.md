# 语音发送失败排查与恢复修复

2026-11-18，Asia/Shanghai。用户在 Android App 和 Web 均看到“这条没发出去，再试一次”。

## 线上证据

- 只读检查 nginx：14:35–14:43 的 8 次语音 POST，6 次 503、1 次 504、1 次 200，覆盖 Android 与桌面 Web。
- 503 响应长度为 64 字节，与语音路由捕获 `QualityUnavailable` 后返回的“暂时没能生成合适的回复，请稍后重试”一致。当前受影响会话已保存 5 条非空转写的用户语音，仅有 2 条好友回复。
- 504 的一次请求已经保存用户语音及好友回复，仍在共用的 30 秒请求期限内超时。上传、识别、生成与等待音频都使用此期限。
- 因此，主要失败点位于回复生成、校验或其后处理；用户录音的上传、解码、识别和保存已有成功证据。
- 原有诊断只保存通过的回复，未保存失败结果，无法从历史日志确定当时的具体拒绝原因。已核对线上包含 DeepSeek JSON 请求关闭 thinking 的修复，不能将该历史问题当作此次原因。
- 一次受限的真实上游重放使用生产数据库的只读内存副本，直接运行生成和校验，不执行服务启动、媒体写入、任务或投递。复现 `status=invalid`、`reason=empty_or_overlong`、`calls=3`、`elapsed_ms=4618`。三次请求正常结束、无 reasoning，最后修复响应仅 379 字符，小于正文上限 2000，说明最终 JSON 缺少有效的非空字符串 `content`，并非输出截断。原修复提示同时包含审核决定 JSON 与修复正文 JSON 两套格式约定，需将修复阶段输出契约拆开。单次重放不能证明每次历史失败的具体原因相同。
- 最终验证将本地修正的 `quality_engine.py` 仅编译到远端进程内存，使用同一条已保存失败语音及历史再次运行受限调用链。结果 `accepted`、`repaired=true`、`calls=3`、`elapsed_ms=4106`，修复 JSON 的字段为 `content`、`proposed_facts`、`used_fact_ids`，正文为非空字符串，长度 88。没有替换线上源文件或写入生产数据。两次重放均最多 3 次真实上游请求，除此之外未追加重试。

未在此记录中保存会话内容、录音、用户身份或凭据。

## 本地修复

- API 保留成功 POST 的消息回执，聊天记录刷新失败时继续使用回执；网络异常安全返回失败。HTTP 错误保留服务端可操作提示，明确区分回复失败与录音上传失败。
- 语音发送生成稳定的客户端消息 ID；失败保留当前页面内的原录音、播放地址和重试入口。重试继续提交语音，复用原 ID，避免要求用户重录。
- 页面刷新同步到已保存用户消息时，尚未成功取得回复的录音仍能重试；同一消息并发重试被合并。退出页面时释放录音资源，未完成上传的迟到响应不会恢复已清理状态。
- 服务端重试优先读取已保存转写、音频和时长，已有回复直接返回，未完成回复继续生成，不重复识别或累计用户回合。
- 回复失败新增脱敏诊断：固定阶段、允许列表中的错误码、调用次数及耗时。不记录候选内容、私聊文本或任意模型返回的自由文本。
- 最终修复步骤改用独立提示，复用事实、隐私和人物表达标准，仅请求修复正文 JSON；审核决定仍使用自己的提示。正文、事实子集与记忆校验仍然执行，模型、调用上限和超时保持原有设置。

修改涉及 `frontend/src/w4/api.ts`、`frontend/src/w4/store.tsx`、`backend/app/v2/chat_service.py` 和 `backend/app/v3/quality_engine.py`，保留工作区原有其他修改。质量校验规则保持原有要求。

## 验证

- 新增 API、状态和后端回归用例均先观察失败，再验证修复。
- `npm.cmd test`：51 个文件、250 项测试通过。
- `npm.cmd run typecheck`：通过。
- `npm.cmd run build`：通过，静态导出成功。
- `python -m pytest backend/tests/test_voice_send_recovery.py backend/tests/test_chat_capacity.py backend/tests/test_character_quality_engine.py backend/tests/test_character_chat_quality.py backend/tests/test_sleep_chat.py --basetemp .tmp/voice-recovery-final-20261118 -p no:cacheprovider -q`：94 项通过。该完整组合使用系统 Python 3.14；项目声明支持 Python 3.10–3.12，本机 3.11 虚拟环境的 SSL/cryptography DLL 导入异常，3.11 下可运行的相关子集另有 45 项通过。

新增用例见 `frontend/src/w4/apiVoice.test.ts`、`frontend/src/w4/storeVoice.test.tsx`、`backend/tests/test_voice_send_recovery.py` 和 `backend/tests/test_character_quality_engine.py`。修复格式用例通过真实 LLMClient 和模拟 HTTP 上游验证实际请求；状态测试驱动实际 Provider 回调并模拟 React hooks 与外部请求，未覆盖真机麦克风采集。独立复核未发现本次修改引入的可操作问题。

2026-11-18 15:53（Asia/Shanghai）已部署后端和 Web；15:58 发布 Android 4.6.4 / 464，非强制更新。完整下载哈希、大小、Range 206、Android CORS、网页及下载页资源均验证通过，原签名一致。线上 Python 3.12.16 的内存数据库验证通过，覆盖失败后复用原语音、成功后复用原回复和两种修复触发路径，无真实上游调用或持久化数据写入。详情与校验值见[发布记录](../releases/v4.6.4.md)。

部署前完成数据库一致性备份，配置与 provider 主密钥哈希、账号和消息等核心表数量保持一致。备份位置为 `/root/deploy-backup/voice-send-20261118-155311`。

失败录音仅在当前页面内保留，刷新或退出后会释放。未重新执行真机麦克风或安装验收。
