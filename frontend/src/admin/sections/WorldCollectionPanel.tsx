"use client";

import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { apiGet, apiPost, apiPut } from "../api";
import { Badge, Button, ErrorState, Field, Select, TextInput } from "../ui";
import { useAdminUnsavedChanges } from "../unsaved";

const PATH = "/api/admin/world-search";
export const COLLECTION_KEY = ["admin", "world-collection"];
export const COLLECTION_REASONS: Record<string, string> = {
  budget_exhausted: "今日后台搜索或模型额度已用完；次日恢复，也可在采集节奏中调整上限。",
  no_evidence: "搜索没有返回有效来源，请检查搜索配置或稍后重试。",
  search_unavailable: "搜索服务请求失败，请到 API 与密钥中测试联网搜索。",
  search_configuration: "搜索配置不可用，请检查联网搜索设置。",
  search_disabled: "联网搜索已关闭，请先在 API 与密钥中启用。",
  model_unavailable: "尚未配置可用的模型，请检查 LLM 号池。",
  no_new_events: "已完成检索，没有发现可入库的新事件（已过滤重复或无来源内容）。",
  daily_quota: "今日新事件数已达到设定上限。",
  malformed_extraction: "模型未返回有效的事件结构，请重试或检查模型。",
  collection_failed: "事件整理失败，请检查模型服务后重新采集。",
  feeds_unavailable: "本轮新闻源均未返回可用资料，已保留原有新闻；请查看各新闻源状态，稍后会自动重试。",
  already_running: "已有采集任务正在执行。",
  already_completed: "该次采集已经完成。",
  cancelled: "采集已取消。",
  retry_limit: "本轮连续失败，已停止自动重试；可以手动重新采集。",
};
interface Outcome { new_events?: number; images?: number; missing_images?: number; source_images?: number; status?: string; reason?: string }
interface CollectionState {
  timezone: string; new_events: number; schedule_times: string[]; next_run_at: string | null; blocked_reason?: string;
  settings: { enabled: boolean; new_events_per_day: number; collector?: string };
  budget: { llm_used: number; llm_limit: number; search_used: number; search_limit: number };
  last_run?: { updated_at: string; new_events: number; status: string; reason?: string } | null;
  job?: { id: string; status: string; run_after?: number; updated_at: number; result: Outcome; last_error?: string } | null;
}
const stamp = (value: string | null | undefined) => value ? new Date(value).toLocaleString("zh-CN") : "—";

