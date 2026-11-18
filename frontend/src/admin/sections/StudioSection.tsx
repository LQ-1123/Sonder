"use client";

import { useEffect, useRef, useState } from "react";
import { useAdminUnsavedChanges } from "../unsaved";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { apiDelete, apiGet, apiPost, apiPut, requestBlobPost } from "../api";
import { SpeechDnaEditor, type SpeechDnaValue } from "../speechDna";
import {voiceLanguageMatch,hasIdentityGaps,mergeIdentityFill,workshopError,type WorkshopVoice} from '../workshop';
import {WorkshopVoicePicker} from './WorkshopVoicePicker';
import {applySpeechProfile,type SpeechProfile} from '../speechProfile';
import {SpeechProfileSuggestion} from './SpeechProfileSuggestion';
import { AudioPreview, Badge, Button, ConfirmDialog, EmptyState, ErrorState, Field, LoadingState, Select, TextArea, TextInput, ToastStack, useToasts } from "../ui";

interface PersonaRow { id: string; nickname: string; occupation?: string; status?: string }
interface Payload {
  nickname?: string; occupation?: string; timezone?: string; birthday?: string;
  language?: string; gender?: string; country?: string; city?: string;
  bio?: string; personality?: string; interests?: string[];
  voice_id?: string; fish_voice_id?: string; speech_dna?: SpeechDnaValue;
  avatar_seed?: string; avatar_style?: string;
  schedule_entries?: Entry[];
}
interface Draft { id: string; persona_id: string; step: number; payload: Payload; revision: number; preview_revision: number; status: string; preview?: Preview }
interface Entry { id?: string; kind: string; title: string; start_at: string; end_at: string }
interface Preview { local_date: string; timezone: string; entries: Entry[]; source?: string }
type Voice=WorkshopVoice;
interface Result { ok?: boolean; issues?: string[]; draft: Draft; schedule?: Preview; schedule_error?: string; persona_id?: string }
const base = "/api/admin/workshop/drafts";
const steps = ["身份", "个性与简介", "表达与声音", "日程与激活"];
const languages = ["en", "zh", "ja", "ko", "de", "es", "it", "pt", "fr"];
function checked<T extends { ok?: boolean; issues?: string[] }>(value: T): T {
  if (value.ok === false) throw new Error(value.issues?.join("；") || "操作失败");
  return value;
}

