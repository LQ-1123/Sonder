"use client";
import { DraftGenerator, PublicationControls } from "./PublicationControls";
import PlatformPromptCard from "./PlatformPromptCard";
import EngagementSummary from "./EngagementSummary";
import WorldEventsSection from "./WorldEventsSection";
import { SYSTEM_ADVANCED_NAV, adminRouteToHash } from "../router";
import { navigateAdmin } from "../unsaved";

export function CollectionSection() {
  return <section className="admin-section"><div className="admin-section-head"><div><h1 className="admin-section-title">采集节奏</h1><p className="admin-section-desc">按上海运营日采集现实事件，跟踪领域供给与调用次数。</p></div></div><PublicationControls mode="collection"/></section>;
}
export function PostSettingsSection() {
  return <section className="admin-section"><div className="admin-section-head"><div><h1 className="admin-section-title">发布规则</h1><p className="admin-section-desc">所有动态共用角色当地日期的频率限制，内容提前生成、按时发布。</p></div></div><PublicationControls mode="publication"/></section>;
}
export function PostGenerateSection() {
  return <section className="admin-section"><div className="admin-section-head"><div><h1 className="admin-section-title">生成动态</h1><p className="admin-section-desc">选角色、选内容来源，生成后进入统一队列审核、配图和排期。</p></div></div><DraftGenerator/></section>;
}
export function PlatformRulesSection() {
  return <section className="admin-section"><div className="admin-section-head"><div><h1 className="admin-section-title">平台全局 Prompt</h1><p className="admin-section-desc">基础规则统一作用于所有角色；保存前可比较版本和查看组装结果。</p></div></div><PlatformPromptCard/></section>;
}
export function UserAnalyticsSection() {
  return <section className="admin-section"><div className="admin-section-head"><div><h1 className="admin-section-title">用户统计</h1><p className="admin-section-desc">用户填写的资料与实际使用行为；未知数据单独显示，学习语言与会说的语言分开统计。</p></div></div><EngagementSummary/></section>;
}
export function WorldWorkspaceSection() {
  return <section className="admin-section"><div className="admin-section-head"><div><h1 className="admin-section-title">世界事件</h1><p className="admin-section-desc">采集事实、整理来源并匹配感兴趣的角色。知情记录不等同于亲历。</p></div></div><WorldEventsSection/></section>;
}
export function SystemAdvancedSection() {
  return <section className="admin-section"><div className="admin-section-head"><div><h1 className="admin-section-title">高级设置</h1><p className="admin-section-desc">共享模板和维护工具。具体角色的资料、声音与表达在 AI 角色中编辑。</p></div></div><div className="admin-action-list">{SYSTEM_ADVANCED_NAV.map(item => <a key={item.key} href={adminRouteToHash(item.route)} onClick={event => {event.preventDefault();navigateAdmin(adminRouteToHash(item.route));}}><div><strong>{item.label}</strong><small>{item.hint}</small></div><span>↗</span></a>)}</div></section>;
}
