"use client";

import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { apiGet, apiPost, apiPut } from "../api";
import { useAdminUnsavedChanges } from "../unsaved";
import { Badge, Button, ErrorState, Field, LoadingState, Select, TextInput } from "../ui";

interface SearchSettings {
  enabled: boolean;
  native_protocol: string;
  has_fallback_key: boolean;
  key_source: string;
  cache_seconds: number;
  timeout_seconds: number;
  daily_limit: number;
  max_results: number;
}
export interface SearchSource { url: string; title: string; content: string; published_at?: string; observed_at?: string; }
export interface SearchSnapshot { status: string; provider?: string; fetched_at?: string; sources?: SearchSource[]; cached?: boolean; }
const PATH = "/api/admin/world-search";
const KEY = ["admin", "web-search", "config"];
const PROTOCOLS = [
  { value: "auto", label: "自动识别官方端点" },
  { value: "deepseek_search", label: "DeepSeek Search API（复用 LLM Key）" },
  { value: "openai_responses", label: "OpenAI Responses web_search" },
  { value: "dashscope", label: "DashScope enable_search" },
  { value: "perplexity", label: "Perplexity citations" },
  { value: "disabled", label: "仅使用备用搜索" },
];

export function EvidenceView({ snapshot }: { snapshot?: SearchSnapshot }) {
  if (!snapshot?.status) return <p className="admin-muted">尚未获取联网资料。</p>;
  const labels: Record<string, string> = { ok: "已获取来源", unavailable: "搜索暂不可用", no_evidence: "未获取到有效来源", disabled: "联网已关闭", outside_window: "追踪时间段外", stale: "资料已过期", budget_exhausted: "今日搜索预算已用完", invalid_query: "查询包含私人信息，已拦截", not_searched: "尚未联网" };
  return <div>
    <p><Badge tone={snapshot.status === "ok" ? "success" : "warn"}>{labels[snapshot.status] || snapshot.status}</Badge>{" "}
      {snapshot.provider === "free_news" ? "免费新闻订阅来源" : snapshot.provider === "websearch" ? "独立 WebSearch 资源池" : snapshot.provider === "native" ? "模型原生搜索" : snapshot.provider === "tavily" ? "Tavily 备用搜索" : ""}
      {snapshot.cached ? " · 使用缓存" : ""}{snapshot.fetched_at ? ` · ${new Date(snapshot.fetched_at).toLocaleString()}` : ""}</p>
    {(snapshot.sources || []).map((source) => <div key={source.url} style={{ marginBottom: 12 }}>
      <a href={source.url} target="_blank" rel="noopener noreferrer">{source.title || source.url}</a>
      {source.published_at ? <span className="admin-muted"> · 发布于 {new Date(source.published_at).toLocaleString()}</span> : null}
      <p className="admin-muted" style={{ whiteSpace: "pre-wrap" }}>{source.content.slice(0, 1200)}</p>
    </div>)}
  </div>;
}

export default function SearchConfigCard() {
  const query = useQuery({ queryKey: KEY, queryFn: () => apiGet<SearchSettings>(`${PATH}/config`) });
  const client = useQueryClient();
  const [draft, setDraft] = useState<Partial<SearchSettings>>({});
  const [key, setKey] = useState("");
  const [testQuery, setTestQuery] = useState("英雄联盟 最新比赛进展");
  const [result, setResult] = useState<SearchSnapshot>();
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  useAdminUnsavedChanges(Boolean(key)||Object.keys(draft).length>0);
  const data = query.data;
  const values = { ...data, ...draft };
  const act = async (type: string, action: () => Promise<void>) => {
    setBusy(type); setError("");
    try { await action(); } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(""); }
  };
  return <div className="admin-card">
    <div className="admin-card-head"><h2 className="admin-card-title">联网搜索</h2></div>
    <p className="admin-muted">聊天、通话、世界采集与配图共用。启用独立 WebSearch 资源池后使用搜索专属密钥；资源池关闭时可人工回退到原生搜索与备用配置。搜索图片只有明确来源和可用授权才会入库，否则使用授权图库或等待人工补图。</p>
    {query.isPending ? <LoadingState /> : query.isError ? <ErrorState message={String(query.error)} onRetry={() => void query.refetch()} /> : <>
      <div className="admin-form-grid">
        <Field label="联网开关" htmlFor="search-enabled"><Select id="search-enabled" value={values.enabled ? "on" : "off"} onChange={(v) => setDraft((x) => ({ ...x, enabled: v === "on" }))} options={[{ value: "on", label: "按需联网" }, { value: "off", label: "关闭" }]} /></Field>
        <Field label="模型原生联网协议" htmlFor="search-protocol" hint="普通文本回答不算联网。代理网关需明确选择所支持协议。"><Select id="search-protocol" value={values.native_protocol || "auto"} onChange={(v) => setDraft((x) => ({ ...x, native_protocol: v }))} options={PROTOCOLS} /></Field>
        <Field label="Tavily 备用 API Key" htmlFor="search-key" hint={data?.key_source === "env" ? "当前由服务器环境变量提供；后台密钥不会覆盖环境变量。" : data?.has_fallback_key ? "已保存；留空保留当前密钥。" : "未配置；没有原生搜索时会保持未知，不编造事实。"}>
          <TextInput id="search-key" type="password" value={key} onChange={setKey} placeholder="仅输入新 Key" />
        </Field>
        {([{ key: "cache_seconds", label: "资料刷新间隔（秒）" }, { key: "timeout_seconds", label: "搜索总超时（秒）" }, { key: "daily_limit", label: "每日查询预算" }, { key: "max_results", label: "最多来源数" }] as const).map((field) => <Field label={field.label} key={field.key} htmlFor={`search-${field.key}`}>
          <TextInput id={`search-${field.key}`} type="number" value={String(values[field.key] ?? "")} onChange={(v) => setDraft((x) => ({ ...x, [field.key]: Number(v) }))} />
        </Field>)}
      </div>
      <div className="admin-row" style={{ marginTop: 12 }}>
        <Button variant="primary" loading={busy === "save"} disabled={Boolean(busy)} onClick={() => void act("save", async () => {
          await apiPut(`${PATH}/config`, { ...draft, ...(key ? { fallback_key: key } : {}) });
          setKey(""); setDraft({}); await client.invalidateQueries({ queryKey: KEY });
        })}>保存配置</Button>
        {data?.has_fallback_key && data.key_source !== "env" ? <Button disabled={Boolean(busy)} onClick={() => void act("clear", async () => { await apiPut(`${PATH}/config`, { clear_fallback_key: true }); await client.invalidateQueries({ queryKey: KEY }); })}>移除备用 Key</Button> : null}
      </div>
      <hr className="admin-divider" />
      <Field label="搜索测试（使用已保存配置）" htmlFor="search-test"><TextInput id="search-test" value={testQuery} onChange={setTestQuery} /></Field>
      <Button loading={busy === "test"} disabled={Boolean(busy) || !testQuery.trim()} onClick={() => void act("test", async () => { setResult(await apiPost<SearchSnapshot>(`${PATH}/test`, { query: testQuery })); })}>测试搜索并查看来源</Button>
      {result ? <EvidenceView snapshot={result} /> : null}
    </>}
    {error ? <ErrorState message={error} /> : null}
  </div>;
}