export default function StudioSection({personaId}: {personaId?: string} = {}) {
  const queryClient = useQueryClient();
  const { toasts, push } = useToasts();
  const [draft, setDraft] = useState<Draft | null>(null);
  const [form, setForm] = useState<Payload>({});
  const [step, setStep] = useState(1);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [busy, setBusy] = useState(false);
  const [planning,setPlanning]=useState(false);
  const [voicePicker,setVoicePicker]=useState(false);
  const identityRequest=useRef(false);
  const [dirty, setDirty] = useState(false);
  const [deleteTarget,setDeleteTarget]=useState<{kind:'draft'|'role';id:string;name:string;revision?:number}|null>(null);
  useAdminUnsavedChanges(dirty);
  const [error, setError] = useState("");
  const [search, setSearch] = useState("");
  const [interestText, setInterestText] = useState("");
  const [suggestion,setSuggestion]=useState<Pick<Payload,'bio'|'personality'|'interests'>|null>(null);
  const [scheduleEntries,setScheduleEntries]=useState<Entry[]>([]);
  const [speechSuggestion,setSpeechSuggestion]=useState<SpeechProfile|null>(null);
  const speechRequest=useRef(false);
  const selectedPersona=useRef('');
  useEffect(()=>{if(personaId && selectedPersona.current!==personaId){selectedPersona.current=personaId;void create(personaId);}},[personaId]);
  const roles = useQuery({ queryKey: ["workshop", "roles"], queryFn: () => apiGet<{ personas: PersonaRow[] }>("/api/admin/personas?limit=300") });
  const drafts = useQuery({ queryKey: ["workshop", "drafts"], queryFn: () => apiGet<{ drafts: Draft[] }>(base) });
  const voices = useQuery({ queryKey: ["workshop", "voices"], queryFn: () => apiGet<{ voices: Voice[] }>("/api/admin/voice-pool"), staleTime: 60_000 });
  function adopt(next: Draft) {
    setDraft(next); setForm(next.payload); setStep(Math.min(next.step, 4)); setPreview(next.preview?.entries ? next.preview : null); setDirty(false); setError("");
    setScheduleEntries(next.preview?.entries ?? next.payload.schedule_entries ?? []);
    setInterestText((next.payload.interests ?? []).join(", "));
    setSuggestion(null);
    setSpeechSuggestion(null);
  }
  function change<K extends keyof Payload>(key: K, value: Payload[K]) {
    setForm(current => ({ ...current, [key]: value,...(key==='gender'&&value!==current.gender?{fish_voice_id:'',voice_id:''}:{}) })); setDirty(true); setPreview(null);setSpeechSuggestion(null);
  }
  async function action(run: () => Promise<void>) {
    setBusy(true); setError("");
    try { await run(); } catch (cause) { setError(workshopError(cause)); }
    finally { setBusy(false); }
  }
  async function create(personaId = "") {
    await action(async () => {
      adopt(checked(await apiPost<Result>(base, { persona_id: personaId })).draft);
      await queryClient.invalidateQueries({ queryKey: ["workshop", "drafts"] });
    });
  }
  async function resume(id: string) {
    await action(async()=>{
      const next=checked(await apiGet<Result>(`${base}/${id}`)).draft;adopt(next);
      if(!next.persona_id&&next.status==='draft'&&next.step>=4){
        setPlanning(true);
        try{const result=checked(await apiPost<Result>(`${base}/${next.id}/preview`));adopt(result.draft);}
        finally{setPlanning(false);}
      }
    });
  }
  async function fillIdentity() {
    if(identityRequest.current||busy)return;
    if(!hasIdentityGaps(form)){
      setError('');push('信息已完整，无需再次帮填。你可以直接修改并保存。','info');return;
    }
    identityRequest.current=true;
    try {
    await action(async()=>{
      let current=draft;
      if(!current){
        current=checked(await apiPost<Result>(base,{})).draft;
        adopt(current);
        await queryClient.invalidateQueries({queryKey:['workshop','drafts']});
      }
      const result=checked(await apiPost<{ok?:boolean;issues?:string[];suggestion:Partial<Payload>}>(`${base}/${current.id}/suggest-identity`,form));
      setForm(previous=>mergeIdentityFill(previous as Record<string,unknown>,result.suggestion as Record<string,unknown>) as Payload);
      setDirty(true);setPreview(null);setSuggestion(null);
      push('身份信息已填入，可手动修改后保存。','info');
    });
    }finally{identityRequest.current=false;}
  }
  async function save() {
    if (!draft) return;
    await action(async () => {
      const values = { ...form, ...(step === 3 ? { speech_dna: form.speech_dna ?? { verbosity: "short" } } : {}) };
      const auto=step===3&&!draft.persona_id;
      if(auto)setPlanning(true);
      let result:Result;
      try{result=checked(await apiPut<Result>(`${base}/${draft.id}/steps/${step}`, values));}
      finally{setPlanning(false);}
      adopt(result.draft);
      setStep(Math.min(step + 1, 4));
      if(result.schedule_error){setError(workshopError(new Error(result.schedule_error)));push('资料已保存，个性化日程尚未生成，请重试。','info');}
      else push(auto?'资料已保存，已自动生成个性化日程。':"草稿已保存", "info");
      await queryClient.invalidateQueries({ queryKey: ["workshop", "drafts"] });
    });
  }
  async function showPreview() {
    if (!draft) return;
    await action(async () => {
      if(!draft.persona_id)setPlanning(true);
      try{const result = checked(await apiPost<Result>(`${base}/${draft.id}/preview`));
      setDraft(result.draft); setPreview(result.schedule ?? null);setScheduleEntries(result.schedule?.entries ?? []);}
      finally{setPlanning(false);}
    });
  }
  async function selectStep(next:number){
    setStep(next);
    if(next===4&&draft?.status==='draft')await showPreview();
  }
  async function generateSchedule(){
    if(!draft||busy||dirty)return;
    if(scheduleEntries.length && !window.confirm('按当前简介、个性、职业和兴趣重新规划尚未开始的安排？当前已开始和已完成的活动会保留。'))return;
    await action(async()=>{
      const result=checked(await apiPost<Result>(`${base}/${draft.id}/generate-schedule`));
      setDraft(result.draft);setPreview(result.schedule??null);setScheduleEntries(result.schedule?.entries??[]);
      push('已按人设生成日程，可修改后确认更新。','info');
    });
  }
  async function profileSpeech(){
    if(!draft||busy||speechRequest.current||draft.status!=='draft')return;
    speechRequest.current=true;
    try{await action(async()=>{
      const result=checked(await apiPost<{ok?:boolean;issues?:string[];suggestion:SpeechProfile}>(`${base}/${draft.id}/suggest-speech`,form));
      setSpeechSuggestion(result.suggestion);
      push('侧写已生成，请查看建议后采用；不会自动保存。','info');
    });}finally{speechRequest.current=false;}
  }
  async function editSchedule(){
    if(!draft?.persona_id||busy)return;
    const pid=draft.persona_id;
    await action(async()=>{
      let next=checked(await apiPost<Result>(base,{persona_id:pid})).draft;
      for(const stage of [1,2,3])next=checked(await apiPut<Result>(`${base}/${next.id}/steps/${stage}`,next.payload)).draft;
      adopt(next);setStep(4);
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
  async function confirmDelete() {
    if(!deleteTarget)return;
    const target=deleteTarget;
    await action(async()=>{
      checked(await apiDelete<{ok?:boolean;issues?:string[]}>(target.kind==='draft'?`${base}/${target.id}`:`/api/admin/workshop/roles/${target.id}`,{confirm:target.id,...(target.kind==='draft'?{revision:target.revision}:{})}));
      if((target.kind==='draft'&&draft?.id===target.id)||(target.kind==='role'&&draft?.persona_id===target.id)){
        setDraft(null);setForm({});setPreview(null);setScheduleEntries([]);setSuggestion(null);setDirty(false);setStep(1);
      }
      setDeleteTarget(null);
      await queryClient.invalidateQueries({queryKey:['workshop']});
      await queryClient.invalidateQueries({queryKey:['admin']});
      push(target.kind==='draft'?'草稿已删除':'角色已删除','info');
    });
  }
  const selectedVoice=(voices.data?.voices??[]).find(v=>v.reference_id===form.fish_voice_id);
  const voiceGenderInvalid=Boolean(form.fish_voice_id&&['male','female'].includes(form.gender||'')&&selectedVoice?.gender!==form.gender);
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
        {(drafts.data?.drafts ?? []).map(item => <div key={item.id} className="admin-card-head"><span>{item.payload.nickname || "未命名角色"} <Badge>第 {Math.min(item.step, 4)} 步</Badge></span><Button disabled={busy || dirty} size="sm" onClick={() => void resume(item.id)}>继续编辑</Button><Button variant="danger" disabled={busy} size="sm" onClick={()=>setDeleteTarget({kind:'draft',id:item.id,name:item.payload.nickname||'未命名角色',revision:item.revision})}>删除草稿</Button></div>)}
        <h2 className="admin-card-title" style={{ marginTop: 24 }}>已有角色</h2>
        <Field label="查找角色" htmlFor="workshop-search"><TextInput id="workshop-search" value={search} onChange={setSearch} type="search" /></Field>
        {roles.isLoading ? <LoadingState /> : null}
        {roles.isError ? <ErrorState message="角色列表加载失败" onRetry={() => void roles.refetch()} /> : null}
        {(roles.data?.personas ?? []).filter(p => `${p.nickname} ${p.occupation ?? ""}`.toLowerCase().includes(search.toLowerCase())).map(persona => <div className="admin-card-head" key={persona.id}><span><strong>{persona.nickname}</strong><span className="admin-muted"> · {persona.occupation || "尚未填写职业"}</span></span><Button size="sm" disabled={busy || dirty} onClick={() => void create(persona.id)}>编辑</Button><Button variant="danger" disabled={busy} size="sm" onClick={()=>setDeleteTarget({kind:'role',id:persona.id,name:persona.nickname})}>删除角色</Button></div>)}
      </aside>
      <div className="admin-card">
        {!draft ? <EmptyState title="从一份草稿开始" description="新建角色，或让 AI 补齐身份信息；生成后可手动修改，保存后才生效。" action={<Button variant="primary" loading={busy} onClick={()=>void fillIdentity()}>AI 一键帮填</Button>} /> : <>
          <div className="admin-card-head"><h2 className="admin-card-title">{form.nickname || "新角色"}</h2><Badge>{active ? "已激活" : dirty ? "有未保存修改" : "已保存"}</Badge></div>
          <nav aria-label="角色创作步骤" className="admin-section-actions" style={{ flexWrap: "wrap", marginBottom: 24 }}>
            {steps.map((title, index) => <button type="button" key={title} className="admin-btn" aria-current={step === index + 1 ? "step" : undefined} data-variant={step === index + 1 ? "primary" : undefined} disabled={busy || dirty || index + 1 > draft.step} onClick={() => void selectStep(index+1)}>{index + 1}. {title}</button>)}
          </nav>
          {step === 1 ? <>
            <div className="admin-row" style={{marginBottom:16,gap:12,flexWrap:'wrap'}}><Button loading={busy} disabled={locked} onClick={()=>void fillIdentity()}>AI 一键帮填</Button><span className="admin-muted">保留已填写的信息，补齐空白项；生成后可手动修改，保存后才生效。</span></div>
            <div className="admin-form-grid">
            {input("nickname", "昵称")}{input("occupation", "职业")}{input("country", "国家 / 地区")}{input("city", "所在地城市")}
            <Field label="所在地时区" htmlFor="workshop-timezone" hint="保存时优先按所在地城市确定时区。未识别的城市可手动填写 IANA 时区。"><TextInput id="workshop-timezone" value={form.timezone||''} onChange={value=>change('timezone',value)} placeholder="按城市自动确定，例如 Asia/Tokyo" disabled={locked}/></Field>
            {input("birthday", "生日", undefined, "date")}
            <Field label="母语" htmlFor="workshop-language"><Select id="workshop-language" value={form.language ?? ""} onChange={value => change("language", value)} disabled={locked} options={[{ value: "", label: "选择语言" }, ...languages.map(value => ({ value, label: value }))]} /></Field>
            <Field label="性别" htmlFor="workshop-gender"><Select id="workshop-gender" value={form.gender ?? ""} onChange={value => change("gender", value)} disabled={locked} options={[{ value: "", label: "请选择" }, { value: "female", label: "女" }, { value: "male", label: "男" }, { value: "nonbinary", label: "非二元" }]} /></Field>
            {input("avatar_seed", "头像种子", "空白使用角色默认头像")}
          </div></> : null}
          {step === 2 ? <>
            <div className="admin-section-actions"><Button disabled={locked} onClick={()=>void action(async()=>{const result=checked(await apiPost<{ok?:boolean;suggestion:Pick<Payload,'bio'|'personality'|'interests'>}>(`${base}/${draft.id}/suggest`,form));setSuggestion(result.suggestion);})}>生成简介与个性建议</Button><span className="admin-muted">根据当前公开资料生成，采用后仍可修改并保存。</span></div>
            {suggestion?<section className="admin-card" aria-label="简介与个性建议"><h3>生成的建议</h3><p>{suggestion.bio}</p><p>{suggestion.personality}</p><p>{suggestion.interests?.join('、')}</p><Button disabled={locked} onClick={()=>{setForm(current=>({...current,...suggestion}));setInterestText((suggestion.interests??[]).join(', '));setDirty(true);setPreview(null);setSuggestion(null);}}>采用建议到表单</Button><Button disabled={locked} onClick={()=>setSuggestion(null)}>保留当前内容</Button></section>:null}
            <Field label="简介" htmlFor="workshop-bio"><TextArea id="workshop-bio" value={form.bio ?? ""} onChange={value => change("bio", value)} rows={4} disabled={locked} /></Field>
            <Field label="个性" htmlFor="workshop-personality"><TextArea id="workshop-personality" value={form.personality ?? ""} onChange={value => change("personality", value)} rows={3} disabled={locked} /></Field>
            <Field label="兴趣标签" htmlFor="workshop-interests" hint="以逗号分隔"><TextInput id="workshop-interests" value={interestText} onChange={value => { setInterestText(value); change("interests", value.split(/[,，]/).map(x => x.trim()).filter(Boolean)); }} disabled={locked} /></Field>
          </> : null}
          {step === 3 ? <>
            <div className="admin-section-actions" style={{marginBottom:14,flexWrap:'wrap'}}><Button variant="primary" loading={busy&&speechRequest.current} disabled={locked} onClick={()=>void profileSpeech()}>LLM 按人设侧写说话维度</Button><span className="admin-muted">参考简介、个性、职业和兴趣，生成全部说话维度；采用后可手动修改，保存后生效。</span></div>
            {speechSuggestion?<SpeechProfileSuggestion suggestion={speechSuggestion} current={form.speech_dna??{}} disabled={locked} onDiscard={()=>setSpeechSuggestion(null)} onApply={()=>{setForm(current=>({...current,speech_dna:applySpeechProfile(current.speech_dna??{},speechSuggestion)}));setDirty(true);setPreview(null);setSpeechSuggestion(null);push('侧写已填入，可继续调整后保存。','info');}}/>:null}
            <SpeechDnaEditor value={form.speech_dna ?? { verbosity: "short" }} onChange={value => change("speech_dna", value)} disabled={locked} />
            <div className="admin-card" aria-label="角色音色"><div className="admin-card-head"><div><h3 className="admin-card-title">{selectedVoice?.name||(form.fish_voice_id?'已选择 Fish 音色':form.voice_id?'当前 Edge 音色':'尚未选择音色')}</h3><p className="admin-muted">{form.fish_voice_id||form.voice_id||'打开音色窗口，筛选并试听后选择。'}</p></div><div className="admin-section-actions"><Button variant="primary" disabled={locked} onClick={()=>setVoicePicker(true)}>{form.fish_voice_id?'更换音色':'选择音色'}</Button></div></div>{form.fish_voice_id?<AudioPreview key={form.fish_voice_id} load={()=>requestBlobPost('/api/admin/voice-pool/preview',{reference_id:form.fish_voice_id})} disabled={busy}/>:null}</div>
            <p className="admin-muted">按角色性别限制可选音色，在窗口中筛选语言、声音标签和分配情况。男性仅可选男性音色，女性仅可选女性音色。</p>
            {voiceGenderInvalid?<p role="alert" className="admin-field-error">当前音色的性别不符或未确认，请重新选择与角色同性别的音色。</p>:null}
            {selectedVoice&&!voiceLanguageMatch(selectedVoice,form.language)?<p role="status">当前音色未标注支持角色母语，请试听或选择其他音色。</p>:null}
            <details><summary className="admin-muted">高级：手动配置 Edge 音色</summary>{input("voice_id", "Edge 音色 ID", "例如 en-US-GuyNeural")}<p className="admin-muted">仅未选择 Fish 音色时使用，性别同样须与角色一致。改用 Edge 时请先清除当前 Fish 音色。</p>{form.fish_voice_id?<Button disabled={locked} onClick={()=>change('fish_voice_id','')}>清除 Fish 音色</Button>:null}</details>
          </> : null}
          {step === 4 ? <>
            <p className="admin-muted">新角色保存表达与声音后，自动按简介、个性、职业和兴趣生成日程，生成后可手改再激活。日程使用角色当地时间，每天 02:30 重新规划。已开始和已完成的安排会保留。</p>
            <div className="admin-section-actions" style={{ flexWrap: "wrap" }}><Button variant="primary" loading={busy} disabled={locked||dirty} onClick={()=>void generateSchedule()}>AI 按人设生成日程</Button><Button disabled={locked || dirty} onClick={() => void showPreview()}>预览已保存安排</Button><Button disabled={locked || dirty} onClick={() => void action(async () => { checked(await apiPost<{ ok?: boolean; issues?: string[] }>(`${base}/${draft.id}/verify-voice`)); push("音色验证通过", "info"); })}>验证所选音色</Button>{draft.status==='activated'&&draft.persona_id?<Button disabled={busy} onClick={()=>void editSchedule()}>编辑并定制日程</Button>:null}</div>
            {preview?<p className="admin-muted">{preview.source==='llm'?'AI 已按当前人设规划；可在下方编辑活动和时间。':preview.source==='manual'?'当前为人工调整的日程。':'当前为基础作息模板，点击“AI 按人设生成日程”生成具体安排。'}</p>:null}
            {preview ? <section aria-label="日程预览" style={{ marginTop: 20 }}><h3>{preview.local_date} · {preview.timezone}</h3><ol style={{ paddingLeft: 24 }}>{preview.entries.map(entry => <li key={entry.start_at} style={{ padding: "8px 0" }}><strong>{new Intl.DateTimeFormat("zh-CN", { timeZone: preview.timezone, hour: "2-digit", minute: "2-digit" }).format(new Date(entry.start_at))} – {new Intl.DateTimeFormat("zh-CN", { timeZone: preview.timezone, hour: "2-digit", minute: "2-digit" }).format(new Date(entry.end_at))}</strong> · {entry.title}</li>)}</ol><Button variant="primary" disabled={locked || dirty || (!draft.persona_id&&!['llm','manual'].includes(preview.source||''))} onClick={() => void activate()}>{draft.persona_id ? "确认更新角色" : "激活这个角色"}</Button></section> : <p className="admin-muted">{planning?'正在按人设生成个性化日程…':!draft.persona_id?'个性化日程尚未生成，可点击上方按钮重试。':'请先预览，确认身份、声音与作息后更新。'}</p>}
          </> : null}
          {step===4 && preview ? <div style={{marginTop:20}}><ScheduleEditor entries={scheduleEntries} zone={preview.timezone} disabled={locked} onChange={entries=>{setScheduleEntries(entries);setDirty(true);}} /><Button disabled={locked} onClick={()=>void action(async()=>{adopt(checked(await apiPut<Result>(`${base}/${draft!.id}/steps/4`,{schedule_entries:scheduleEntries})).draft);const result=checked(await apiPost<Result>(`${base}/${draft!.id}/preview`));setDraft(result.draft);setPreview(result.schedule??null);setScheduleEntries(result.schedule?.entries??[]);})}>保存时间线并重新预览</Button></div> : null}
          {step < 4 && !active ? <div className="admin-section-actions" style={{ marginTop: 24 }}><Button loading={busy} variant="primary" onClick={() => void save()}>{step===3&&!draft.persona_id?'保存并生成个性化日程':'保存并继续'}</Button><span className="admin-muted">{planning?'正在按角色简介、个性和兴趣规划具体安排，请稍候…':'保存后可安全离开；未保存修改会阻止切换草稿。'}</span></div> : null}
          {active ? <p role="status">已完成。可从左侧选择角色继续调整资料。</p> : null}
        </>}
      </div>
    </div>
    {voicePicker?<WorkshopVoicePicker voices={voices.data?.voices||[]} gender={form.gender} language={form.language} currentId={form.fish_voice_id} onRefresh={()=>void queryClient.invalidateQueries({queryKey:['workshop','voices']})} onClose={()=>setVoicePicker(false)} onSelect={voice=>{setForm(current=>({...current,fish_voice_id:voice.reference_id,voice_id:''}));setDirty(true);setPreview(null);setVoicePicker(false);}}/>:null}
    <ConfirmDialog open={Boolean(deleteTarget)} title={deleteTarget?.kind==='draft'?'删除这份草稿？':'删除这个角色？'} danger confirmLabel={deleteTarget?.kind==='draft'?'确认删除草稿':'确认删除角色'} busy={busy} onConfirm={()=>void confirmDelete()} onCancel={()=>{if(!busy)setDeleteTarget(null);}} body={<><p>将删除“{deleteTarget?.name}”。{deleteTarget?.kind==='draft'?'这只删除当前草稿，不删除已经创建的角色。':'角色及其动态、日程和关联草稿将被移除。已被用户添加为好友的角色不能直接删除。'}</p>{dirty?<p>当前未保存的修改可能一并丢失，请先确认。</p>:null}{error?<p role="alert">{error}</p>:null}</>}/>
  </section>;
}

function localInput(value:string,zone:string){
  const p=Object.fromEntries(new Intl.DateTimeFormat('en-CA',{timeZone:zone,year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).formatToParts(new Date(value)).map(p=>[p.type,p.value]));
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`;
}
function instant(value:string,zone:string){
  const desired=Date.parse(value+'Z');
  let actual=desired;
  for(let i=0;i<3;i++)actual+=desired-Date.parse(localInput(new Date(actual).toISOString(),zone)+'Z');
  return new Date(actual).toISOString();
}
function ScheduleEditor({entries,zone,disabled,onChange}:{entries:Entry[];zone:string;disabled:boolean;onChange:(entries:Entry[])=>void}){
  const update=(index:number,field:keyof Entry,value:string)=>{
    const next=entries.map(e=>({...e}));next[index]={...next[index],[field]:value};
    if(field==='start_at'&&index>0)next[index-1].end_at=value;
    if(field==='end_at'&&index<next.length-1)next[index+1].start_at=value;
    onChange(next);
  };
  return <section aria-label="编辑每日时间线"><h3>调整时间线 · {zone}</h3><p className="admin-muted">修改相邻边界会同步衔接。可拆分活动或删除合并；休息须在 23–01 点开始、07–08 点结束，持续 7–9 小时。</p>{entries.map((entry,index)=><div className="admin-card" key={entry.id??index}>
    <Field label="活动"><TextInput value={entry.title} disabled={disabled} onChange={v=>update(index,'title',v)} /></Field>
    <Field label="类别"><Select value={entry.kind} disabled={disabled||entry.kind==='sleep'} onChange={v=>update(index,'kind',v)} options={[{value:'sleep',label:'休息'},{value:'work',label:'工作 / 学习'},{value:'daily',label:'生活'},{value:'leisure',label:'休闲'}]} /></Field>
    <label>开始 <input type="datetime-local" disabled={disabled||index===0} value={localInput(entry.start_at,zone)} onChange={e=>{if(e.target.value)update(index,'start_at',instant(e.target.value,zone));}} /></label>
    <label>结束 <input type="datetime-local" disabled={disabled||index===entries.length-1} value={localInput(entry.end_at,zone)} onChange={e=>{if(e.target.value)update(index,'end_at',instant(e.target.value,zone));}} /></label>
    {entry.kind!=='sleep'?<div className="admin-section-actions"><Button size="sm" disabled={disabled} onClick={()=>{const midpoint=new Date((Date.parse(entry.start_at)+Date.parse(entry.end_at))/2).toISOString();onChange([...entries.slice(0,index),{...entry,end_at:midpoint},{kind:'leisure',title:'新的活动',start_at:midpoint,end_at:entry.end_at},...entries.slice(index+1)]);}}>拆分活动</Button><Button size="sm" disabled={disabled||index===0||entries[index-1].kind==='sleep'} onClick={()=>{const next=entries.map(e=>({...e}));next[index-1].end_at=entry.end_at;next.splice(index,1);onChange(next);}}>删除并合并到上一项</Button></div>:null}
  </div>)}</section>;
}
