"use client";

import { useEffect,useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { apiGet, apiPatch, apiPost } from "../api";
import { Badge, Button, ErrorState, Field, LoadingState, Select, TextInput } from "../ui";
import { EvidenceView, type SearchSnapshot } from "./SearchConfigCard";
import { DraftGenerator } from "./PublicationControls";
import { useAdminUnsavedChanges } from "../unsaved";
import WorldCollectionPanel from "./WorldCollectionPanel";
import NewsSourcesPanel from "./NewsSourcesPanel";

const PATH = "/api/admin/world-search/events";
const KEY = ["admin", "world-events"];
interface WorldEvent {
  id: string; title: string; description: string; tags: string[]; starts_at: string | null; ends_at: string | null;
  timezone: string; location: string; status: string; minimum_score: number; revision: number; search_enabled: boolean; snapshot: SearchSnapshot;
  facts?: Record<string, unknown>; sources?: Array<{url: string; title?: string}>; risk_state?: string;
  media?: string[];
  source_images?: Array<{url:string;source_url:string;license:string}>; processing_state?: string;
}
interface Match { persona_id: string; nickname: string; score: number; reasons: string[]; matched: boolean; }
interface Publication { persona_id: string; status: string; reason: string; post_id: string; updated_at: string; }
interface Detail { event: WorldEvent; matches: Match[]; awareness: Array<{ persona_id: string; state: string }>; publications: Publication[]; }
const EMPTY = { title: "", description: "", tags: "", start_at: "", end_at: "", timezone: "Asia/Shanghai", location: "", subjects:"", cause:"", process:"", result:"", sources:"", minimum_score: "40", search_enabled: true };

function localInput(stamp: string | null, zone: string): string {
  if (!stamp) return "";
  const parts = new Intl.DateTimeFormat("sv-SE", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(stamp));
  return parts.replace(" ", "T");
}

function DetailView({ id }: { id: string }) {
  const client=useQueryClient();
  const [generate,setGenerate]=useState(false);
  const [organize,setOrganize]=useState("");
  const [organizing,setOrganizing]=useState(false);
  const query = useQuery({ queryKey: [...KEY, id], queryFn: () => apiGet<Detail>(`${PATH}/${encodeURIComponent(id)}`),refetchInterval:5000 });
  const revision=query.data?.event.revision;
  useEffect(()=>{if(revision!==undefined)void client.invalidateQueries({queryKey:KEY,exact:true});},[client,id,revision]);
  if (query.isPending) return <LoadingState />;
  if (query.isError) return <ErrorState message={String(query.error)} onRetry={() => void query.refetch()} />;
  const data = query.data;
  const names = new Map(data.matches.map((m) => [m.persona_id, m.nickname]));
  const status: Record<string, string> = { aware: "已知情", inactive: "不再关注", published: "已发动态", declined: "选择不发", invalid: "内容未通过", unavailable: "生成暂不可用", processing: "处理中" };
  return <div>
    <p>已知情 {data.awareness.filter((a) => a.state === "aware").length} 人 · {data.event.timezone} · 版本 {data.event.revision}</p>
    <div className="admin-table-wrap"><table className="admin-table"><thead><tr><th>角色</th><th>相关度</th><th>匹配原因</th><th>状态</th></tr></thead><tbody>
      {data.matches.map((m) => <tr key={m.persona_id}><td>{m.nickname}</td><td>{m.score}</td><td>{m.reasons.join("；") || "没有匹配主题"}</td><td>{m.matched ? "已关注" : "未达到门槛"}</td></tr>)}
    </tbody></table></div>
    <h3>联网资料</h3><EvidenceView snapshot={data.event.snapshot} />
    <h3>已确认的结构化事实</h3><p className="admin-muted">风险状态：{data.event.risk_state || "normal"} · 未确认字段保持为空。</p><pre style={{whiteSpace:"pre-wrap"}}>{JSON.stringify(data.event.facts || {},null,2)}</pre>
    {data.event.processing_state?<div><p className="admin-muted">{data.event.processing_state==="organized"?"已完成单条整理":data.event.processing_state==="pending"?"整理未完成，原始新闻已保留，可重试":"来源已保存，结构化要素待整理"}</p><Button loading={organizing} onClick={async()=>{setOrganizing(true);try{const result=await apiPost<{job_id:string}>(`${PATH}/${id}/organize`,{});setOrganize(`整理任务已排队：${result.job_id}。使用模型额度，结果会自动刷新。`);}catch(e){setOrganize(String(e));}finally{setOrganizing(false);}}}>AI 整理此条（使用模型额度）</Button>{organize?<p role="status">{organize}</p>:null}</div>:null}
    <Button onClick={()=>setGenerate(value=>!value)}>{generate?"收起生成选项":"为此事件生成动态"}</Button>{generate?<DraftGenerator defaultSource="world" eventId={id} />:null}
    <h3>发文记录</h3>
    {data.publications.length ? <div className="admin-table-wrap"><table className="admin-table"><thead><tr><th>角色</th><th>结果</th><th>原因</th><th>时间</th></tr></thead><tbody>{data.publications.map((p, i) => <tr key={`${p.persona_id}-${i}`}><td>{names.get(p.persona_id) || p.persona_id}</td><td>{status[p.status] || p.status}</td><td>{p.reason || "—"}</td><td>{new Date(p.updated_at).toLocaleString()}</td></tr>)}</tbody></table></div> : <p className="admin-muted">尚无发文记录；已结束事件的经过验证的新结果也可进入流程。</p>}
  </div>;
}

export default function WorldEventsSection() {
  const client = useQueryClient();
  const query = useQuery({ queryKey: KEY, queryFn: () => apiGet<{ items: WorldEvent[] }>(PATH) });
  const [form, setForm] = useState(EMPTY);
  const [editing, setEditing] = useState("");
  const [opened, setOpened] = useState("");
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [formOpen, setFormOpen] = useState(false);
  const [baseline, setBaseline] = useState(JSON.stringify(EMPTY));
  const dirty = JSON.stringify(form)!==baseline;
  useAdminUnsavedChanges(formOpen && dirty);
  const patch = (key: keyof typeof EMPTY, value: string | boolean) => setForm((current) => ({ ...current, [key]: value }));
  const act = async (name: string, action: () => Promise<void>) => {
    setBusy(name); setError("");
    try { await action(); await client.invalidateQueries({ queryKey: KEY }); }
    catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(""); }
  };
  const save = () => act("save", async () => {
    const payload = { ...form, start_at: form.start_at || null, end_at: form.end_at || null, minimum_score: Number(form.minimum_score), tags: form.tags.split(/[,，\n]/).map((x) => x.trim()).filter(Boolean),
      facts:{...query.data?.items.find(event=>event.id===editing)?.facts,subjects:form.subjects.trim()||null,start_at:form.start_at||null,end_at:form.end_at||null,location:form.location.trim()||null,cause:form.cause.trim()||null,process:form.process.trim()||null,result:form.result.trim()||null},
      sources:form.sources.split("\n").map(url=>url.trim()).filter(Boolean).map(url=>({url})) };
    const result = editing ? await apiPatch<{ event: WorldEvent }>(`${PATH}/${editing}`, payload) : await apiPost<{ event: WorldEvent }>(PATH, payload);
    setOpened(result.event.id); setEditing(""); setForm(EMPTY); setBaseline(JSON.stringify(EMPTY)); setFormOpen(false);
  });
  const edit = (event: WorldEvent) => {
    if (dirty && !window.confirm("放弃未保存的事件修改？")) return;
    const text = (value: unknown) => Array.isArray(value) ? value.join("、") : typeof value === "string" ? value : "";
    const next = {title:event.title,description:event.description,tags:event.tags.join(", "),start_at:localInput(event.starts_at,event.timezone),end_at:localInput(event.ends_at,event.timezone),timezone:event.timezone,location:event.location,
      subjects:text(event.facts?.subjects),cause:text(event.facts?.cause),process:text(event.facts?.process||event.facts?.developments),result:text(event.facts?.result),sources:(event.sources||[]).map(source=>source.url).join("\n"),minimum_score:String(event.minimum_score),search_enabled:event.search_enabled};
    setEditing(event.id);setForm(next);setBaseline(JSON.stringify(next));setFormOpen(true);
  };
  return <div className="admin-col" style={{ gap: 20 }}>
    <WorldCollectionPanel />
    <NewsSourcesPanel />
    <div className="admin-row" style={{justifyContent:"space-between"}}><span className="admin-muted">{query.data?.items.length ?? 0} 个事件 · 来源、匹配与知情记录统一管理</span><Button variant="primary" onClick={()=>{if(dirty && !window.confirm("放弃未保存的事件修改？"))return;setForm(EMPTY);setBaseline(JSON.stringify(EMPTY));setEditing("");setFormOpen(true);}}>新建事件</Button></div>
    {formOpen ? <div className="admin-card">
      <div className="admin-card-head"><h2 className="admin-card-title">{editing ? "编辑世界事件" : "安排世界事件"}</h2></div>
      <p className="admin-muted">让感兴趣的角色知道现实世界发生的事。事件地点不会变成角色所在地；比赛结果等新进展由联网来源提供。</p>
      <div className="admin-form-grid">
        <Field label="事件标题" htmlFor="world-title"><TextInput id="world-title" value={form.title} onChange={(v) => patch("title", v)} /></Field>
        <Field label="主题标签" htmlFor="world-tags" hint="用逗号分隔，如：英雄联盟、电竞、BLG"><TextInput id="world-tags" value={form.tags} onChange={(v) => patch("tags", v)} /></Field>
        <Field label="开始时间" htmlFor="world-start"><TextInput id="world-start" type="datetime-local" value={form.start_at} onChange={(v) => patch("start_at", v)} /></Field>
        <Field label="结束时间" htmlFor="world-end"><TextInput id="world-end" type="datetime-local" value={form.end_at} onChange={(v) => patch("end_at", v)} /></Field>
        <Field label="上述时间的时区" htmlFor="world-zone" hint="IANA 时区，如 Asia/Shanghai、America/New_York"><TextInput id="world-zone" value={form.timezone} onChange={(v) => patch("timezone", v)} /></Field>
        <Field label="事件举办地点" htmlFor="world-location"><TextInput id="world-location" value={form.location} onChange={(v) => patch("location", v)} /></Field>
        <Field label="最低匹配分数（1–100）" htmlFor="world-score"><TextInput id="world-score" type="number" value={form.minimum_score} onChange={(v) => patch("minimum_score", v)} /></Field>
        <Field label="时间段内联网追踪" htmlFor="world-search-enabled"><Select id="world-search-enabled" value={form.search_enabled ? "on" : "off"} onChange={(v) => patch("search_enabled", v === "on")} options={[{ value: "on", label: "按需获取进展" }, { value: "off", label: "只保存事件背景" }]} /></Field>
      </div>
      <Field label="简述与待关注内容" htmlFor="world-description" hint="写已知背景和想跟踪的进展，避免预填尚未确认的赛果。"><textarea id="world-description" className="admin-input" rows={4} value={form.description} onChange={(e) => patch("description", e.target.value)} /></Field>
      <div className="admin-form-grid">
        <Field label="人物 / 机构"><TextInput value={form.subjects} onChange={v=>patch("subjects",v)} placeholder="未确认请留空" /></Field>
        <Field label="起因"><TextInput value={form.cause} onChange={v=>patch("cause",v)} placeholder="未确认请留空" /></Field>
        <Field label="经过"><textarea className="admin-input" rows={3} value={form.process} onChange={e=>patch("process",e.target.value)} /></Field>
        <Field label="结果"><textarea className="admin-input" rows={3} value={form.result} onChange={e=>patch("result",e.target.value)} placeholder="仅填写来源已确认的结果" /></Field>
      </div>
      <Field label="来源链接（每行一条）" hint="时间、地点、人物、起因、经过、结果须有来源；不确定的内容保留为空。修改事实会重算标签与匹配，并取消旧版本待发稿。"><textarea className="admin-input" rows={2} value={form.sources} onChange={e=>patch("sources",e.target.value)} /></Field>
      <div className="admin-row"><Button variant="primary" loading={busy === "save"} disabled={Boolean(busy)} onClick={() => void save()}>保存并自动匹配</Button><Button onClick={() => { if(dirty && !window.confirm("放弃未保存的事件修改？"))return;setEditing(""); setForm(EMPTY);setBaseline(JSON.stringify(EMPTY));setFormOpen(false); }}>取消</Button></div>
    </div> : null}
    {error ? <ErrorState message={error} /> : null}
    {query.isPending ? <LoadingState /> : query.isError ? <ErrorState message={String(query.error)} /> : query.data.items.length === 0 ? <p className="admin-muted">还没有世界事件。</p> : query.data.items.map((event) => <div className="admin-card" key={event.id}>
      <div className="admin-card-head"><h3 className="admin-card-title">{event.title}</h3><Badge tone={event.status === "active" ? "success" : "warn"}>{event.status === "active" ? "已启用" : event.status === "paused" ? "已暂停" : "已取消"}</Badge></div>
      <p>{event.description}</p><p className="admin-muted">{event.starts_at ? new Date(event.starts_at).toLocaleString("zh-CN", { timeZone: event.timezone }) : "开始时间未确认"} — {event.ends_at ? new Date(event.ends_at).toLocaleString("zh-CN", { timeZone: event.timezone }) : "结束时间未确认"}（{event.timezone}）· 门槛 {event.minimum_score} · {event.tags.join("、")}</p>
      {event.processing_state==="source_saved"?<p className="admin-muted">新闻来源已保存 · 标签来自订阅领域 · 事件要素待整理，公开发文需审核；报道时间不等同于事件发生时间。</p>:null}
      {event.source_images?.length?<p className="admin-muted">原文图片：{event.source_images.filter(item=>/^https?:\/\//i.test(item.url)).map((item,i)=><a key={item.url} href={item.url} target="_blank" rel="noopener noreferrer" style={{marginRight:12}}>查看来源图片 {i+1}</a>)}（公开配图另行确认授权）</p>:null}
      <div className="admin-row">{event.media?.filter(path => /^\/media\/[A-Za-z0-9_.-]+$/.test(path)).map(path => <a key={path} href={path} target="_blank" rel="noopener noreferrer"><img src={path} alt={`${event.title}配图`} loading="lazy" style={{ width: 180, height: 120, objectFit: "cover", borderRadius: 8 }} /></a>)}</div>
      {event.sources?.length ? <p className="admin-muted">来源：{event.sources.filter(source => /^https?:\/\//i.test(source.url)).map((source,i) => <a key={source.url} href={source.url} target="_blank" rel="noopener noreferrer" style={{ marginRight: 12 }}>{source.title || `资料 ${i+1}`}</a>)}</p> : null}
      <div className="admin-row">
        <Button onClick={() => setOpened(opened === event.id ? "" : event.id)}>{opened === event.id ? "收起详情" : "匹配、资料与发文"}</Button>
        <Button disabled={Boolean(busy)} loading={busy === event.id} onClick={() => void act(event.id, async () => { await apiPost(`${PATH}/${event.id}/refresh`, {}); setOpened(event.id); })}>刷新匹配与资料</Button>
        <Button disabled={Boolean(busy)} onClick={()=>edit(event)}>编辑</Button>
        {event.status !== "cancelled" ? <Button disabled={Boolean(busy)} onClick={() => void act(event.id, async () => { await apiPatch(`${PATH}/${event.id}`, { status: event.status === "active" ? "paused" : "active" }); })}>{event.status === "active" ? "暂停" : "恢复"}</Button> : null}
        {event.status !== "cancelled" ? <Button variant="danger" disabled={Boolean(busy)} onClick={() => void act(event.id, async () => { await apiPatch(`${PATH}/${event.id}`, { status: "cancelled" }); })}>取消事件</Button> : null}
      </div>
      {opened === event.id ? <DetailView id={event.id} /> : null}
    </div>)}
  </div>;
}
