"use client";

import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";

import { AdminApiError, apiDelete, apiGet, apiPost, apiPut } from "../api";
import {
  Badge,
  Button,
  ErrorState,
  Field,
  LoadingState,
  Select,
  TextInput,
  ToastStack,
  useToasts,
} from "../ui";

type AccessKind = "llm" | "tts" | "stt" | "quality";

interface AccessConfigRow {
  kind: AccessKind;
  adapter?: string;
  base_url?: string;
  model?: string;
  default_voice_id?: string;
  voices?: Array<Record<string, unknown>>;
  extra_params?: Record<string, unknown>;
  timeout_s?: number;
  use_proxy?: boolean;
  proxy_url?: string;
  no_proxy?: string;
  api_key_set?: boolean;
  api_key_masked?: string;
  configured?: boolean;
  chat_mode?: string;
  sample_rate?: number;
  source?: string;
}

interface ApiAccessSnapshot {
  priority_note?: string;
  configs: Record<AccessKind, AccessConfigRow>;
  adapters?: {
    llm?: string[];
    tts?: string[];
    stt?: string[];
  };
}

interface TestResult {
  ok: boolean;
  kind: string;
  adapter?: string;
  model?: string;
  latency_ms?: number;
  detail?: string;
}

const ACCESS_QUERY_KEY = ["admin", "api-access"] as const;
const KINDS: Array<{ key: AccessKind; label: string }> = [
  { key: "llm", label: "LLM 文本对话" },
  { key: "tts", label: "TTS 语音合成" },
  { key: "stt", label: "STT 语音识别" },
  { key: "quality", label: "质量审查模式" },
];

const SOURCE_LABEL: Record<string, string> = {
  admin: "后台配置优先",
  env: "环境变量",
  default: "默认值",
  unconfigured: "未配置",
};

interface DraftState {
  adapter: string;
  base_url: string;
  model: string;
  api_key: string;
  default_voice_id: string;
  voices_json: string;
  extra_params_json: string;
  timeout_s: string;
  use_proxy: "0" | "1";
  proxy_url: string;
  no_proxy: string;
  chat_mode: string;
  sample_rate: string;
}

function buildDraft(row?: AccessConfigRow): DraftState {
  return {
    adapter: row?.adapter ?? "",
    base_url: row?.base_url ?? "",
    model: row?.model ?? "",
    api_key: "",
    default_voice_id: row?.default_voice_id ?? "",
    voices_json: row?.voices && row.voices.length ? JSON.stringify(row.voices, null, 2) : "[]",
    extra_params_json:
      row?.extra_params && Object.keys(row.extra_params).length
        ? JSON.stringify(row.extra_params, null, 2)
        : "{}",
    timeout_s: row?.timeout_s !== undefined ? String(row.timeout_s) : "30",
    use_proxy: row?.use_proxy ? "1" : "0",
    proxy_url: row?.proxy_url ?? "",
    no_proxy: row?.no_proxy ?? "",
    chat_mode: row?.chat_mode ?? "async_sample",
    sample_rate: row?.sample_rate !== undefined ? String(row.sample_rate) : "0.2",
  };
}

