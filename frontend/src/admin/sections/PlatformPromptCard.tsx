"use client";

import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { apiGet, apiPost, apiPut } from "../api";
import { Button, TextArea } from "../ui";
import { useAdminUnsavedChanges } from "../unsaved";

interface Version { version: number; text: string; created_at?: string }
export default function PlatformPromptCard() {
  const query = useQuery({queryKey: ["admin", "platform-prompt"], queryFn: () => apiGet<{current: Version; history: Version[]}>("/api/admin/prompt/platform")});
  const [text, setText] = useState("");
  const [version, setVersion] = useState(0);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [preview, setPreview] = useState("");
  useAdminUnsavedChanges(Boolean(query.data && text !== query.data.current.text));
  useEffect(() => { if (query.data) {setText(query.data.current.text); setVersion(query.data.current.version);} }, [query.data]);
  const run = async (action: "save" | "preview" | "restore", target?: number) => {
    setBusy(true); setMessage("");
    try {
      if (action === "preview") {
        const value = await apiPost<{diff: string; preview: {full_text: string}}>("/api/admin/prompt/platform/preview", {text});
        setPreview(`${value.diff || "无差异"}\n\n${value.preview.full_text}`);
      } else {
        if (action === "save") await apiPut("/api/admin/prompt/platform", {text, expected_version: version});
        else await apiPost("/api/admin/prompt/platform/restore", {version: target, expected_version: version});
        await query.refetch(); setMessage(action === "save" ? "已保存并生效" : "已创建恢复版本");
      }
    } catch (error) {setMessage(String(error));} finally {setBusy(false);}
  };
  return <div className="admin-card">
    <h2 className="admin-card-title">平台全局规则 · v{version}</h2>
    <p className="admin-muted">作用于所有角色的聊天和通话，角色表达 DNA 单独配置。</p>
    {query.isError ? <p role="alert">读取失败，请刷新重试。</p> : null}
    <TextArea value={text} onChange={setText} rows={5} placeholder="平台基础行为规则（最多1500字）" />
    <div className="admin-row" style={{marginTop: 12}}><Button disabled={busy || query.isPending || query.isError || text.length > 1500} onClick={() => void run("save")}>保存全局规则</Button><Button disabled={busy || query.isPending || query.isError} onClick={() => void run("preview")}>比较并预览</Button></div>
    {message ? <p role="status">{message}</p> : null}
    {preview ? <details open><summary>差异与预览</summary><pre style={{whiteSpace: "pre-wrap"}}>{preview}</pre></details> : null}
    <details><summary>历史版本</summary>{query.data?.history.map(item => <div className="admin-row" key={item.version}><span>v{item.version} · {item.created_at}</span><Button size="sm" disabled={busy || item.version === version} onClick={() => void run("restore", item.version)}>恢复此版本</Button><details><summary>查看</summary><pre style={{whiteSpace: "pre-wrap"}}>{item.text}</pre></details></div>)}</details>
  </div>;
}
