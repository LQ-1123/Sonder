"use client";

import { useEffect, useState } from "react";
import { apiGet, apiPatch, apiPost } from "../api";
import { useAdminUnsavedChanges } from "../unsaved";
import { Badge, Button, ErrorState, Field, Select, Table, TextArea, TextInput } from "../ui";

interface Brand {id:string;name:string;qualification:string;}
interface Product {id:string;brand_id:string;title:string;purpose:string;facts:string[];required_tags:string[];landing_url:string;channels:string[];status:string;version:number;valid_from:string;valid_until:string;created_at:string;constraints?:Record<string,unknown>;}
interface Creative {id:string;channel:string;body_template:string;status:string;campaign_version:number;}
interface Candidate {persona_id:string;nickname:string;score:number;reasons:string[];}
interface Match {tags:string[];personas:Candidate[];method:string;}
const EMPTY={id:"",brand_id:"",brand_name:"",qualification:"",title:"",description:"",facts:"",tags:"",landing_url:"",copy:"",valid_from:"",valid_until:"",chat:true,feed:true};
const message=(error:unknown)=>error instanceof Error?error.message:String(error);

export default function AdProducts({brands,products,onChanged,onStatus,onPreview}:{
  brands:Brand[];products:Product[];onChanged:()=>void;
  onStatus:(product:Product,status:string)=>void;onPreview:(product:Product)=>void;
}) {
  const [draft,setDraft]=useState(EMPTY);
  const [baseline,setBaseline]=useState(JSON.stringify(EMPTY));
  const [open,setOpen]=useState(false);
  const [busy,setBusy]=useState("");
  const [error,setError]=useState("");
  const [notice,setNotice]=useState("");
  const [creatives,setCreatives]=useState<Creative[]>([]);
  const [matches,setMatches]=useState<Match>();
  const [chosen,setChosen]=useState<string[]>([]);
  const [assignments,setAssignments]=useState<Array<{persona_id:string;nickname:string;status:string}>>([]);
  useAdminUnsavedChanges(open&&JSON.stringify(draft)!==baseline);
  const change=(key:keyof typeof EMPTY,value:string|boolean)=>setDraft(current=>({...current,[key]:value}));
  const run=async(name:string,action:()=>Promise<void>)=>{setBusy(name);setError("");setNotice("");try{await action();}catch(cause){setError(message(cause));}finally{setBusy("");}};
  useEffect(()=>{if(!draft.id){setAssignments([]);return;}let active=true;void apiGet<{items:typeof assignments}>(`/api/admin/ads/campaigns/${draft.id}/assignments`).then(data=>{if(active)setAssignments(data.items);}).catch(cause=>{if(active)setError(message(cause));});return()=>{active=false;};},[draft.id]);
  const edit=(product?:Product)=>void run("load",async()=>{
    if(open&&JSON.stringify(draft)!==baseline&&!window.confirm("有未保存的产品修改，确定切换吗？"))return;
    setMatches(undefined);setChosen([]);setOpen(true);
    if(!product){setDraft(EMPTY);setBaseline(JSON.stringify(EMPTY));setCreatives([]);return;}
    const result=await apiGet<{items:Creative[]}>(`/api/admin/ads/creatives?campaign_id=${encodeURIComponent(product.id)}`);
    setCreatives(result.items);
    const value={...EMPTY,id:product.id,brand_id:product.brand_id,title:product.title,
      description:String(product.constraints?.product_description||product.purpose),facts:product.facts.join("\n"),tags:product.required_tags.join(", "),
      landing_url:product.landing_url,copy:result.items.find(item=>item.channel==="chat")?.body_template||result.items[0]?.body_template||"",
      valid_from:product.valid_from,valid_until:product.valid_until,chat:product.channels.includes("chat"),feed:product.channels.includes("feed")};
    setDraft(value);setBaseline(JSON.stringify(value));
  });
  const save=()=>void run("save",async()=>{
    if(!draft.title.trim()||!draft.description.trim()||!draft.landing_url.trim()||!draft.copy.trim()||!draft.facts.trim())throw new Error("请填写产品名称、描述、已核实事实、推荐文案与链接");
    const url=new URL(draft.landing_url);if(!["http:","https:"].includes(url.protocol)||url.username||url.password)throw new Error("产品链接须为 HTTP(S) 地址");
    if(!draft.chat&&!draft.feed)throw new Error("至少选择一个投放渠道");
    let brandId=draft.brand_id;
    if(!brandId){if(!draft.brand_name.trim())throw new Error("请选择品牌或填写新品牌");const result=await apiPost<{brand:Brand}>("/api/admin/ads/brands",{name:draft.brand_name,qualification:draft.qualification});brandId=result.brand.id;setDraft(current=>({...current,brand_id:brandId}));}
    const current=products.find(product=>product.id===draft.id);
    const payload={brand_id:brandId,title:draft.title,purpose:draft.description.slice(0,200),
      facts:draft.facts.split("\n").map(value=>value.trim()).filter(Boolean),required_tags:draft.tags.split(/[,，]/).map(value=>value.trim()).filter(Boolean),landing_url:draft.landing_url,
      channels:[...(draft.chat?["chat"]:[]),...(draft.feed?["feed"]:[])],valid_from:draft.valid_from,valid_until:draft.valid_until,
      constraints:{...current?.constraints,product_description:draft.description}};
    const saved=draft.id?await apiPatch<{campaign:Product}>(`/api/admin/ads/campaigns/${draft.id}`,payload):await apiPost<{campaign:Product}>("/api/admin/ads/campaigns",payload);
    const id=saved.campaign.id;
    // Save returned identities immediately so a partial failure can be retried safely.
    setDraft(value=>({...value,id,brand_id:brandId}));
    const updated=[...creatives];
    for(const channel of payload.channels){
      const existing=updated.find(item=>item.channel===channel);
      const result=existing?await apiPatch<{creative:Creative}>(`/api/admin/ads/creatives/${existing.id}`,{body_template:draft.copy,title:draft.title,facts:payload.facts}):await apiPost<{creative:Creative}>("/api/admin/ads/creatives",{campaign_id:id,channel,body_template:draft.copy,title:draft.title,facts:payload.facts});
      const index=updated.findIndex(item=>item.id===result.creative.id);if(index<0)updated.push(result.creative);else updated[index]=result.creative;
      setCreatives([...updated]);
    }
    const value={...draft,id,brand_id:brandId};setDraft(value);setBaseline(JSON.stringify(value));onChanged();setNotice("产品与文案已保存为待审核，审核通过后再启用。");
  });
  const analyze=()=>void run("match",async()=>{
    const result=await apiPost<Match>("/api/admin/ads/product-match",{description:[draft.title,draft.description,draft.facts].join("\n")});
    setMatches(result);if(!draft.tags.trim())change("tags",result.tags.join(", "));
  });
  return <div className="admin-col" style={{gap:20}}>
    <div className="admin-card"><div className="admin-card-head"><h2 className="admin-card-title">产品（{products.length}）</h2><Button variant="primary" onClick={()=>edit()} disabled={Boolean(busy)}>添加产品</Button></div>
      <Table rows={products} rowKey={product=>product.id} columns={[
        {key:"product",header:"产品 / 品牌",render:product=><><strong>{product.title}</strong><div className="admin-muted">{brands.find(brand=>brand.id===product.brand_id)?.name} · 版本 {product.version}</div></>},
        {key:"description",header:"用途与推荐",render:product=><>{product.purpose}<div className="admin-muted">{product.required_tags.join("、")}</div></>},
        {key:"status",header:"状态",render:product=><Badge>{({draft:"待审核",reviewed:"已审核",enabled:"投放中",paused:"已暂停",ended:"已结束"} as Record<string,string>)[product.status]||product.status}</Badge>},
        {key:"actions",header:"操作",render:product=><div className="admin-row"><Button size="sm" onClick={()=>edit(product)}>编辑产品</Button><Button size="sm" onClick={()=>onPreview(product)}>预览</Button>{product.status==="draft"?<Button size="sm" onClick={()=>onStatus(product,"reviewed")}>审核产品</Button>:null}{["reviewed","paused"].includes(product.status)?<Button size="sm" onClick={()=>onStatus(product,"enabled")}>启用</Button>:null}{product.status==="enabled"?<Button size="sm" onClick={()=>onStatus(product,"paused")}>暂停</Button>:null}</div>},
      ]} />
    </div>
    {open?<div className="admin-card"><div className="admin-card-head"><h2 className="admin-card-title">{draft.id?"编辑产品":"新产品"}</h2><Button onClick={()=>{if(JSON.stringify(draft)===baseline||window.confirm("放弃未保存的修改？"))setOpen(false);}}>收起</Button></div>
      <div className="admin-form-grid">
        <Field label="产品名称"><TextInput value={draft.title} onChange={value=>change("title",value)} /></Field>
        <Field label="所属品牌"><Select value={draft.brand_id} onChange={value=>change("brand_id",value)} options={[{value:"",label:"新品牌"},...brands.map(brand=>({value:brand.id,label:brand.name}))]} /></Field>
        {!draft.brand_id?<><Field label="品牌名称"><TextInput value={draft.brand_name} onChange={value=>change("brand_name",value)} /></Field><Field label="品牌资质说明"><TextInput value={draft.qualification} onChange={value=>change("qualification",value)} /></Field></>:null}
        <Field label="产品描述" hint="用途、适用场景和特点；用于匹配角色兴趣"><TextArea rows={3} value={draft.description} onChange={value=>change("description",value)} /></Field>
        <Field label="已核实的产品事实（每行一条）"><TextArea rows={3} value={draft.facts} onChange={value=>change("facts",value)} /></Field>
        <Field label="推荐文案" hint="可用 {facts} 引用事实；需独立审核，不能捏造角色使用经历"><TextArea rows={3} value={draft.copy} onChange={value=>change("copy",value)} /></Field>
        <Field label="产品链接"><TextInput value={draft.landing_url} onChange={value=>change("landing_url",value)} /></Field>
      </div>
      <div className="admin-row"><label><input type="checkbox" checked={draft.chat} onChange={event=>change("chat",event.target.checked)} /> 聊天推荐</label><label><input type="checkbox" checked={draft.feed} onChange={event=>change("feed",event.target.checked)} /> 动态推荐</label></div>
      <details><summary>高级：标签与投放时间</summary><Field label="兴趣标签（逗号分隔，可人工调整）"><TextInput value={draft.tags} onChange={value=>change("tags",value)} /></Field><Field label="开始时间（含时区的 ISO 时间，可留空）"><TextInput value={draft.valid_from} onChange={value=>change("valid_from",value)} /></Field><Field label="结束时间"><TextInput value={draft.valid_until} onChange={value=>change("valid_until",value)} /></Field></details>
      <div className="admin-row" style={{marginTop:16}}><Button variant="primary" loading={busy==="save"} disabled={Boolean(busy)} onClick={save}>保存产品与文案</Button><Button loading={busy==="match"} disabled={Boolean(busy)||!draft.description.trim()} onClick={analyze}>匹配适合推荐的角色</Button></div>
      {creatives.length?<div><h3>文案审核</h3>{creatives.map(creative=><div key={creative.id} className="admin-row"><span>{creative.channel==="chat"?"聊天":"动态"} · {creative.status==="approved"?"已审核":"待审核"}</span><Button size="sm" disabled={Boolean(busy)||creative.status==="approved"||JSON.stringify(draft)!==baseline} onClick={()=>void run("review",async()=>{const result=await apiPost<{creative:Creative}>(`/api/admin/ads/creatives/${creative.id}/review`,{approved:true});setCreatives(items=>items.map(item=>item.id===creative.id?result.creative:item));setNotice("文案审核通过");})}>审核此文案</Button></div>)}</div>:null}
      {matches?<div><h3>角色建议</h3><p className="admin-muted">{matches.method==="semantic"?"已按产品语义识别兴趣":"语义服务不可用或未配置，使用确定的兴趣词匹配"} · 标签：{matches.tags.join("、")||"未识别，可在高级设置手填"}。仅由运营选择并确认的角色获得投放资格。</p>
        {matches.personas.length?matches.personas.map(person=><label key={person.persona_id} style={{display:"block",padding:"8px 0"}}><input type="checkbox" checked={chosen.includes(person.persona_id)} onChange={event=>setChosen(values=>event.target.checked?[...values,person.persona_id]:values.filter(id=>id!==person.persona_id))} /> {person.nickname} · {person.reasons.join("；")}</label>):<p>暂无匹配角色；调整描述或标签后重试。</p>}
        <Button disabled={!draft.id||!chosen.length||Boolean(busy)} onClick={()=>void run("assign",async()=>{for(const id of chosen)await apiPost(`/api/admin/ads/campaigns/${draft.id}/assignments/${id}/confirm`);const result=await apiGet<{items:typeof assignments}>(`/api/admin/ads/campaigns/${draft.id}/assignments`);setAssignments(result.items);setNotice("所选角色已确认");})}>{draft.id?"确认所选角色":"先保存产品，再确认角色"}</Button>
      </div>:null}
      {assignments.length?<p className="admin-muted">当前确认：{assignments.filter(item=>item.status==="confirmed").map(item=>item.nickname||item.persona_id).join("、")||"暂无"}</p>:null}
    </div>:null}
    {error?<ErrorState message={error}/>:null}{notice?<p role="status">{notice}</p>:null}
  </div>;
}
