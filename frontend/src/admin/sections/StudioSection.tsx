"use client";

import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { apiGet, apiPost, apiPut, requestBlobPost } from "../api";
import { SpeechDnaEditor, type SpeechDnaValue } from "../speechDna";
import { AudioPreview, Badge, Button, EmptyState, ErrorState, Field, LoadingState, Select, TextArea, TextInput, ToastStack, useToasts } from "../ui";

interface PersonaRow { id: string; nickname: string; occupation?: string; status?: string }
interface Payload {
  nickname?: string; occupation?: string; timezone?: string; birthday?: string;
  language?: string; gender?: string; country?: string; city?: string;
  bio?: string; personality?: string; interests?: string[];
  voice_id?: string; fish_voice_id?: string; speech_dna?: SpeechDnaValue;
  avatar_seed?: string; avatar_style?: string;
}
interface Draft { id: string; persona_id: string; step: number; payload: Payload; revision: number; preview_revision: number; status: string; preview?: Preview }
interface Entry { kind: string; title: string; start_at: string; end_at: string }
interface Preview { local_date: string; timezone: string; entries: Entry[] }
interface Voice { reference_id: string; name?: string; language?: string; gender?: string }
interface Result { ok?: boolean; issues?: string[]; draft: Draft; schedule?: Preview; persona_id?: string }
const base = "/api/admin/workshop/drafts";
const steps = ["身份", "个性与简介", "表达与声音", "日程与激活"];
const languages = ["en", "zh", "ja", "ko", "de", "es", "it", "pt", "fr"];
function checked<T extends { ok?: boolean; issues?: string[] }>(value: T): T {
  if (value.ok === false) throw new Error(value.issues?.join("；") || "操作失败");
  return value;
}

