import { describe, expect, it } from "vitest";
import { ADMIN_NAV, WORKSPACE_NAV, adminRouteToHash, domainOf, parseAdminRoute } from "./router";

describe("administrator workspaces", () => {
  it("offers exactly nine operator workspaces", () => {
    expect(ADMIN_NAV.flatMap(group => group.items).map(item => item.label)).toEqual([
      "工作台", "账号管理", "AI 角色", "AI 世界", "动态发布", "音色库", "API 与密钥", "广告管理", "系统设置",
    ]);
  });
  it("keeps legacy deep links in the correct workspace", () => {
    for (const [hash, domain] of [
      ["#/world/posts", "posts"], ["#/world/media", "posts"],
      ["#/personas/voices", "voices"], ["#/system/config", "providers"],
      ["#/personas/dna", "system"], ["#/personas/pool", "system"],
      ["#/personas/scenes", "system"], ["#/personas/prompts", "personas"],
      ["#/safety", "users"],
    ]) expect(domainOf(parseAdminRoute(hash))).toBe(domain);
  });
  it("round trips nested workspace links and escaped user IDs", () => {
    for (const group of Object.values(WORKSPACE_NAV)) {
      for (const item of group) expect(parseAdminRoute(adminRouteToHash(item.route))).toEqual(item.route);
    }
    const detail = { name: "userDetail", userId: "u/with spaces" } as const;
    expect(parseAdminRoute(adminRouteToHash(detail))).toEqual(detail);
    expect(parseAdminRoute("#/does/not/exist")).toEqual({ name: "overview" });
  });
});
