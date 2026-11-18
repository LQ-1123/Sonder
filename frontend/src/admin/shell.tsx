"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { Activity, Users, UserRound, Globe2, Send, AudioLines, KeyRound, Megaphone, Settings, LogOut, ChevronRight, Menu, X } from "lucide-react";
import type { AdminRoute } from "./router";
import { ADMIN_NAV, DOMAIN_LABEL, WORKSPACE_NAV, SYSTEM_ADVANCED_NAV, adminRouteToHash, domainOf, normalizeAdminHash, parseAdminRoute } from "./router";
import { hasUnsavedAdminChanges, navigateAdmin, confirmAdminHistoryNavigation } from "./unsaved";
import { logout } from "./api";

export function useAdminRoute(): [AdminRoute, (route: AdminRoute) => void] {
  const [hash, setHash] = useState("#/overview");
  const previousHash = useRef("#/overview");
  useEffect(() => {
    const initial = normalizeAdminHash(window.location.hash);
    window.history.replaceState(null, "", initial); previousHash.current = initial; setHash(initial);
    const onHashChange = () => {
      const next = normalizeAdminHash(window.location.hash);
      if (next === previousHash.current) return;
      if (!confirmAdminHistoryNavigation(next)) {
        window.history.replaceState(null, "", previousHash.current);
        return;
      }
      previousHash.current = next; setHash(next);
    };
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      if (hasUnsavedAdminChanges()) { event.preventDefault(); event.returnValue = ""; }
    };
    window.addEventListener("hashchange", onHashChange); window.addEventListener("beforeunload", onBeforeUnload);
    return () => { window.removeEventListener("hashchange", onHashChange); window.removeEventListener("beforeunload", onBeforeUnload); };
  }, []);
  const navigate = useCallback((route: AdminRoute) => navigateAdmin(adminRouteToHash(route)), []);
  return [parseAdminRoute(hash), navigate];
}
const ICONS = { overview: Activity, users: Users, personas: UserRound, world: Globe2, posts: Send, voices: AudioLines, providers: KeyRound, commerce: Megaphone, system: Settings };
export function Sidebar({ current, detailed = false }: { current: AdminRoute; detailed?: boolean }) {
  const [opened, setOpened] = useState(false);
  const domain = domainOf(current);
  return <>
    <button className="admin-mobile-menu admin-btn" aria-label={opened ? "关闭导航" : "打开导航"} aria-expanded={opened} onClick={() => setOpened(value => !value)}>{opened ? <X size={20}/> : <Menu size={20}/>}</button>
    {opened ? <button className="admin-sidebar-scrim" aria-label="关闭导航" onClick={() => setOpened(false)}/> : null}
    <aside className="admin-sidebar" data-open={opened || undefined}>
      <a className="admin-sidebar-brand" href="#/overview" onClick={event => { event.preventDefault(); navigateAdmin("#/overview"); }}><span className="admin-brand-mark">s</span><div><div className="admin-sidebar-brand-text">Sonder<span> / admin</span></div><div className="admin-sidebar-brand-sub">运营控制台</div></div></a>
      <nav className="admin-nav" aria-label="管理台导航">{ADMIN_NAV.map(group => {
        const entry = group.items[0]; const Icon = ICONS[group.domain];
        return <div key={group.domain}><a href={adminRouteToHash(entry.route)} className="admin-nav-item" aria-current={domain === group.domain ? "page" : undefined} title={entry.hint} onClick={event => { event.preventDefault(); navigateAdmin(adminRouteToHash(entry.route)); setOpened(false); }}><Icon size={18} strokeWidth={1.7}/><span>{entry.label}</span>{domain === group.domain ? <ChevronRight size={14} className="admin-nav-arrow"/> : null}</a>{detailed ? [...WORKSPACE_NAV[group.domain],...(group.domain === "system" ? SYSTEM_ADVANCED_NAV : [])].map(tool=><a className="admin-nav-item admin-detailed-nav" key={tool.key} href={adminRouteToHash(tool.route)} onClick={event=>{event.preventDefault();navigateAdmin(adminRouteToHash(tool.route));setOpened(false);}}>{tool.label}</a>) : null}</div>;
      })}</nav>
      <div className="admin-sidebar-foot"><span className="admin-environment"><i/> 运营工作区</span><button type="button" className="admin-btn" data-variant="ghost" onClick={() => { if (!hasUnsavedAdminChanges() || window.confirm("有未保存的修改，确定退出吗？")) void logout(); }}><LogOut size={15}/>退出管理台</button></div>
    </aside>
  </>;
}
export function WorkspaceNav({ route }: { route: AdminRoute }) {
  const entries = WORKSPACE_NAV[domainOf(route)];
  if (!entries.length) return null;
  return <nav className="admin-workspace-nav" aria-label={`${DOMAIN_LABEL[domainOf(route)]}子导航`}>{entries.map(entry => {
    const active = route.name === entry.route.name || (route.name === "userDetail" && entry.route.name === "users") || (entry.route.name === "systemAdvanced" && SYSTEM_ADVANCED_NAV.some(item => item.route.name === route.name));
    return <a href={adminRouteToHash(entry.route)} key={entry.key} aria-current={active ? "page" : undefined} onClick={event => { event.preventDefault(); navigateAdmin(adminRouteToHash(entry.route)); }}>{entry.label}</a>;
  })}</nav>;
}
export function Topbar({ title }: { title: string }) {
  return <header className="admin-topbar"><span className="admin-topbar-breadcrumb">运营控制台</span><ChevronRight size={14}/><div className="admin-topbar-title">{title}</div><div className="admin-topbar-spacer"/><a className="admin-topbar-client" href="/" target="_blank" rel="noreferrer">打开客户端 ↗</a></header>;
}