export default function StudioSection() {
  const queryClient = useQueryClient();
  const { toasts, push } = useToasts();
  const [draft, setDraft] = useState<Draft | null>(null);
  const [form, setForm] = useState<Payload>({});
  const [step, setStep] = useState(1);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [busy, setBusy] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [error, setError] = useState("");
  const [search, setSearch] = useState("");
  const [interestText, setInterestText] = useState("");
  const roles = useQuery({ queryKey: ["workshop", "roles"], queryFn: () => apiGet<{ personas: PersonaRow[] }>("/api/admin/personas?limit=300") });
  const drafts = useQuery({ queryKey: ["workshop", "drafts"], queryFn: () => apiGet<{ drafts: Draft[] }>(base) });
  const voices = useQuery({ queryKey: ["workshop", "voices"], queryFn: () => apiGet<{ voices: Voice[] }>("/api/admin/voice-pool"), staleTime: 60_000 });
  function adopt(next: Draft) {
    setDraft(next); setForm(next.payload); setStep(Math.min(next.step, 4)); setPreview(next.preview?.entries ? next.preview : null); setDirty(false); setError("");
    setInterestText((next.payload.interests ?? []).join(", "));
  }
  function change<K extends keyof Payload>(key: K, value: Payload[K]) {
    setForm(current => ({ ...current, [key]: value })); setDirty(true); setPreview(null);
  }
  async function action(run: () => Promise<void>) {
    setBusy(true); setError("");
    try { await run(); } catch (cause) { setError(cause instanceof Error ? cause.message : "操作失败"); }
    finally { setBusy(false); }
  }
  async function create(personaId = "") {
    await action(async () => {
      adopt(checked(await apiPost<Result>(base, { persona_id: personaId })).draft);
      await queryClient.invalidateQueries({ queryKey: ["workshop", "drafts"] });
    });
  }
  async function resume(id: string) { await action(async () => adopt(checked(await apiGet<Result>(`${base}/${id}`)).draft)); }
  async function save() {
    if (!draft) return;
    await action(async () => {
      const values = { ...form, ...(step === 3 ? { speech_dna: form.speech_dna ?? { verbosity: "short" } } : {}) };
      adopt(checked(await apiPut<Result>(`${base}/${draft.id}/steps/${step}`, values)).draft);
      setStep(Math.min(step + 1, 4));
      push("草稿已保存", "info");
      await queryClient.invalidateQueries({ queryKey: ["workshop", "drafts"] });
    });
  }
  async function showPreview() {
    if (!draft) return;
    await action(async () => {
      const result = checked(await apiPost<Result>(`${base}/${draft.id}/preview`));
      setDraft(result.draft); setPreview(result.schedule ?? null);
    });
  }
  async function activate() {
    if (!draft) return;
    await action(async () => {
      const result = checked(await apiPost<Result>(`${base}/${draft.id}/activate`));
      adopt(result.draft); push(draft.persona_id ? "角色资料已更新，原有关系与聊天保留" : "角色已激活", "info");
      await queryClient.invalidateQueries({ queryKey: ["workshop"] });
    });
  }
  const selectedVoices = (voices.data?.voices ?? []).filter(v => !v.language || v.language === form.language);
  const active = draft?.status === "activated";
  const locked = busy || active;
  function input(key: keyof Payload, label: string, placeholder?: string, type: "text" | "date" = "text") {
    return <Field label={label} htmlFor={`workshop-${key}`} key={key}><TextInput id={`workshop-${key}`} type={type} value={String(form[key] ?? "")} onChange={value => change(key, value as never)} placeholder={placeholder} disabled={locked} /></Field>;
  }
  return <section className="admin-section">
    <ToastStack toasts={toasts} />
    <div className="admin-section-head">
      <div><h1 className="admin-section-title">角色工坊</h1><p className="admin-section-desc">一次打磨一个角色。逐步保存草稿，预览日程后激活。</p></div>
      <Button variant="primary" disabled={busy || dirty} onClick={() => void create()}>新建角色草稿</Button>
    </div>
    {error ? <ErrorState message={error} /> : null}
    <div className="admin-grid-2">
      <aside className="admin-card">
        <h2 className="admin-card-title">继续创作</h2>
        {drafts.isLoading ? <LoadingState /> : null}
        {drafts.isError ? <ErrorState message="草稿加载失败" onRetry={() => void drafts.refetch()} /> : null}
        {(drafts.data?.drafts ?? []).map(item => <div key={item.id} className="admin-card-head"><span>{item.payload.nickname || "未命名角色"} <Badge>第 {Math.min(item.step, 4)} 步</Badge></span><Button disabled={busy || dirty} size="sm" onClick={() => void resume(item.id)}>继续编辑</Button></div>)}
        <h2 className="admin-card-title" style={{ marginTop: 24 }}>已有角色</h2>
        <Field label="查找角色" htmlFor="workshop-search"><TextInput id="workshop-search" value={search} onChange={setSearch} type="search" /></Field>
        {roles.isLoading ? <LoadingState /> : null}
        {roles.isError ? <ErrorState message="角色列表加载失败" onRetry={() => void roles.refetch()} /> : null}
        {(roles.data?.personas ?? []).filter(p => `${p.nickname} ${p.occupation ?? ""}`.toLowerCase().includes(search.toLowerCase())).map(persona => <div className="admin-card-head" key={persona.id}><span><strong>{persona.nickname}</strong><span className="admin-muted"> · {persona.occupation || "尚未填写职业"}</span></span><Button size="sm" disabled={busy || dirty} onClick={() => void create(persona.id)}>编辑</Button></div>)}
      </aside>
      <div className="admin-card">
        {!draft ? <EmptyState title="从一份草稿开始" description="新建角色，或从左侧选择已有角色。草稿保存在服务端，离开后可以继续。" /> : <>
          <div className="admin-card-head"><h2 className="admin-card-title">{form.nickname || "新角色"}</h2><Badge>{active ? "已激活" : dirty ? "有未保存修改" : "已保存"}</Badge></div>
          <nav aria-label="角色创作步骤" className="admin-section-actions" style={{ flexWrap: "wrap", marginBottom: 24 }}>
            {steps.map((title, index) => <button type="button" key={title} className="admin-btn" aria-current={step === index + 1 ? "step" : undefined} data-variant={step === index + 1 ? "primary" : undefined} disabled={busy || dirty || index + 1 > draft.step} onClick={() => { setStep(index + 1); setPreview(null); }}>{index + 1}. {title}</button>)}
          </nav>
          {step === 1 ? <div className="admin-form-grid">
            {input("nickname", "昵称")}{input("occupation", "职业")}{input("timezone", "IANA 时区", "Asia/Shanghai")}{input("birthday", "生日", undefined, "date")}{input("country", "国家 / 地区")}{input("city", "城市")}
            <Field label="母语" htmlFor="workshop-language"><Select id="workshop-language" value={form.language ?? ""} onChange={value => change("language", value)} disabled={locked} options={[{ value: "", label: "选择语言" }, ...languages.map(value => ({ value, label: value }))]} /></Field>
            <Field label="性别" htmlFor="workshop-gender"><Select id="workshop-gender" value={form.gender ?? ""} onChange={value => change("gender", value)} disabled={locked} options={[{ value: "", label: "请选择" }, { value: "female", label: "女" }, { value: "male", label: "男" }, { value: "nonbinary", label: "非二元" }]} /></Field>
            {input("avatar_seed", "头像种子", "空白使用角色默认头像")}
          </div> : null}
          {step === 2 ? <>
            <Field label="简介" htmlFor="workshop-bio"><TextArea id="workshop-bio" value={form.bio ?? ""} onChange={value => change("bio", value)} rows={4} disabled={locked} /></Field>
            <Field label="个性" htmlFor="workshop-personality"><TextArea id="workshop-personality" value={form.personality ?? ""} onChange={value => change("personality", value)} rows={3} disabled={locked} /></Field>
            <Field label="兴趣标签" htmlFor="workshop-interests" hint="以逗号分隔"><TextInput id="workshop-interests" value={interestText} onChange={value => { setInterestText(value); change("interests", value.split(/[,，]/).map(x => x.trim()).filter(Boolean)); }} disabled={locked} /></Field>
          </> : null}
          {step === 3 ? <>
            <SpeechDnaEditor value={form.speech_dna ?? { verbosity: "short" }} onChange={value => change("speech_dna", value)} disabled={locked} />
            <Field label="Fish 音色" htmlFor="workshop-fish" hint="激活时检查音色验证状态与重复占用。"><Select id="workshop-fish" value={form.fish_voice_id ?? ""} onChange={value => change("fish_voice_id", value)} disabled={locked} options={[{ value: "", label: "使用下方 Edge 音色" }, ...selectedVoices.map(v => ({ value: v.reference_id, label: v.name || v.reference_id })), ...(form.fish_voice_id && !selectedVoices.some(v => v.reference_id === form.fish_voice_id) ? [{ value: form.fish_voice_id, label: form.fish_voice_id }] : [])]} /></Field>
            {input("voice_id", "Edge 音色 ID", "en-US-JennyNeural")}
            {form.fish_voice_id ? <AudioPreview load={() => requestBlobPost("/api/admin/voice-pool/preview", { reference_id: form.fish_voice_id })} disabled={busy} /> : null}
          </> : null}
          {step === 4 ? <>
            <p className="admin-muted">日程使用角色当地时间。每天 02:30 开始规划；睡眠安排只影响主动活动，仍可随时聊天和通话。</p>
            <div className="admin-section-actions" style={{ flexWrap: "wrap" }}><Button disabled={locked || dirty} onClick={() => void showPreview()}>预览每日安排</Button><Button disabled={locked || dirty} onClick={() => void action(async () => { checked(await apiPost<{ ok?: boolean; issues?: string[] }>(`${base}/${draft.id}/verify-voice`)); push("音色验证通过", "info"); })}>验证所选音色</Button></div>
            {preview ? <section aria-label="日程预览" style={{ marginTop: 20 }}><h3>{preview.local_date} · {preview.timezone}</h3><ol style={{ paddingLeft: 24 }}>{preview.entries.map(entry => <li key={entry.start_at} style={{ padding: "8px 0" }}><strong>{new Intl.DateTimeFormat("zh-CN", { timeZone: preview.timezone, hour: "2-digit", minute: "2-digit" }).format(new Date(entry.start_at))} – {new Intl.DateTimeFormat("zh-CN", { timeZone: preview.timezone, hour: "2-digit", minute: "2-digit" }).format(new Date(entry.end_at))}</strong> · {entry.title}</li>)}</ol><Button variant="primary" disabled={locked || dirty} onClick={() => void activate()}>{draft.persona_id ? "确认更新角色" : "激活这个角色"}</Button></section> : <p className="admin-muted">请先预览，确认身份、声音与作息后激活。</p>}
          </> : null}
          {step < 4 && !active ? <div className="admin-section-actions" style={{ marginTop: 24 }}><Button loading={busy} variant="primary" onClick={() => void save()}>保存并继续</Button><span className="admin-muted">保存后可安全离开；未保存修改会阻止切换草稿。</span></div> : null}
          {active ? <p role="status">已完成。可从左侧选择角色继续调整资料。</p> : null}
        </>}
      </div>
    </div>
  </section>;
}