export default function WorldCollectionPanel() {
  const client = useQueryClient();
  const query = useQuery({ queryKey: COLLECTION_KEY, queryFn: () => apiGet<CollectionState>(`${PATH}/collection`),
    refetchInterval: (q) => ["queued", "running"].includes(q.state.data?.job?.status || "") || q.state.data?.last_run?.status === "running" ? 2_000 : 30_000 });
  const [draft, setDraft] = useState<{ enabled?: boolean; times?: string; quota?: string; collector?: string }>({});
  const [expanded, setExpanded] = useState(false);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const dirty = Object.keys(draft).length > 0;
  useAdminUnsavedChanges(dirty);
  const data = query.data;
  const lastUpdate = data?.last_run?.updated_at;
  const jobUpdate = data?.job?.updated_at;
  const lastStatus = data?.last_run?.status;
  const jobStatus = data?.job?.status;
  const eventCount = data?.new_events;
  useEffect(() => { void client.invalidateQueries({ queryKey: ["admin", "world-events"] }); }, [client, lastUpdate, jobUpdate, lastStatus, jobStatus, eventCount]);
  const active = ["queued", "running", "retry"].includes(data?.job?.status || "") || data?.last_run?.status === "running";
  const act = async (action: "collect" | "save") => {
    setBusy(action); setError(""); setMessage("");
    try {
      if (action === "collect") {
        await apiPost(`${PATH}/collect`, {});
        setMessage("采集任务已提交，可在此查看执行结果。");
      } else if (data) {
        const times = (draft.times ?? data.schedule_times.join(", ")).split(/[,，\s]+/).filter(Boolean);
        if (!times.length) throw new Error("请至少填写一个每天采集时间。");
        await apiPut(`${PATH}/collection`, { enabled: draft.enabled ?? data.settings.enabled, schedule_times: times,
          new_events_per_day: Number(draft.quota ?? data.settings.new_events_per_day),collector:draft.collector??data.settings.collector??"free_news" });
        setDraft({}); setMessage("自动采集计划已保存。");
        await client.invalidateQueries({ queryKey: ["admin", "publication-status"] });
      }
      await query.refetch();
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(""); }
  };
  const job = data?.job;
  const result = job?.result;
  const free=data?.settings.collector!=="websearch";
  const jobLabels: Record<string,string> = { queued: "等待后台执行", running: free?"正在读取新闻源并保存新闻":"正在搜索、整理事件与获取图片", retry: "任务等待重试", failed: "采集任务失败", cancelled: "采集已取消" };
  return <div className="admin-card">
    <div className="admin-card-head"><h2 className="admin-card-title">采集现实世界事件</h2><Button variant="primary" loading={busy === "collect" || active} disabled={Boolean(busy) || active || !data} onClick={() => void act("collect")}>一键采集</Button></div>
    <p className="admin-muted">{free?"直接读取免费 RSS / Atom，来源不足时由 GDELT 补充。先保存新闻、原文链接和来源图片，再匹配角色；采集阶段无需模型整理，重复新闻自动过滤。":"使用已配置的联网搜索和模型整理事件；图片不可用时保留文字。"}</p>
    {data ? <>
      <p>今日新增 {data.new_events}/{data.settings.new_events_per_day} 条 · 搜索 {data.budget.search_used}/{data.budget.search_limit} · 模型 {data.budget.llm_used}/{data.budget.llm_limit}</p>
      <p className="admin-muted">自动采集：{data.settings.enabled ? `每天 ${data.schedule_times.join("、")}（${data.timezone}）` : "已暂停"}。下次执行：{data.settings.enabled ? stamp(data.next_run_at) : "暂停中；仍可手动采集"}（显示为当前设备时间，后台空闲时执行）。</p>
      {data.last_run ? <p className="admin-muted">上次执行：{stamp(data.last_run.updated_at)} · 新增 {data.last_run.new_events} 条{data.last_run.reason ? ` · ${COLLECTION_REASONS[data.last_run.reason] || data.last_run.reason}` : ""}</p> : <p className="admin-muted">尚未执行采集。</p>}
      {data.blocked_reason ? <p role="status">{COLLECTION_REASONS[data.blocked_reason] || data.blocked_reason}</p> : null}
      {job ? <div role="status"><Badge tone={job.status === "done" && result?.status === "done" ? "success" : "info"}>{job.status === "done" ? result?.status === "done" ? "采集完成" : "本次未完成采集" : jobLabels[job.status] || job.status}</Badge>{job.status === "done" ? <p>新增 {result?.new_events ?? 0} 条 · {free?`来源带图 ${result?.source_images??0} 条`:`配图 ${result?.images ?? 0} 条`}{result?.missing_images ? free?" · 原文图片仅供查看来源，公开发文时使用授权配图":` · ${result.missing_images} 条暂未获取到配图，文字已保存` : ""}。{result?.reason ? COLLECTION_REASONS[result.reason] || result.reason : ""}</p> : null}</div> : null}
      {job?.status === "retry" ? <p className="admin-muted">计划重试：{job.run_after ? new Date(job.run_after*1000).toLocaleString("zh-CN") : "等待后台空闲"} <Button size="sm" disabled={Boolean(busy)} onClick={async () => { setBusy("cancel"); setError(""); try { await apiPost(`/api/admin/jobs/${job.id}/cancel`,{}); await query.refetch(); } catch(e) { setError(e instanceof Error ? e.message : String(e)); } finally { setBusy(""); } }}>取消等待</Button></p> : null}
      <Button size="sm" onClick={() => setExpanded(v => !v)}>{expanded ? "收起定时设置" : "设置自动采集时间"}</Button>
      {expanded ? <div className="admin-col" style={{ gap: 12, marginTop: 16 }}>
        <Field label="采集来源"><Select value={draft.collector??data.settings.collector??"free_news"} onChange={collector=>setDraft(d=>({...d,collector}))} options={[{value:"free_news",label:"免费 RSS / Atom ＋ GDELT（推荐）"},{value:"websearch",label:"联网搜索 ＋ 模型整理"}]}/></Field>
        <Field label="自动采集"><Select value={(draft.enabled ?? data.settings.enabled) ? "on" : "off"} onChange={v => setDraft(d => ({ ...d, enabled: v === "on" }))} options={[{ value:"on",label:"启用" },{ value:"off",label:"暂停" }]} /></Field>
        <Field label="每天采集时间（Asia/Shanghai）" htmlFor="world-collection-times" hint="用逗号分隔，例如 09:00, 15:00, 21:00；每天最多24次。"><TextInput id="world-collection-times" value={draft.times ?? data.schedule_times.join(", ")} onChange={times => setDraft(d => ({ ...d,times }))} /></Field>
        <Field label="每天新事件上限（1–200）" htmlFor="world-collection-quota"><TextInput id="world-collection-quota" type="number" value={draft.quota ?? String(data.settings.new_events_per_day)} onChange={quota => setDraft(d => ({ ...d,quota }))} /></Field>
        <div className="admin-row"><Button loading={busy === "save"} disabled={Boolean(busy) || !dirty} onClick={() => void act("save")}>保存定时设置</Button><Button disabled={!dirty || Boolean(busy)} onClick={() => setDraft({})}>还原未保存改动</Button></div>
      </div> : null}
    </> : query.isError ? <ErrorState message={String(query.error)} onRetry={() => void query.refetch()} /> : <p className="admin-muted">正在读取采集状态…</p>}
    {message ? <p role="status">{message}</p> : null}{error ? <ErrorState message={error} /> : null}
  </div>;
}
