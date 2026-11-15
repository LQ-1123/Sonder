import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vitest";
import SearchConfigCard, { EvidenceView } from "./SearchConfigCard";
import WorldEventsSection from "./WorldEventsSection";

vi.stubGlobal("React", React);
const clients: QueryClient[] = [];
afterEach(() => { clients.forEach((c) => c.clear()); clients.length = 0; });
function render(node: React.ReactNode, key: string[], data: unknown) {
  const c = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
  clients.push(c); c.setQueryData(key, data);
  return renderToStaticMarkup(<QueryClientProvider client={c}>{node}</QueryClientProvider>);
}

it("offers native search and fallback key without prefilling a saved secret", () => {
  const html = render(<SearchConfigCard />, ["admin", "web-search", "config"], {
    enabled: true, native_protocol: "auto", has_fallback_key: true, key_source: "admin",
    cache_seconds: 180, timeout_seconds: 8, daily_limit: 300, max_results: 5,
    fallback_key: "must-never-prefill",
  });
  expect(html).toContain("OpenAI Responses web_search");
  expect(html).toContain("DeepSeek Search API（复用 LLM Key）");
  expect(html).toContain("Tavily 备用 API Key");
  expect(html).not.toContain("must-never-prefill");
  expect(html).toContain('id="search-key"');
});

it("shows failed and stale search results honestly with accessible source links", () => {
  const failed = renderToStaticMarkup(<EvidenceView snapshot={{ status: "unavailable", sources: [] }} />);
  expect(failed).toContain("搜索暂不可用");
  expect(failed).not.toContain("已获取来源");
  const stale = renderToStaticMarkup(<EvidenceView snapshot={{ status: "stale", sources: [{ url: "https://example.org/report", title: "Report", content: "Known report" }] }} />);
  expect(stale).toContain("资料已过期");
  expect(stale).toContain('href="https://example.org/report"');
  expect(stale).toContain('rel="noopener noreferrer"');
});

it("asks for an explicit tracking window and time zone instead of event-pool slots", () => {
  const html = render(<WorldEventsSection />, ["admin", "world-events"], { items: [] });
  expect(html).toContain('type="datetime-local"');
  expect(html).toContain('id="world-start"');
  expect(html).toContain('id="world-end"');
  expect(html).toContain('value="Asia/Shanghai"');
  expect(html).toContain("保存并自动匹配");
  expect(html).not.toContain("领取名额");
});
