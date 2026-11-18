"use client";

import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { apiGet, apiPost, apiPut } from "../api";
import { Badge, Button, ErrorState, Field, Select, TextInput } from "../ui";
import { useAdminUnsavedChanges } from "../unsaved";
import { navigateAdmin } from "../unsaved";

interface Policy { posts_per_local_day: number; minimum_gap_hours: number; auto_publish: boolean }
interface CollectionPolicy { enabled: boolean; rounds_per_day: number; schedule_times?: string[]; new_events_per_day: number; field_weights: Record<string, number> }
interface Status {
  settings: Policy; counts: Record<string, number>;
  budget: { day: string; llm_used: number; llm_limit: number; search_used: number; search_limit: number };
  collection: { new_events: number; shortfall?: number; completed_rounds?: number; remaining_rounds?: number; domain_counts?: Record<string,number>; settings: CollectionPolicy; rounds: Array<{ slot: number; status: string; reason?: string }> };
}
const KEY = ["admin", "publication-status"];

export function PublicationControls({ mode = "publication" }: { mode?: "collection" | "publication" }) {
  const client = useQueryClient();
  const query = useQuery({ queryKey: KEY, queryFn: () => apiGet<Status>("/api/admin/posts/status"), refetchInterval: 30_000 });
  const [draft, setDraft] = useState<Status | null>(() => query.data ? structuredClone(query.data) : null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [edited, setEdited] = useState(false);
  const [timesText, setTimesText] = useState<string | null>(null);
  useAdminUnsavedChanges(edited);
  useEffect(() => { if (query.data && !edited) setDraft(structuredClone(query.data)); }, [query.data, edited]);
  const live = query.data;
  if (query.isError) return <ErrorState message={String(query.error)} onRetry={() => void query.refetch()} />;
  if (!draft || !live) return null;
  const update = (change: (next: Status) => void) => { setEdited(true); setDraft((old) => { if (!old) return old; const next = structuredClone(old); change(next); return next; }); };
  const act = async (save: boolean) => {
    setBusy(true); setError(""); setMessage("");
    try {
      if (save) {
        await apiPut("/api/admin/posts/settings", mode === "publication" ? { publisher: draft.settings } : {
          collection: draft.collection.settings, budget: { llm_limit: draft.budget.llm_limit, search_limit: draft.budget.search_limit } });
        setEdited(false);
        setTimesText(null);
        setMessage(mode === "publication" ? "发布规则已保存。" : "采集与后台次数上限已保存。");
      } else {
        const result = await apiPost<{ job_id: string }>("/api/admin/world-search/collect", {});
        setMessage(`采集任务已排队：${result.job_id}。请在世界事件页查看实时进度与结果。`);
      }
      await client.invalidateQueries({ queryKey: KEY });
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(false); }
  };
  return <div className="admin-card">
    <div className="admin-card-head"><h2 className="admin-card-title">{mode === "publication" ? "动态发布频率" : "采集计划与后台预算"}</h2><Badge tone="info">上海运营日 {live.budget.day}</Badge></div>
    <p className="admin-muted">今日模型请求 {live.budget.llm_used}/{live.budget.llm_limit} · 搜索 {live.budget.search_used}/{live.budget.search_limit} · 新世界事件 {live.collection.new_events}/{live.collection.settings.new_events_per_day}。达到上限后保留待处理状态。</p>
    <p className="admin-muted">手动、生活和世界动态共用角色当地日上限与最短间隔；补跑不会集中补发。世界动态必须配有授权图片。</p>
    <div className="admin-form-grid">
      {mode === "publication" ? <>
      <Field label="每个角色每天最多（1–10，默认2）" htmlFor="publication-day-cap"><TextInput id="publication-day-cap" type="number" value={String(draft.settings.posts_per_local_day)} onChange={(v) => update((d) => { d.settings.posts_per_local_day = Number(v); })} /></Field>
      <Field label="两次发布至少间隔（0.5–24小时，默认4）" htmlFor="publication-gap"><TextInput id="publication-gap" type="number" value={String(draft.settings.minimum_gap_hours)} onChange={(v) => update((d) => { d.settings.minimum_gap_hours = Number(v); })} /></Field>
      <Field label="正常内容发布方式" htmlFor="publication-auto"><Select id="publication-auto" value={draft.settings.auto_publish ? "auto" : "review"} onChange={(v) => update((d) => { d.settings.auto_publish = v === "auto"; })} options={[{ value: "auto", label: "审核通过后自动发布" }, { value: "review", label: "全部提交人工审核" }]} /></Field>
      </> : <>
      <Field label="自动采集" htmlFor="collection-enabled"><Select id="collection-enabled" value={draft.collection.settings.enabled ? "on" : "off"} onChange={(v) => update((d) => { d.collection.settings.enabled = v === "on"; })} options={[{ value: "on", label: "启用" }, { value: "off", label: "暂停" }]} /></Field>
      <Field label="每天采集时间（Asia/Shanghai）" htmlFor="collection-times" hint="用逗号分隔，例如 09:00, 15:00, 21:00；每天最多24次。"><TextInput id="collection-times" value={timesText ?? (draft.collection.settings.schedule_times?.length ? draft.collection.settings.schedule_times : Array.from({length:draft.collection.settings.rounds_per_day},(_,i)=>`${String(Math.floor(i*1440/draft.collection.settings.rounds_per_day/60)).padStart(2,"0")}:${String(Math.floor(i*1440/draft.collection.settings.rounds_per_day)%60).padStart(2,"0")}`)).join(", ")} onChange={(v) => { setTimesText(v); update((d) => { d.collection.settings.schedule_times = v.split(/[,，\s]+/).filter(Boolean); }); }} /></Field>
      <Field label="每天新事件上限（1–200，默认20）" htmlFor="collection-events"><TextInput id="collection-events" type="number" value={String(draft.collection.settings.new_events_per_day)} onChange={(v) => update((d) => { d.collection.settings.new_events_per_day = Number(v); })} /></Field>
      <Field label="后台模型请求次数上限" htmlFor="publication-llm"><TextInput id="publication-llm" type="number" value={String(draft.budget.llm_limit)} onChange={(v) => update((d) => { d.budget.llm_limit = Number(v); })} /></Field>
      <Field label="后台搜索尝试次数上限" htmlFor="publication-search"><TextInput id="publication-search" type="number" value={String(draft.budget.search_limit)} onChange={(v) => update((d) => { d.budget.search_limit = Number(v); })} /></Field>
      {Object.entries(draft.collection.settings.field_weights).map(([field, weight]) => <Field key={field} label={`领域权重 · ${field}`} htmlFor={`collection-weight-${field}`}><TextInput id={`collection-weight-${field}`} type="number" value={String(weight)} onChange={(v) => update((d) => { d.collection.settings.field_weights[field] = Number(v); })} /></Field>)}
      </>}
    </div>
    <div className="admin-row"><Button variant="primary" loading={busy} onClick={() => void act(true)}>保存{mode === "publication" ? "发布规则" : "采集设置"}</Button>{mode === "collection" ? <><Button disabled={busy} onClick={() => void act(false)}>一键采集</Button><Button onClick={()=>navigateAdmin("#/world/events")}>查看采集进度</Button></> : null}<Button disabled={busy || !edited} onClick={() => { setEdited(false); setTimesText(null); setDraft(structuredClone(live)); setMessage(""); }}>还原未保存改动</Button></div>
    {mode === "collection" && live.collection.rounds.length ? <p className="admin-muted">{live.collection.rounds.map((round) => `第${round.slot + 1}轮：${round.status}${round.reason ? `（${round.reason}）` : ""}`).join(" · ")}</p> : null}
    {mode === "collection" ? <div className="admin-card"><h3 className="admin-card-title">今日实际供给</h3><p className="admin-muted">已完成 {live.collection.completed_rounds ?? live.collection.rounds.filter(round => round.status === "done").length} 轮 · 剩余 {live.collection.remaining_rounds ?? "—"} 轮 · 距新事件上限 {live.collection.shortfall ?? Math.max(0,live.collection.settings.new_events_per_day-live.collection.new_events)} 条。来源不足时保留缺口。</p><div className="admin-row">{Object.entries(live.collection.domain_counts || {}).map(([field,count])=><Badge key={field}>{field} · {count} 条</Badge>)}</div></div> : null}
    {message ? <p role="status">{message}</p> : null}{error ? <ErrorState message={error} /> : null}
  </div>;
}

export function DraftGenerator({ defaultSource = "life", eventId = "" }: { defaultSource?: "life" | "world"; eventId?: string }) {
  const client = useQueryClient();
  const query = useQuery({ queryKey: ["admin", "posts", "personas"], queryFn: () => apiGet<{ items: Array<{ id: string; nickname: string }> }>("/api/admin/posts/personas") });
  const [source, setSource] = useState(defaultSource);
  const [selected, setSelected] = useState<string[]>([]);
  const [count, setCount] = useState("3");
  const [mode, setMode] = useState("random");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const submit = async () => {
    setBusy(true); setError(""); setMessage("");
    try {
      const result = await apiPost<{ job_id: string }>("/api/admin/posts/generate", { source,
        persona_ids: mode === "selected" ? selected : [], random_n: mode === "random" ? Number(count) : 0,
        event_ids: eventId && source === "world" ? [eventId] : [] });
      setMessage(`已排入后台任务 ${result.job_id}。生成后可在动态队列查看，未通过或没有可说内容时会保留原因。`);
      await client.invalidateQueries({ queryKey: ["admin", "posts"] });
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(false); }
  };
  return <div className="admin-card">
    <h3 className="admin-card-title">生成角色动态草稿{eventId ? " · 当前事件" : ""}</h3>
    <p className="admin-muted">生活内容使用今日公开日程；世界内容只分享已验证的新进展，知情不等于参与。生成任务与日常维护共用次数上限。</p>
    <div className="admin-form-grid">
      <Field label="内容来源" htmlFor={`generate-source-${eventId}`}><Select id={`generate-source-${eventId}`} value={source} onChange={(v) => setSource(v as "life" | "world")} options={[{ value: "life", label: "生活日程" }, { value: "world", label: "世界事件" }]} /></Field>
      <Field label="角色选择方式" htmlFor={`generate-mode-${eventId}`}><Select id={`generate-mode-${eventId}`} value={mode} onChange={setMode} options={[{ value: "random", label: "随机 N 个角色" }, { value: "selected", label: "指定角色" }]} /></Field>
      {mode === "random" ? <Field label="随机数量（1–20）" htmlFor={`generate-count-${eventId}`}><TextInput id={`generate-count-${eventId}`} type="number" value={count} onChange={setCount} /></Field> : <Field label="指定角色（最多20个）" htmlFor={`generate-people-${eventId}`}><select id={`generate-people-${eventId}`} className="admin-input" multiple value={selected} onChange={(e) => setSelected(Array.from(e.target.selectedOptions, (option) => option.value))} style={{ minHeight: 120 }}>{query.data?.items.map((person) => <option key={person.id} value={person.id}>{person.nickname}</option>)}</select></Field>}
    </div>
    <Button variant="primary" loading={busy} disabled={query.isPending || (mode === "selected" && !selected.length)} onClick={() => void submit()}>排队生成草稿</Button>
    {message ? <p role="status">{message} <Button size="sm" onClick={()=>navigateAdmin("#/system/jobs")}>查看生成结果</Button></p> : null}{error || query.isError ? <ErrorState message={error || String(query.error)} /> : null}
  </div>;
}
