"use client";
import {useEffect,useId,useMemo,useRef,useState} from 'react';
import {apiGet,apiPost,requestBlobPost} from '../api';
import {filterWorkshopVoices,fishModelVoice,type WorkshopVoice} from '../workshop';
import {AudioPreview,Badge,Button,EmptyState,ErrorState,Field,Select,TextInput} from '../ui';

export function WorkshopVoicePicker({voices,gender,language,currentId,onSelect,onClose,onRefresh}:{voices:WorkshopVoice[];gender?:string;language?:string;currentId?:string;onSelect:(voice:WorkshopVoice)=>void;onClose:()=>void;onRefresh:()=>void}) {
 const [search,setSearch]=useState(''),[languageFilter,setLanguage]=useState(language||''),[tag,setTag]=useState(''),[availability,setAvailability]=useState('');
 const [genderFilter,setGender]=useState(''),[source,setSource]=useState<'library'|'fish'>('library');
 const [fish,setFish]=useState<WorkshopVoice[]>([]),[loaded,setLoaded]=useState(false),[busy,setBusy]=useState(''),[error,setError]=useState('');
 const dialog=useRef<HTMLDivElement>(null),titleId=useId();
 const lockedGender=gender==='male'||gender==='female';
 useEffect(()=>{
  const previous=document.activeElement as HTMLElement|null;
  dialog.current?.querySelector<HTMLInputElement>('input')?.focus();
  const handle=(event:KeyboardEvent)=>{
   if(event.key==='Escape'&&!busy){event.preventDefault();onClose();}
   if(event.key==='Tab'){
    const elements=[...(dialog.current?.querySelectorAll<HTMLElement>('button:not(:disabled),input:not(:disabled),select:not(:disabled),audio[controls]')||[])];
    const first=elements[0],last=elements[elements.length-1];
    if(event.shiftKey&&document.activeElement===first){event.preventDefault();last?.focus();}
    else if(!event.shiftKey&&document.activeElement===last){event.preventDefault();first?.focus();}
   }
  };
  document.addEventListener('keydown',handle);
  return()=>{document.removeEventListener('keydown',handle);previous?.focus();};
 },[onClose,busy]);
 const all=source==='library'?voices:fish;
 const genderVoices=filterWorkshopVoices(all,{roleGender:gender,gender:genderFilter});
 const languages=useMemo(()=>[...new Set(all.flatMap(voice=>[voice.language,...voice.languages||[]]).filter((value):value is string=>Boolean(value)).map(value=>value.toLowerCase().split(/[-_]/)[0]))].sort(),[all]);
 const tags=[...new Set(genderVoices.flatMap(voice=>voice.tags||[]))].sort();
 const filtered=filterWorkshopVoices(all,{roleGender:gender,gender:genderFilter,language:languageFilter,tag,search,availability:source==='library'?availability:''});
 const loadFish=async()=>{
  setBusy('load');setError('');
  try{const result=await apiGet<{ok:boolean;issues?:string[];models:Array<{id:string;title?:string;gender?:string;languages?:string[];tags?:string[];assigned?:number}>}>('/api/admin/voice-pool/models');if(!result.ok)throw new Error(result.issues?.join('；')||'Fish 音色列表暂不可用');setFish(result.models.map(fishModelVoice));setLoaded(true);}
  catch(cause){setError(cause instanceof Error?cause.message:'音色列表加载失败');}finally{setBusy('');}
 };
 const choose=async(voice:WorkshopVoice)=>{
  if(lockedGender&&voice.gender!==gender)return;
  if(source==='library'){onSelect(voice);return;}
  setBusy(voice.reference_id);setError('');
  try{
   const result=await apiPost<{ok:boolean;issues?:string[];voice:WorkshopVoice}>('/api/admin/voice-pool/import',{reference_id:voice.reference_id});
   if(!result.ok)throw new Error(result.issues?.join('；')||'导入音色资料失败');
   if(lockedGender&&result.voice.gender!==gender)throw new Error('获取的音色性别与角色不符，请先在音色库核对资料。');
   onRefresh();onSelect(result.voice);
  }catch(cause){setError(cause instanceof Error?cause.message:'导入音色失败');}finally{setBusy('');}
 };
 return <div className="admin-voice-backdrop" onClick={()=>{if(!busy)onClose();}}><div ref={dialog} role="dialog" aria-modal="true" aria-labelledby={titleId} className="admin-voice-dialog" onClick={event=>event.stopPropagation()}>
  <header className="admin-voice-head"><div><h2 id={titleId}>选择音色</h2><p className="admin-muted">{lockedGender?`当前角色为${gender==='male'?'男性':'女性'}，仅显示同性别音色。性别未知的音色请先补齐资料。`:'按语言和标签筛选，试听后选择。'}</p></div><Button disabled={Boolean(busy)} onClick={onClose}>关闭</Button></header>
  <div className="admin-voice-filters">
   <div className="admin-row"><Button variant={source==='library'?'primary':'ghost'} onClick={()=>{setSource('library');setTag('');setError('');}}>音色库</Button><Button variant={source==='fish'?'primary':'ghost'} onClick={()=>{setSource('fish');setTag('');setError('');}}>Fish 账号全部音色</Button></div>
   <div className="admin-form-grid"><Field label="搜索音色"><TextInput value={search} onChange={setSearch} type="search" placeholder="名称、标签或 Fish ID"/></Field>
    <Field label="性别"><Select value={lockedGender?gender:genderFilter} disabled={lockedGender} onChange={setGender} options={[{value:'',label:'全部性别'},{value:'male',label:'男性'},{value:'female',label:'女性'}]}/></Field>
    <Field label="支持语言"><Select value={languageFilter} onChange={setLanguage} options={[{value:'',label:'全部语言'},...[...new Set([...(languageFilter?[languageFilter]:[]),...languages])].map(value=>({value,label:value}))]}/></Field>
    <Field label="声音标签"><Select value={tag} onChange={setTag} options={[{value:'',label:'全部标签'},...tags.map(value=>({value,label:value}))]}/></Field>
    {source==='library'?<Field label="分配情况"><Select value={availability} onChange={setAvailability} options={[{value:'',label:'全部'},{value:'free',label:'未分配'},{value:'used',label:'已分配'}]}/></Field>:null}
   </div>
  </div>
  <div className="admin-voice-results">
   {error?<ErrorState title="音色操作未完成" message={error}/>:null}
   {source==='fish'&&!loaded?<div className="admin-card"><p>从已配置的 Fish 账号读取音色元数据，选择时自动导入音色库。</p><Button loading={busy==='load'} onClick={()=>void loadFish()}>加载 Fish 全部音色</Button></div>:null}
   <p className="admin-muted">{filtered.length} 个符合筛选的音色{source==='library'?` · 共 ${voices.length} 个已导入音色`:''}。语言未知的音色请试听确认。</p>
   {filtered.length?<div className="admin-voice-grid">{filtered.map(voice=><article className="admin-voice-option" key={voice.reference_id}>
    <div className="admin-row"><strong>{voice.name||voice.reference_id}</strong><Badge>{voice.gender==='male'?'男':voice.gender==='female'?'女':'性别未知'}</Badge>{currentId===voice.reference_id?<Badge tone="success">当前选择</Badge>:null}</div>
    <p className="admin-muted">{[...new Set([voice.language,...voice.languages||[]].filter(Boolean))].join(' / ')||'语言未标注'}{voice.assigned?` · ${voice.assigned} 个角色在用`:''}</p>
    <div className="admin-row" style={{flexWrap:'wrap'}}>{voice.tags?.map(value=><Badge key={value}>{value}</Badge>)}</div>
    <p className="admin-mono admin-muted" style={{fontSize:11,overflowWrap:'anywhere'}}>{voice.reference_id}</p>
    <div className="admin-row" style={{justifyContent:'space-between',flexWrap:'wrap'}}><AudioPreview label="试听声音" disabled={Boolean(busy)} load={()=>requestBlobPost('/api/admin/voice-pool/preview',{reference_id:voice.reference_id})}/><Button variant="primary" loading={busy===voice.reference_id} disabled={Boolean(busy)||(Boolean(voice.assigned)&&voice.reference_id!==currentId)} onClick={()=>void choose(voice)}>{voice.assigned&&voice.reference_id!==currentId?'已被分配':source==='fish'?'导入并使用':'使用此音色'}</Button></div>
   </article>)}</div>:source==='library'||loaded?<EmptyState title="没有符合条件的音色" description="可调整语言或标签筛选，或到音色库导入并确认角色所需性别的音色。"/>:null}
  </div>
 </div></div>;
}
