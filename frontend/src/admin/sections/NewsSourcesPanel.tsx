"use client";

import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { apiGet, apiPut } from "../api";
import { Badge, Button, ErrorState, Field, Select, TextInput } from "../ui";
import { useAdminUnsavedChanges } from "../unsaved";

const PATH="/api/admin/world-search/news-sources";
const KEY=["admin","news-sources"];
const FIELDS=[{value:"technology",label:"科技"},{value:"science",label:"科学"},{value:"sport",label:"体育"},{value:"arts",label:"艺术与文娱"},{value:"culture",label:"文化"},{value:"food_travel",label:"饮食与旅行"}];
interface Source {id:string;name:string;url:string;field:string;enabled:boolean}
interface Policy {sources:Source[];gdelt_enabled:boolean}
interface Health {id:string;status:string;checked_at?:string;next_at?:string;reason?:string}
interface Payload {settings:Policy;health:{sources:Health[];gdelt:{enabled:boolean;status?:string;next_at?:string}}}
const LABELS:Record<string,string>={ok:"可用",unavailable:"暂不可用",not_checked:"尚未采集",rate_limited:"限流，稍后自动重试",fetching:"请求中"};

export default function NewsSourcesPanel(){
  const client=useQueryClient();
  const query=useQuery({queryKey:KEY,queryFn:()=>apiGet<Payload>(PATH),refetchInterval:30_000});
  const [draft,setDraft]=useState<Policy|null>(null);
  const [open,setOpen]=useState(false);
  const [busy,setBusy]=useState(false);
  const [message,setMessage]=useState("");
  const [error,setError]=useState("");
  useAdminUnsavedChanges(Boolean(draft));
  const policy=draft??query.data?.settings;
  const change=(update:(value:Policy)=>void)=>{if(policy){const value=structuredClone(policy);update(value);setDraft(value);}};
  const save=async()=>{
    if(!draft)return;
    setBusy(true);setError("");setMessage("");
    try{await apiPut(PATH,draft);setDraft(null);await client.invalidateQueries({queryKey:KEY});setMessage("新闻源已保存，下次采集使用新设置。");}
    catch(cause){setError(cause instanceof Error?cause.message:String(cause));}finally{setBusy(false);}
  };
  const health=new Map(query.data?.health.sources.map(item=>[item.id,item]));
  return <div className="admin-card">
    <div className="admin-card-head"><h2 className="admin-card-title">免费新闻源</h2><Button size="sm" onClick={()=>setOpen(value=>!value)}>{open?"收起新闻源":"管理新闻源"}</Button></div>
    <p className="admin-muted">直接订阅 RSS / Atom，按来源分类入库，不需要 API Key，也不消耗模型或付费搜索次数。每个来源独立缓存和重试，未确认的事件要素保留为空。</p>
    {policy?<>
      <div className="admin-row">{policy.sources.filter(source=>source.enabled).map(source=><Badge key={source.id} tone={health.get(source.id)?.status==="ok"?"success":health.get(source.id)?.status==="unavailable"?"warn":"info"}>{source.name} · {LABELS[health.get(source.id)?.status??"not_checked"]??"尚未采集"}</Badge>)}</div>
      <p className="admin-muted">GDELT 补充：{policy.gdelt_enabled?LABELS[query.data?.health.gdelt.status??"not_checked"]??"尚未采集":"已关闭"}。仅在订阅来源不足时请求，遇到限流自动退避。索引来源：<a href="https://www.gdeltproject.org/" target="_blank" rel="noopener noreferrer">GDELT Project</a>。</p>
      {open?<div className="admin-col" style={{gap:16,marginTop:16}}>
        <Field label="GDELT 全球新闻补充"><Select value={policy.gdelt_enabled?"on":"off"} onChange={value=>change(next=>{next.gdelt_enabled=value==="on";})} options={[{value:"on",label:"来源不足时补充"},{value:"off",label:"仅使用 RSS / Atom"}]}/></Field>
        {policy.sources.map((source,index)=><div key={source.id} style={{borderTop:"1px solid var(--admin-border)",paddingTop:12}}>
          <div className="admin-form-grid">
            <Field label="来源名称" htmlFor={`news-name-${source.id}`}><TextInput id={`news-name-${source.id}`} value={source.name} onChange={value=>change(next=>{next.sources[index].name=value;})}/></Field>
            <Field label="领域"><Select value={source.field} onChange={value=>change(next=>{next.sources[index].field=value;})} options={FIELDS}/></Field>
            <Field label="启用状态"><Select value={source.enabled?"on":"off"} onChange={value=>change(next=>{next.sources[index].enabled=value==="on";})} options={[{value:"on",label:"启用"},{value:"off",label:"暂停"}]}/></Field>
          </div>
          <Field label="RSS / Atom 订阅地址" htmlFor={`news-url-${source.id}`} hint="填写来源网站提供的公开 HTTPS 订阅地址。"><TextInput id={`news-url-${source.id}`} value={source.url} onChange={value=>change(next=>{next.sources[index].url=value;})}/></Field>
          <div className="admin-row"><span className="admin-muted">{LABELS[health.get(source.id)?.status??"not_checked"]}{health.get(source.id)?.checked_at?` · 上次检查 ${new Date(health.get(source.id)!.checked_at!).toLocaleString("zh-CN")}`:""}</span><Button size="sm" variant="danger" disabled={busy} onClick={()=>change(next=>{next.sources.splice(index,1);})}>移除来源</Button></div>
        </div>)}
        <div className="admin-row"><Button disabled={busy||policy.sources.length>=24} onClick={()=>change(next=>{next.sources.push({id:`rss-${Date.now()}`,name:"新新闻源",field:"science",url:"",enabled:true});})}>添加新闻源</Button><Button variant="primary" loading={busy} disabled={!draft} onClick={()=>void save()}>保存新闻源</Button><Button disabled={!draft||busy} onClick={()=>setDraft(null)}>还原未保存改动</Button></div>
      </div>:null}
    </>:query.isError?<ErrorState message={String(query.error)} onRetry={()=>void query.refetch()}/>:<p className="admin-muted">正在读取新闻源…</p>}
    {message?<p role="status">{message}</p>:null}{error?<ErrorState message={error}/>:null}
  </div>;
}
