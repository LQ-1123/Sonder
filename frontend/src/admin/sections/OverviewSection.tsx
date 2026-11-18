"use client";
import { useQuery } from "@tanstack/react-query";
import { ArrowUpRight, RefreshCw } from "lucide-react";
import { apiGet } from "../api";
import { Badge, Button, ErrorState, LoadingState } from "../ui";
import { navigateAdmin } from "../unsaved";

interface Workbench {
  overview: { users: {formal: number}; personas: {active: number}; today: {posts_pending: number; posts_published: number; events: number};
    jobs: {running: number; queued: number; failed_recent: Array<{id: string; kind: string; last_error: string}>};
    services: Record<string, {configured: boolean; ok: boolean}>; server_time: number };
  effective_today: number;
  attention: Record<string, number>;
  providers: { active: number; waiting: number; resources: Array<{id: string;provider: string;model: string;state: string;last_error: string}> };
}
const SERVICES: Record<string, string> = { llm: "语言模型", stt: "语音识别与语种检测", tts: "语音合成", deepgram: "Deepgram 实时识别", jpush: "JPush 推送", websearch: "WebSearch 联网搜索" };
const ACTIONS = [
  { key: "waiting_media", label: "等待配图", hint: "检查搜图结果，或手动选择图片", hash: "#/world/posts" },
  { key: "review_posts", label: "动态待审核", hint: "确认内容后进入发布时间表", hash: "#/world/posts" },
  { key: "failed_posts", label: "发布失败", hint: "查看原因，编辑或重试", hash: "#/world/posts" },
  { key: "reports", label: "用户举报", hint: "处理反馈并发送回信", hash: "#/safety" },
  { key: "appeals", label: "处罚申诉", hint: "复核判定，必要时撤销处罚", hash: "#/safety" },
  { key: "mail_failed", label: "提醒邮件失败", hint: "查看发送结果和重试记录", hash: "#/safety" },
  { key: "provider_errors", label: "上游账号异常", hint: "检查错误、额度与恢复状态", hash: "#/system/config" },
];
function Link({hash,children}: {hash: string; children: React.ReactNode}) {
  return <a href={hash} onClick={event => {event.preventDefault();navigateAdmin(hash);}}>{children}</a>;
}
export default function OverviewSection() {
  const query = useQuery({queryKey:["admin","workbench"],queryFn:()=>apiGet<Workbench>("/api/admin/workbench"),refetchInterval:30_000});
  if (query.isPending) return <LoadingState label="读取运营进度…"/>;
  if (query.isError) return <ErrorState title="工作台加载失败" message={String(query.error)} onRetry={()=>void query.refetch()}/>;
  const {overview:data,attention,providers} = query.data;
  const metrics = [
    {label:"正式账号",value:data.users.formal,hint:"按已验证邮箱去重",hash:"#/users"},
    {label:"今日有效活跃",value:query.data.effective_today,hint:"实际聊天、阅读、评论或通话",hash:"#/users"},
    {label:"今日已发动态",value:data.today.posts_published,hint:`${data.today.posts_pending} 条已进入排期`,hash:"#/world/posts"},
    {label:"运行中任务",value:data.jobs.running,hint:`${data.jobs.queued} 项等待执行`,hash:"#/system/jobs"},
  ];
  return <section className="admin-section">
    <div className="admin-section-head"><div><h1 className="admin-section-title">工作台</h1><p className="admin-section-desc">今日进度与待办 · 上海时间 {new Date(data.server_time*1000).toLocaleString("zh-CN",{timeZone:"Asia/Shanghai"})} · 每 30 秒刷新</p></div><div className="admin-section-actions"><Button disabled={query.isFetching} onClick={()=>void query.refetch()}><RefreshCw size={13}/>刷新</Button></div></div>
    <div className="admin-stat-grid admin-workbench-stats">{metrics.map(stat=><Link hash={stat.hash} key={stat.label}><div className="admin-stat-label">{stat.label}</div><div className="admin-stat-value">{stat.value}</div><div className="admin-stat-hint">{stat.hint}</div></Link>)}</div>
    <div className="admin-grid-2">
      <section><h2 className="admin-workbench-heading">需要处理</h2><div className="admin-action-list">{ACTIONS.map(action=><Link hash={action.hash} key={action.key}><div><strong>{action.label}</strong><small>{action.hint}</small></div><div className="admin-row"><Badge tone={attention[action.key] ? "warn" : undefined}>{attention[action.key] || 0}</Badge><ArrowUpRight size={14}/></div></Link>)}</div></section>
      <div className="admin-col" style={{gap:24}}>
        <section className="admin-card"><div className="admin-card-head"><h2 className="admin-card-title">内容供给</h2><div className="admin-section-actions"><Link hash="#/posts/generate">生成动态 ↗</Link></div></div><p className="admin-muted">{data.personas.active} 个活跃角色 · 今日 {data.today.events} 个角色事件</p><div className="admin-row"><Button onClick={()=>navigateAdmin("#/personas/studio")}>创建角色</Button><Button onClick={()=>navigateAdmin("#/world/collection")}>管理采集</Button></div></section>
        <section className="admin-card"><div className="admin-card-head"><h2 className="admin-card-title">服务状态</h2><span className="admin-card-sub">正在调用 {providers.active} · 等待 {providers.waiting}</span></div><p className="admin-muted" style={{fontSize:11}}>下表显示配置与已知故障；真实连接测试在 API 与密钥中执行。</p><div className="admin-table-wrap"><table className="admin-table"><tbody>{Object.entries(data.services).map(([key,status])=><tr key={key}><td>{SERVICES[key] || key}</td><td><Badge tone={status.configured ? status.ok ? "success" : "error" : undefined}>{status.configured ? status.ok ? "已配置" : "已知故障" : "未配置"}</Badge></td></tr>)}</tbody></table></div><div style={{marginTop:14}}><Link hash="#/system/config">管理账号与查看负载 ↗</Link></div></section>
        <section className="admin-card"><div className="admin-card-head"><h2 className="admin-card-title">失败任务</h2><div className="admin-section-actions"><Link hash="#/system/jobs">查看任务 ↗</Link></div></div>{data.jobs.failed_recent.length ? data.jobs.failed_recent.map(job=><p className="admin-row" key={job.id}><Badge tone="error">{job.kind}</Badge><span className="admin-mono">{job.last_error}</span></p>) : <p className="admin-muted">当前没有失败任务。</p>}</section>
      </div>
    </div>
  </section>;
}
