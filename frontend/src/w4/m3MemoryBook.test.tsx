import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.stubGlobal("React", React);

vi.mock("./store", () => ({
  useApp: (selector?: (s: any) => any) => {
    const state = {
      showToast: vi.fn(),
      reloadAll: vi.fn(async () => undefined),
      penpal: { singlePenpalMode: true, locked: true, friendId: "f-1", personaId: "p-1", lockedAt: "2026-12-29" },
    };
    return selector ? selector(state) : state;
  },
}));

import { backRoute, isInternalNotificationRoute, parseRoute, routeToHash, sectionOf } from "./navigation";
import { MEMORY_CATEGORY_LABELS, MemoryBookPane } from "./components/MemoryBookPane";

describe("M3 MemoryBookPane & memories route", () => {
  it("supports #/memories route roundtrip under 'me' section", () => {
    const route = { name: "memories" } as const;
    expect(routeToHash(route)).toBe("#/memories");
    expect(parseRoute("#/memories")).toEqual(route);
    expect(sectionOf(route)).toBe("me");
    expect(backRoute(route)).toEqual({ name: "me" });
    expect(isInternalNotificationRoute("#/memories")).toBe(true);
  });

  it("renders MemoryBookPane with title, category filters, and add form", () => {
    const html = renderToStaticMarkup(<MemoryBookPane />);
    expect(html).toContain("TA 眼里的你");
    expect(html).toContain("删除后不会保留原文");
    expect(html).toContain(MEMORY_CATEGORY_LABELS.profile);
    expect(html).toContain(MEMORY_CATEGORY_LABELS.interest);
    expect(html).toContain(MEMORY_CATEGORY_LABELS.open_loop);
    expect(html).toContain("添加");
  });
});
