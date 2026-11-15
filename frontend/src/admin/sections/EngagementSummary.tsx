"use client";
import { useQuery } from "@tanstack/react-query";
import { apiGet } from "../api";
import { Button, EmptyState, ErrorState, LoadingState } from "../ui";

interface Distribution { label: string; source: string; count: number }
interface Summary {
  accounts: number; active_accounts_7: number; active_accounts_30: number;
  effective_account_days_7: number; effective_account_days_30: number;
  distributions: Record<string, Distribution[]>;
}
const sourceLabels: Record<string, string> = { unknown: "未知", verified: "已核验", self_reported: "用户自报",device_reported:"设备上报" };
const dimensions: Record<string, string> = { age: "年龄资格",age_years:"年龄分布", gender: "性别", city: "城市", occupation: "在做什么",interests:"兴趣爱好",native_language:"母语",spoken_languages:"会说的语言",target_languages:"学习语言",app_version:"使用版本（按账号去重）" };

export default function EngagementSummary() {
  const query = useQuery({ queryKey: ["admin", "engagement-summary"], queryFn: () => apiGet<Summary>("/api/admin/users/engagement-summary") });
  const data = query.data;
  return <div className="admin-card">
    <div className="admin-card-head"><h2 className="admin-card-title">有效使用与用户分布</h2><Button onClick={() => void query.refetch()} disabled={query.isFetching}>刷新统计</Button></div>
    <p className="admin-muted">正式账号按上海自然日统计。同一账号跨设备、重叠时段只计一次。完成聊天一轮、前台可见阅读 30 秒、评论，或有语音交流的连接通话 30 秒，任一条件满足即为有效日。未采集的历史日期不推测。</p>
    {query.isPending ? <LoadingState /> : query.isError ? <ErrorState title="统计加载失败" message={String(query.error)} onRetry={() => void query.refetch()} /> : data ? <>
      <div className="admin-stat-grid">
        <div><strong>{data.accounts}</strong><div>正式账号</div></div>
        <div><strong>{data.active_accounts_7} / {data.active_accounts_30}</strong><div>近 7 / 30 日有效账号</div></div>
        <div><strong>{data.effective_account_days_7} / {data.effective_account_days_30}</strong><div>近 7 / 30 日账号有效日合计</div></div>
      </div>
      {data.accounts ? <div className="admin-grid-2">{Object.entries(data.distributions).map(([key, rows]) => <div key={key}>
        <h3>{dimensions[key] || key}</h3>
        {rows.map((row) => <div key={`${row.label}:${row.source}`} style={{ marginBottom: 12 }}>
          <div className="admin-row" style={{ justifyContent: "space-between" }}><span>{row.label === "unknown" ? "未知" : row.label} · {sourceLabels[row.source] || row.source}</span><span>{row.count} · {(row.count / data.accounts * 100).toFixed(1)}%</span></div>
          <progress aria-label={`${row.label} ${sourceLabels[row.source] || row.source}`} max={data.accounts} value={row.count} style={{ width: "100%", accentColor: "var(--md-sys-color-primary)" }} />
        </div>)}
      </div>)}</div> : <EmptyState title="暂无正式账号" />}
    </> : null}
  </div>;
}
