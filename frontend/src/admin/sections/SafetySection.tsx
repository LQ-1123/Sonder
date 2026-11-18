"use client";

import {useState} from "react";
import {useQuery, useQueryClient} from "@tanstack/react-query";
import {apiGet, apiPost, withQuery} from "../api";
import {Button, Field, Select, TextArea, TextInput} from "../ui";

interface Report {id:string; reporter_user_id:string; category:string; detail:string; status:string; target_type:string; target_id:string; resolution:string}
interface Case {id:string; user_id:string;category:string;evidence_type:string;evidence_ref:string;evidence:string;status:string;strike:number;reason:string;handled_by:string}
interface Automatic {id:string;user_id:string;source_type:string;policy_version:string;model_version:string;status:string;attempts:number;last_error:string;case_id:string}
interface Appeal {id:string;user_id:string;case_id:string;message:string;status:string;resolution:string}
const categories=[{value:"endpoint_abuse",label:"接口滥用"},{value:"sexual",label:"色情"},{value:"violence",label:"暴力"},{value:"gambling",label:"赌博"},{value:"drugs",label:"毒品"},{value:"harassment",label:"骚扰攻击"},{value:"spam",label:"垃圾内容"},{value:"other",label:"其他"}];

export default function SafetySection() {
  const qc=useQueryClient();
  const [uid,setUid]=useState(""); const [category,setCategory]=useState("endpoint_abuse");
  const [kind,setKind]=useState("public_post"); const [ref,setRef]=useState(""); const [technical,setTechnical]=useState('{"requests":500,"window_seconds":60,"denials":490}');
  const [incident,setIncident]=useState("");
  const [unbanEmail,setUnbanEmail]=useState("");const [unbanReason,setUnbanReason]=useState("");
  const [drafts,setDrafts]=useState<Record<string,string>>({}); const [busy,setBusy]=useState(""); const [message,setMessage]=useState("");
  const reports=useQuery({queryKey:["admin","safety","reports"],queryFn:()=>apiGet<{items:Report[]}>("/api/admin/reports")});
  const cases=useQuery({queryKey:["admin","safety","cases"],queryFn:()=>apiGet<{items:Case[]}>("/api/admin/reports/moderation/cases")});
  const appeals=useQuery({queryKey:["admin","safety","appeals"],queryFn:()=>apiGet<{items:Appeal[]}>("/api/admin/reports/moderation/appeals")});
  const automatic=useQuery({queryKey:['admin','safety','automatic'],queryFn:()=>apiGet<{items:Automatic[];counts:Record<string,number>;policy_version:string;actions:Array<{id:string;user_id:string;action:string;actor:string;reason:string}>}>('/api/admin/reports/moderation/automatic'),refetchInterval:15000});
  const risk=useQuery({queryKey:["admin","safety","risk",uid],enabled:!!uid,queryFn:()=>apiGet<{confirmed_cases:number;signals:{category:string;count:number}[]}>(withQuery("/api/admin/reports/moderation/risk",{user_id:uid}))});
  const action=async(key:string,path:string,body:unknown)=>{
    setBusy(key);setMessage("");
    try {await apiPost(path,body);await qc.invalidateQueries({queryKey:["admin","safety"]});setMessage("处理已保存");}
    catch(cause){setMessage(String(cause));}finally{setBusy("");}
  };
  const editor=(id:string)=><TextArea value={drafts[id]||""} onChange={value=>setDrafts(previous=>({...previous,[id]:value}))} rows={2} placeholder="填写处理依据或回信"/>;
  return <section className="admin-section"><h1 className="admin-section-title">自动审核与申诉</h1><p className="admin-muted">公开动态、评论、私聊和最终语音转写通过上下文判断与独立核验。只有明确且一致的违规结论累计计次；不确定或超时自动重试。首次站内提醒、第二次加入邮件队列、第三次封禁并撤销会话。正常新闻、科普、翻译、语言练习和普通编程请求不计违规。</p>
    {message?<p role="status">{message}</p>:null}
    {reports.isError||cases.isError||appeals.isError||automatic.isError?<p role="alert">部分数据读取失败，请刷新重试。</p>:null}
    <div className="admin-card">
      <h2 className="admin-card-title">自动审核运行情况</h2>
      <p className="admin-muted">规则 {automatic.data?.policy_version || '读取中'} · 不确定项最多自动尝试 5 次，之后等待明确重试；不确定不计次。私聊原文不会展示。</p>
      <div className="admin-row">{Object.entries(automatic.data?.counts || {}).map(([status,count])=><span key={status}>{status}: {count}</span>)}</div>
      {automatic.isPending?<p>正在加载…</p>:automatic.data?.items.length?automatic.data.items.map(item=>
        <article key={item.id} style={{padding:'12px 0',borderBottom:'1px solid var(--admin-border)'}}>
          <strong>{item.user_id} · {item.source_type} · {item.status==='waiting_context'?'等待重试':item.status}</strong>
          <p className="admin-muted">{item.policy_version} · {item.model_version || '待判定'} · 已尝试 {item.attempts} 次{item.case_id?` · 案件 ${item.case_id}`:''}</p>
          {item.last_error?<p>等待原因：{item.last_error}</p>:null}
          {item.status==='waiting_context'?<Button disabled={!!busy} onClick={()=>void action(item.id,`/api/admin/reports/moderation/automatic/${encodeURIComponent(item.id)}/retry`,{})}>重新尝试独立核验</Button>:null}
        </article>):<p>暂无待审核输入。</p>}
      <details><summary>近期执行记录</summary>{automatic.data?.actions.map(item=><p key={item.id}>{item.user_id} · {item.action} · {item.actor} · {item.reason}</p>)}</details>
    </div>
    <div className="admin-card"><h2 className="admin-card-title">用户举报</h2>{reports.isPending?<p>正在加载…</p>:reports.data?.items.length?reports.data.items.map(item=><article key={item.id} style={{borderBottom:"1px solid var(--admin-border)",padding:"16px 0"}}><strong>{item.category} · {item.status}</strong><p className="admin-muted">{item.id} · {item.target_type}/{item.target_id} · 提交者 {item.reporter_user_id}</p><p>{item.detail||"未填写补充材料"}</p>{item.resolution?<p>回信：{item.resolution}</p>:null}{item.status==="open"||item.status==="reviewing"?<>{editor(item.id)}<div className="admin-row"><Button disabled={!!busy||!drafts[item.id]?.trim()} onClick={()=>void action(item.id,`/api/admin/reports/${item.id}/status`,{status:"resolved",resolution:drafts[item.id]})}>处理并回信</Button><Button disabled={!!busy||!drafts[item.id]?.trim()} onClick={()=>void action(item.id,`/api/admin/reports/${item.id}/status`,{status:"rejected",resolution:drafts[item.id]})}>不成立并回信</Button></div></>:null}</article>):<p>暂无举报。</p>}</div>
    <div className="admin-card"><h2 className="admin-card-title">建立复核案件</h2><div className="admin-form-grid"><Field label="用户ID"><TextInput value={uid} onChange={setUid}/></Field><Field label="风险类别"><Select value={category} onChange={setCategory} options={categories}/></Field><Field label="证据来源"><Select value={kind} onChange={setKind} options={[{value:"public_post",label:"公开动态"},{value:"report",label:"主动举报材料"},{value:"technical",label:"技术记录"}]}/></Field><Field label="证据ID / 独立事件编号"><TextInput value={ref} onChange={setRef}/></Field>{kind==="report"?<Field label="核查后的独立事件编号" hint="同一事件的多份举报共用编号，避免重复计次"><TextInput value={incident} onChange={setIncident}/></Field>:null}</div>{kind==="technical"?<Field label="技术计数与时间窗口"><TextArea value={technical} onChange={setTechnical} rows={3}/></Field>:null}<Button disabled={!!busy||!uid||!ref} onClick={()=>{let evidence={};try{evidence=kind==="technical"?JSON.parse(technical):{incident_ref:incident};}catch{setMessage("技术证据需要有效JSON");return;}void action("new","/api/admin/reports/moderation/cases",{user_id:uid,category,evidence_type:kind,evidence_ref:ref,evidence});}}>建立待复核案件</Button>
    {risk.data?<p className="admin-muted">已确认 {risk.data.confirmed_cases} 次；风险提示：{risk.data.signals.map(s=>`${s.category} ${s.count}次`).join("、")||"暂无"}。提示不包含私聊原文，也不自动计次。</p>:null}</div>
    <div className="admin-card"><h2 className="admin-card-title">案件与处罚</h2>{cases.data?.items.map(item=><article key={item.id} style={{padding:"16px 0",borderBottom:"1px solid var(--admin-border)"}}><strong>{item.user_id} · {item.category} · {item.status}{item.strike?` · 第${item.strike}次`:""}</strong><p className="admin-muted">{item.id} · {item.evidence_type}/{item.evidence_ref}</p><details><summary>查看允许复核的证据</summary><pre style={{whiteSpace:"pre-wrap"}}>{item.evidence}</pre></details>{item.reason?<p>处理说明：{item.reason}</p>:null}{item.status==="pending"||item.status==="confirmed"?<>{editor(item.id)}<div className="admin-row">{item.status==="pending"?<><Button variant="danger" disabled={!!busy||!drafts[item.id]?.trim()} onClick={()=>void action(item.id,`/api/admin/reports/moderation/cases/${item.id}/review`,{action:"confirm",reason:drafts[item.id]})}>确认违规并执行对应处置</Button><Button disabled={!!busy||!drafts[item.id]?.trim()} onClick={()=>void action(item.id,`/api/admin/reports/moderation/cases/${item.id}/review`,{action:"dismiss",reason:drafts[item.id]})}>不成立</Button></>:<Button disabled={!!busy||!drafts[item.id]?.trim()} onClick={()=>void action(item.id,`/api/admin/reports/moderation/cases/${item.id}/review`,{action:"reverse",reason:drafts[item.id]})}>撤销本次处罚 / 复核解封</Button>}</div></>:null}</article>)}</div>
    <div className="admin-card"><h2 className="admin-card-title">账号申诉</h2>{appeals.data?.items.length?appeals.data.items.map(item=><article key={item.id} style={{padding:"16px 0"}}><strong>{item.user_id} · {item.status}</strong><p>案件 {item.case_id}</p><p>{item.message}</p>{item.resolution?<p>{item.resolution}</p>:null}{item.status==="pending"?<>{editor(item.id)}<Button disabled={!!busy||!drafts[item.id]?.trim()} onClick={()=>void action(item.id,`/api/admin/reports/moderation/appeals/${item.id}/reply`,{resolution:drafts[item.id]})}>保存申诉回信</Button><p className="admin-muted">需要撤销处罚时，在对应案件选择撤销，并填写复核依据。</p></>:null}</article>):<p>暂无申诉。</p>}</div>
    <div className="admin-card"><h2 className="admin-card-title">邮箱封禁复核解除</h2><p className="admin-muted">用于已注销账号等无法通过原案件撤销的情况。只解除邮箱限制，不恢复个人数据。</p><div className="admin-form-grid"><Field label="核查后的邮箱"><TextInput value={unbanEmail} onChange={setUnbanEmail}/></Field><Field label="复核依据"><TextInput value={unbanReason} onChange={setUnbanReason}/></Field></div><Button disabled={!!busy||!unbanEmail||!unbanReason.trim()} onClick={()=>void action("unban","/api/admin/reports/moderation/email-unban",{email:unbanEmail,reason:unbanReason})}>解除邮箱封禁</Button></div>
  </section>;
}