export default function ApiAccessPanel() {
  const queryClient = useQueryClient();
  const { toasts, push } = useToasts();
  const [kind, setKind] = useState<AccessKind>("llm");
  const [draft, setDraft] = useState<DraftState>(() => buildDraft());
  const [busy, setBusy] = useState<"" | "save" | "test" | "delete">("");
  const [error, setError] = useState("");
  const [testResult, setTestResult] = useState<TestResult | null>(null);

  const query = useQuery({
    queryKey: ACCESS_QUERY_KEY,
    queryFn: ({ signal }) => apiGet<ApiAccessSnapshot>("/api/admin/api-access", signal),
  });

  const current = query.data?.configs?.[kind];
  useEffect(() => {
    if (current) {
      setDraft(buildDraft(current));
      setError("");
      setTestResult(null);
    }
  }, [kind, current]);

  const update = <K extends keyof DraftState>(field: K, value: DraftState[K]) => {
    setDraft((prev) => ({ ...prev, [field]: value }));
  };

  const save = async () => {
    setError("");
    let payload: Record<string, unknown>;
    try {
      if (kind === "quality") {
        payload = {
          chat_mode: draft.chat_mode,
          sample_rate: Number(draft.sample_rate),
        };
      } else {
        const extraParams = draft.extra_params_json.trim()
          ? (JSON.parse(draft.extra_params_json) as Record<string, unknown>)
          : {};
        if (!extraParams || typeof extraParams !== "object" || Array.isArray(extraParams)) {
          throw new Error("extra_params 必须是 JSON 对象");
        }
        payload = {
          adapter: draft.adapter.trim(),
          base_url: draft.base_url.trim(),
          model: draft.model.trim(),
          extra_params: extraParams,
          timeout_s: Number(draft.timeout_s) || 30,
          use_proxy: draft.use_proxy === "1",
          proxy_url: draft.proxy_url.trim(),
          no_proxy: draft.no_proxy.trim(),
        };
        if (draft.api_key.trim()) {
          payload.api_key = draft.api_key.trim();
        }
        if (kind === "tts") {
          const voices = draft.voices_json.trim()
            ? (JSON.parse(draft.voices_json) as unknown)
            : [];
          if (!Array.isArray(voices)) {
            throw new Error("voices 必须是 JSON 数组");
          }
          payload.default_voice_id = draft.default_voice_id.trim();
          payload.voices = voices;
        }
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      return;
    }

    setBusy("save");
    try {
      await apiPut(`/api/admin/api-access/${kind}`, payload);
      setDraft((prev) => ({ ...prev, api_key: "" }));
      push("接入配置已保存并立即生效");
      await queryClient.invalidateQueries({ queryKey: ACCESS_QUERY_KEY });
    } catch (cause) {
      const msg = cause instanceof AdminApiError ? cause.detail : String(cause);
      setError(msg);
      push("保存失败", "error");
    } finally {
      setBusy("");
    }
  };

  const runTest = async () => {
    setBusy("test");
    setError("");
    setTestResult(null);
    try {
      const res = await apiPost<TestResult>(`/api/admin/api-access/${kind}/test`, {});
      setTestResult(res);
    } catch (cause) {
      setError(cause instanceof AdminApiError ? cause.detail : String(cause));
    } finally {
      setBusy("");
    }
  };

  const resetToEnv = async () => {
    setBusy("delete");
    setError("");
    try {
      await apiDelete(`/api/admin/api-access/${kind}`);
      push("已清空后台覆盖，回退环境变量配置");
      await queryClient.invalidateQueries({ queryKey: ACCESS_QUERY_KEY });
    } catch (cause) {
      setError(cause instanceof AdminApiError ? cause.detail : String(cause));
    } finally {
      setBusy("");
    }
  };

  const adapterList =
    kind === "tts"
      ? query.data?.adapters?.tts ?? ["openai_compat", "fish", "edge"]
      : kind === "stt"
        ? query.data?.adapters?.stt ?? ["openai_compat", "siliconflow", "local"]
        : query.data?.adapters?.llm ?? ["openai_compat"];

  const source = current?.source ?? "unconfigured";

  return (
    <details className="admin-card">
      <summary>通用 API 接入层（与厂商无关 · 支持代理与热切换）</summary>
      <ToastStack toasts={toasts} />
      <p className="admin-muted" style={{ marginTop: 8 }}>
        {query.data?.priority_note ||
          "管理台保存配置优先于服务端环境变量；未配置时不回退到写死的厂商。切换配置无需改代码或重启。"}
      </p>

      <div className="admin-row" style={{ marginBottom: 14 }}>
        {KINDS.map((item) => (
          <Button
            key={item.key}
            size="sm"
            variant={kind === item.key ? "primary" : "ghost"}
            onClick={() => setKind(item.key)}
          >
            {item.label}
          </Button>
        ))}
      </div>

      {query.isPending ? (
        <LoadingState label="正在读取通用接入配置…" />
      ) : query.isError ? (
        <ErrorState
          title="读取通用接入配置失败"
          message={query.error instanceof AdminApiError ? query.error.detail : String(query.error)}
          onRetry={() => void query.refetch()}
        />
      ) : (
        <div className="admin-col" style={{ gap: 14 }}>
          <div className="admin-row">
            <Badge tone={source === "admin" ? "success" : source === "env" ? "warn" : undefined}>
              来源：{SOURCE_LABEL[source] ?? source}
            </Badge>
            {kind !== "quality" ? (
              <Badge tone={current?.configured ? "success" : undefined}>
                {current?.configured ? "已配置" : "未配置"}
              </Badge>
            ) : null}
            {current?.api_key_masked ? (
              <span className="admin-mono admin-muted">密钥指纹：{current.api_key_masked}</span>
            ) : null}
          </div>

          {kind === "quality" ? (
            <div className="admin-form-grid">
              <Field
                label="聊天质量审查模式"
                htmlFor="api-access-quality-chat_mode"
                hint="默认 async_sample（不阻塞首字）；sync 可随时回滚为串行审查"
              >
                <Select
                  id="api-access-quality-chat_mode"
                  value={draft.chat_mode}
                  onChange={(value) => update("chat_mode", value)}
                  options={[
                    { value: "async_sample", label: "async_sample（异步抽样审查，默认）" },
                    { value: "sync", label: "sync（同步串行审查，回滚开关）" },
                    { value: "off", label: "off（关闭聊天审查）" },
                  ]}
                />
              </Field>
              <Field
                label="异步抽样率（0–1）"
                htmlFor="api-access-quality-sample_rate"
                hint="仅在 async_sample 模式下生效，默认 0.2"
              >
                <TextInput
                  id="api-access-quality-sample_rate"
                  type="number"
                  value={draft.sample_rate}
                  onChange={(value) => update("sample_rate", value)}
                />
              </Field>
            </div>
          ) : (
            <>
              <div className="admin-form-grid">
                <Field
                  label="适配器类型（adapter）"
                  htmlFor={`api-access-${kind}-adapter`}
                  hint={`已注册：${adapterList.join(" / ")}`}
                >
                  <TextInput
                    id={`api-access-${kind}-adapter`}
                    value={draft.adapter}
                    placeholder={adapterList[0] || "openai_compat"}
                    onChange={(value) => update("adapter", value)}
                  />
                </Field>
                <Field
                  label="Base URL"
                  htmlFor={`api-access-${kind}-base_url`}
                  hint="不写死任何厂商域名，按目标服务填完整地址"
                >
                  <TextInput
                    id={`api-access-${kind}-base_url`}
                    value={draft.base_url}
                    placeholder="https://…"
                    onChange={(value) => update("base_url", value)}
                  />
                </Field>
                <Field label="模型（model）" htmlFor={`api-access-${kind}-model`}>
                  <TextInput
                    id={`api-access-${kind}-model`}
                    value={draft.model}
                    onChange={(value) => update("model", value)}
                  />
                </Field>
                <Field
                  label="API Key（只写不回显）"
                  htmlFor={`api-access-${kind}-api_key`}
                  hint="留空保留当前已加密密钥；填 __CLEAR__ 可清空密钥"
                >
                  <TextInput
                    id={`api-access-${kind}-api_key`}
                    type="password"
                    value={draft.api_key}
                    placeholder="仅输入新 Key"
                    onChange={(value) => update("api_key", value)}
                  />
                </Field>
                {kind === "tts" ? (
                  <Field
                    label="默认音色 ID（default_voice_id）"
                    htmlFor="api-access-tts-default_voice_id"
                  >
                    <TextInput
                      id="api-access-tts-default_voice_id"
                      value={draft.default_voice_id}
                      onChange={(value) => update("default_voice_id", value)}
                    />
                  </Field>
                ) : null}
                <Field label="超时（秒）" htmlFor={`api-access-${kind}-timeout_s`}>
                  <TextInput
                    id={`api-access-${kind}-timeout_s`}
                    type="number"
                    value={draft.timeout_s}
                    onChange={(value) => update("timeout_s", value)}
                  />
                </Field>
              </div>

              <div className="admin-form-grid">
                <Field label="网络代理开关" htmlFor={`api-access-${kind}-use_proxy`}>
                  <Select
                    id={`api-access-${kind}-use_proxy`}
                    value={draft.use_proxy}
                    onChange={(value) => update("use_proxy", value === "1" ? "1" : "0")}
                    options={[
                      { value: "0", label: "直连（不使用代理）" },
                      { value: "1", label: "启用代理" },
                    ]}
                  />
                </Field>
                <Field
                  label="代理地址（proxy_url）"
                  htmlFor={`api-access-${kind}-proxy_url`}
                  hint="留空则读取服务端 HTTP_PROXY / HTTPS_PROXY"
                >
                  <TextInput
                    id={`api-access-${kind}-proxy_url`}
                    value={draft.proxy_url}
                    placeholder="http://127.0.0.1:7890"
                    onChange={(value) => update("proxy_url", value)}
                  />
                </Field>
                <Field
                  label="绕过代理域名（no_proxy）"
                  htmlFor={`api-access-${kind}-no_proxy`}
                  hint="逗号分隔，如 localhost,127.0.0.1,.internal"
                >
                  <TextInput
                    id={`api-access-${kind}-no_proxy`}
                    value={draft.no_proxy}
                    onChange={(value) => update("no_proxy", value)}
                  />
                </Field>
              </div>

              <div className="admin-form-grid">
                <Field
                  label="扩展参数（extra_params JSON）"
                  htmlFor={`api-access-${kind}-extra_params`}
                  hint="透传给厂商接口的 JSON 对象，例如 Fish latency 或模型参数"
                >
                  <textarea
                    id={`api-access-${kind}-extra_params`}
                    className="admin-input admin-mono"
                    rows={3}
                    value={draft.extra_params_json}
                    onChange={(e) => update("extra_params_json", e.target.value)}
                  />
                </Field>
                {kind === "tts" ? (
                  <Field
                    label="音色映射（voices JSON 数组）"
                    htmlFor="api-access-tts-voices"
                    hint='例如 [{"voice_id":"v1","language":"en","gender":"female"}]'
                  >
                    <textarea
                      id="api-access-tts-voices"
                      className="admin-input admin-mono"
                      rows={3}
                      value={draft.voices_json}
                      onChange={(e) => update("voices_json", e.target.value)}
                    />
                  </Field>
                ) : null}
              </div>
            </>
          )}

          {error ? <ErrorState title="操作未完成" message={error} /> : null}
          {testResult ? (
            <p style={{ margin: 0 }}>
              <Badge tone={testResult.ok ? "success" : "error"}>
                {testResult.ok ? "测试通过" : "测试失败"}
              </Badge>{" "}
              <span className="admin-muted">
                {testResult.detail}
                {typeof testResult.latency_ms === "number" ? ` · ${testResult.latency_ms}ms` : ""}
              </span>
            </p>
          ) : null}

          <div className="admin-row">
            <Button
              variant="primary"
              loading={busy === "save"}
              disabled={Boolean(busy)}
              onClick={() => void save()}
            >
              保存并立即生效
            </Button>
            <Button
              loading={busy === "test"}
              disabled={Boolean(busy)}
              onClick={() => void runTest()}
            >
              手动测试连接
            </Button>
            {source === "admin" ? (
              <Button
                variant="danger"
                loading={busy === "delete"}
                disabled={Boolean(busy)}
                onClick={() => void resetToEnv()}
              >
                清空后台覆盖（回退环境变量）
              </Button>
            ) : null}
          </div>
        </div>
      )}
    </details>
  );
}
