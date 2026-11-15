"use client";

import {useEffect, useState} from "react";
import {confirmAccountDeletion, deletionStatus, requestDeletionCode, verifyDeletionCode,requestRestrictedDeletionCode,verifyRestrictedDeletionCode,confirmRestrictedDeletion} from "../v3/session";

export function DeleteAccountPane({onBack,restricted=false}: {onBack: () => void;restricted?:boolean}) {
  const [email,setEmail]=useState("");
  const [challenge, setChallenge] = useState("");
  const [code, setCode] = useState("");
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [sentAt, setSentAt] = useState(0);
  const [now, setNow] = useState(Date.now());
  useEffect(() => {const timer = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(timer);}, []);
  const run = async (action: "request" | "verify" | "confirm") => {
    setBusy(true); setError("");
    try {
      if (action === "request") {const result = await (restricted?requestRestrictedDeletionCode(email):requestDeletionCode()); setChallenge(result.challenge_id); setSentAt(Date.now()); setToken("");}
      else if (action === "verify") {const result = await (restricted?verifyRestrictedDeletionCode(challenge,code):verifyDeletionCode(challenge, code)); setToken(result.confirmation_token);}
      else {await (restricted?confirmRestrictedDeletion(token):confirmAccountDeletion(token));if(restricted)onBack();}
    } catch (cause) {setError(cause instanceof Error ? cause.message : String(cause));}
    finally {setBusy(false);}
  };
  const seconds = Math.max(0, 60 - Math.max(0,Math.floor((now - sentAt) / 1000)));
  return <div className="w4-main"><div className="w4-head"><button className="w4-icon-btn" disabled={busy} onClick={onBack} aria-label="返回">‹</button><div className="w4-head-title">注销账号</div></div>
    <div className="w4-settings-card" style={{margin: 16, padding: 20}}>
      <h2>{token ? "确认注销这个账号？" : "先验证你的邮箱"}</h2>
      <p>确认后立即退出全部设备，停止推送与关联任务。聊天、语伴关系、表达本、个人记忆、动态和上传内容将在24小时内清理。</p>
      <p>备份最长保留30天。有效封禁所需的邮箱匹配标识和必要操作凭据会保留，不保存聊天或画像。已注销账号无法恢复。</p>
      {token ? <><p>邮箱验证已通过，确认凭据5分钟内有效。</p><button className="w4-btn" disabled={busy} onClick={() => void run("confirm")}>{busy ? "正在注销…" : "确认注销并删除个人数据"}</button></> : <>
        <button className="w4-btn" disabled={busy || (sentAt > 0 && seconds > 0)} onClick={() => void run("request")}>{sentAt && seconds > 0 ? `${seconds}秒后重发` : "发送注销验证码"}</button>
        {challenge ? <div style={{display:"grid",gap:12, marginTop:16}}><label htmlFor="delete-code">邮箱验证码</label><input id="delete-code" className="w4-input" inputMode="numeric" autoComplete="one-time-code" value={code} onChange={event => setCode(event.target.value.replace(/\D/g, "").slice(0,6))} maxLength={6}/><button className="w4-btn is-primary" disabled={busy || code.length !== 6} onClick={() => void run("verify")}>验证邮箱</button></div> : null}
      </>}
      {restricted&&!token?<label style={{display:"grid",gap:8,marginTop:16}}>受限账号邮箱<input className="w4-input" type="email" value={email} onChange={event=>setEmail(event.target.value)} autoComplete="email"/></label>:null}
      {error ? <p role="alert">{error}</p> : null}
    </div></div>;
}

export function DeletionStatusCard() {
  const [receipt, setReceipt] = useState(() => {try {return window.localStorage.getItem("se.deletion.receipt") || "";} catch {return "";}});
  const [status, setStatus] = useState("");
  useEffect(() => {
    if (!receipt) return;
    let alive = true;
    const refresh = () => {void deletionStatus(receipt).then(result => {if (alive) setStatus(result.status);}).catch(() => {if (alive) setStatus("unknown");});};
    refresh(); const timer = setInterval(refresh, 10000);
    return () => {alive = false; clearInterval(timer);};
  }, [receipt]);
  if (!receipt) return null;
  return <div role="status" style={{padding:16, margin:16, border:"1px solid currentColor", borderRadius:16}}><strong>注销进度</strong><p>{status === "complete" ? "在线个人数据已清理，备份将按保留期限淘汰。" : status === "unknown" ? "暂时无法查询清理进度，请稍后重试。" : "账号已停用，个人数据正在清理。"}</p><button className="w4-btn" onClick={() => {try {window.localStorage.removeItem("se.deletion.receipt");} catch {} setReceipt("");}}>关闭进度提示</button></div>;
}
