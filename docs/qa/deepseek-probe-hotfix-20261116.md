# DeepSeek 资源验证误判修复

2026-11-16，Asia/Shanghai。4.6.0 管理台 `deepseek-flash` 资源保存后显示待验证。

## 根因与复现

原探测以 `max_tokens=8` 请求 `Reply OK.`。真实上游 HTTP200，但 `content` 为空、`reasoning_content` 非空且 `finish_reason=length`，验证器将推理耗尽输出额度误报为上游不可用。同一密钥/URL/模型关闭探测推理后，HTTP200且正文为3字符。

## 修复

- 官方 `api.deepseek.com` 探测设置 `thinking.type=disabled`，正文额度增加到32；不向任意兼容网关发送专用参数。
- 推理截断但无正文、请求超时、参数不兼容、模型/接口不存在分别给出固定脱敏提示。
- 仅更新 `backend/app/providers/probes.py`，原密钥、资源、配额、路由及业务推理设置保持不变；不需要更新APK。
- 服务器源文件hash校验、旧代码备份、原子替换与健康检查通过。修复后同资源实际 `probe_resource` 返回 `ok=true`、HTTP200、765.8毫秒。

4个新增离线回归用例先失败后通过；相关54项测试通过。用户需在原管理页面再次点击“保存并验证自动”；诊断探测没有直接改写资源验证状态。

部署备份：`/root/deploy-backup/provider-probe-20261116-184351`。部署源码SHA256：`4317f3fdb7b3024116e3f9f0792b1d000186076fb5dabfdd0dda198a71a9d25e`。
