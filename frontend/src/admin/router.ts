/** Hash routes survive static export and preserve existing administrator bookmarks. */
export type AdminRoute =
  | { name: "overview" } | { name: "users" } | { name: "usersAnalytics" } | { name: "userSafety" }
  | { name: "userDetail"; userId: string }
  | { name: "worldEvents" } | { name: "worldCollection" } | { name: "worldRhythm" }
  | { name: "worldPosts" } | { name: "postGenerate" } | { name: "postSettings" } | { name: "worldMedia" }
  | { name: "personaStudio"; personaId?: string } | { name: "personaPrompts" }
  | { name: "personaDna" } | { name: "personaPool" } | { name: "personaScenes" } | { name: "personaVoices" }
  | { name: "systemConfig" } | { name: "systemRelease" } | { name: "systemJobs" }
  | { name: "systemAudit" } | { name: "systemPrompt" } | { name: "systemAdvanced" } | { name: "systemLegacyEvents" } | { name: "commerceAds" };

export type AdminDomain = "overview" | "users" | "personas" | "world" | "posts" | "voices" | "providers" | "commerce" | "system";
export const DOMAIN_LABEL: Record<AdminDomain, string> = {
  overview: "工作台", users: "账号管理", personas: "AI 角色", world: "AI 世界", posts: "动态发布",
  voices: "音色库", providers: "API 与密钥", commerce: "广告管理", system: "系统设置",
};
export interface NavItem { key: string; label: string; route: AdminRoute; phase: 1 | 2 | 3; hint?: string }
export interface NavGroup { domain: AdminDomain; items: NavItem[] }
const item = (name: AdminRoute["name"], label: string, hint?: string): NavItem => ({ key: name, label, route: { name } as AdminRoute, phase: 3, hint });

/** Exactly one primary entry per workspace. Tools live inside their owning workspace. */
export const ADMIN_NAV: NavGroup[] = [
  { domain: "overview", items: [item("overview", "工作台", "今日进度与需要处理的异常")] },
  { domain: "users", items: [item("users", "账号管理", "用户资料、活跃、设备与举报")] },
  { domain: "personas", items: [item("personaStudio", "AI 角色", "角色列表与四步工坊")] },
  { domain: "world", items: [item("worldEvents", "AI 世界", "现实事件、匹配与采集")] },
  { domain: "posts", items: [item("worldPosts", "动态发布", "生成、配图、审核与定时发布")] },
  { domain: "voices", items: [item("personaVoices", "音色库", "Fish ID 导入与分类试听")] },
  { domain: "providers", items: [item("systemConfig", "API 与密钥", "上游账号与实时健康")] },
  { domain: "commerce", items: [item("commerceAds", "广告管理", "产品、角色分配与投放效果")] },
  { domain: "system", items: [item("systemRelease", "系统设置", "版本、任务、日志与平台规则")] },
];
export const WORKSPACE_NAV: Record<AdminDomain, NavItem[]> = {
  overview: [],
  users: [item("users", "账号列表"), item("usersAnalytics", "用户统计"), item("userSafety", "举报、处罚与申诉")],
  personas: [item("personaStudio", "角色与草稿"), item("personaPrompts", "角色高级覆盖")],
  world: [item("worldEvents", "世界事件与匹配"), item("worldCollection", "采集节奏")],
  posts: [item("worldPosts", "发布队列"), item("postGenerate", "生成动态"), item("worldMedia", "图片素材"), item("postSettings", "发布规则")],
  voices: [], providers: [], commerce: [],
  system: [item("systemRelease", "版本发布"), item("systemJobs", "后台任务"), item("systemAudit", "操作日志"),
    item("systemPrompt", "平台 Prompt"), item("systemAdvanced", "高级设置")],
};
export const SYSTEM_ADVANCED_NAV = [item("personaDna", "表达模板", "共享的表达 DNA 取值与默认值"), item("personaPool", "角色素材", "名字、职业、城市与兴趣素材"), item("personaScenes", "场景与口头禅", "场景示例、口头禅与禁用词"), item("worldRhythm", "高级任务参数", "维护周期与旧事件规则"), item("systemLegacyEvents", "历史事件工具", "查询角色经历和历史公共事件池")];
export function domainOf(route: AdminRoute): AdminDomain {
  switch (route.name) {
    case "overview": return "overview";
    case "users": case "usersAnalytics": case "userSafety": case "userDetail": return "users";
    case "personaStudio": case "personaPrompts": return "personas";
    case "worldEvents": case "worldCollection": return "world";
    case "worldPosts": case "postGenerate": case "postSettings": case "worldMedia": return "posts";
    case "personaVoices": return "voices";
    case "systemConfig": return "providers";
    case "commerceAds": return "commerce";
    default: return "system";
  }
}
const HASHES: Partial<Record<AdminRoute["name"], string>> = {
  overview: "/overview", users: "/users", usersAnalytics: "/accounts/analytics", userSafety: "/safety",
  worldEvents: "/world/events", worldCollection: "/world/collection", worldRhythm: "/world/rhythm",
  worldPosts: "/world/posts", postGenerate: "/posts/generate", postSettings: "/posts/settings", worldMedia: "/world/media",
  personaStudio: "/personas/studio", personaPrompts: "/personas/prompts", personaVoices: "/personas/voices",
  personaDna: "/personas/dna", personaPool: "/personas/pool", personaScenes: "/personas/scenes",
  systemConfig: "/system/config", systemRelease: "/system/release", systemJobs: "/system/jobs",
  systemAudit: "/system/audit", systemPrompt: "/system/prompt", systemAdvanced: "/system/templates", systemLegacyEvents: "/system/legacy-events", commerceAds: "/commerce/ads",
};
export function adminRouteToHash(route: AdminRoute): string {
  if (route.name === "userDetail") return `#/users/${encodeURIComponent(route.userId)}`;
  if (route.name === "personaStudio" && route.personaId) return `#/personas/studio/${encodeURIComponent(route.personaId)}`;
  return `#${HASHES[route.name] || "/overview"}`;
}
export function parseAdminRoute(hash: string): AdminRoute {
  const raw = normalizeAdminHash(hash).slice(1).replace(/\/$/, "");
  const decode = (value: string) => { try { return decodeURIComponent(value); } catch { return value; } };
  if (raw.startsWith("/users/")) return { name: "userDetail", userId: decode(raw.slice(7)) };
  if (raw.startsWith("/personas/studio/")) return { name: "personaStudio", personaId: decode(raw.slice(17)) };
  const entry = Object.entries(HASHES).find(([, path]) => path === raw);
  return entry ? { name: entry[0] } as AdminRoute : { name: "overview" };
}
export function normalizeAdminHash(hash: string): string {
  const path = (hash || "").trim().replace(/^#/, "").replace(/^\/+/, "");
  return `#/${path || "overview"}`;
}
export function activeNavItem(route: AdminRoute): NavItem | undefined {
  return ADMIN_NAV.find(group => group.domain === domainOf(route))?.items[0];
}
export function isImplemented(route: AdminRoute): boolean {
  return route.name === "userDetail" || route.name in HASHES;
}
