"use client";
import {useState} from "react";
import {requestAppealProof, submitAccountAppeal} from "../v3/session";

export function AppealPane({onBack}:{onBack:()=>void}) {
  const [email,setEmail]=useState(""); const [token,setToken]=useState(""); const [text,setText]=useState("");
  const [busy,setBusy]=useState(false);const [message,setMessage]=useState("");
  const [result,setResult]=useState("");const [retryAt,setRetryAt]=useState(0);
  const run=async(submit:boolean)=>{setBusy(true);setMessage("");try{
    if(submit){const response=await submitAccountAppeal(token,text);setResult(response.appeal_id);}
    else{const response=await requestAppealProof(email);setMessage(response.message);setRetryAt(Date.now()+60000);window.setTimeout(()=>setRetryAt(0),60000);}
  }catch(cause){setMessage(cause instanceof Error?cause.message:String(cause));}finally{setBusy(false);}};
  return <div className="w4-root se-auth-screen"><div className="se-auth-panel"><span className="se-auth-wordmark">SONDER</span><h1 className="se-auth-title">账号申诉</h1><p>无需恢复登录。先验证账号邮箱，再提交说明；邮箱验证本身不会解除封禁。</p>{result?<p role="status">申诉已提交，编号：{result}。平台将复核处理，请保留编号。</p>:<div className="se-auth-form"><label htmlFor="appeal-email">账号邮箱</label><input id="appeal-email" type="email" className="w4-input" value={email} onChange={event=>setEmail(event.target.value)}/><button className="w4-btn" disabled={busy||!email||Date.now()<retryAt} onClick={()=>void run(false)}>发送邮箱申诉凭据</button><label htmlFor="appeal-token">邮件中的申诉凭据</label><input id="appeal-token" className="w4-input" value={token} onChange={event=>setToken(event.target.value)} maxLength={128} autoComplete="off"/><label htmlFor="appeal-text">申诉说明</label><textarea id="appeal-text" className="w4-input" rows={5} value={text} onChange={event=>setText(event.target.value)} maxLength={1000}/><button className="w4-btn is-primary" disabled={busy||token.length<32||!text.trim()} onClick={()=>void run(true)}>提交申诉</button></div>}{message?<p role="status">{message}</p>:null}<button className="w4-btn" disabled={busy} onClick={onBack}>返回登录</button></div></div>;
}
