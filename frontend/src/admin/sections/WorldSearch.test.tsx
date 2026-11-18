import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vitest";
import SearchConfigCard, { EvidenceView } from "./SearchConfigCard";
import WorldEventsSection from "./WorldEventsSection";
import WorldCollectionPanel, { COLLECTION_KEY } from "./WorldCollectionPanel";
import NewsSourcesPanel from "./NewsSourcesPanel";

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

it("starts with the event list and opens creation explicitly without legacy event-pool slots", () => {
  const html = render(<WorldEventsSection />, ["admin", "world-events"], { items: [] });
  expect(html).toContain("新建事件");
  expect(html).toContain("一键采集");
  expect(html).not.toContain('id="world-title"');
  expect(html).not.toContain("领取名额");
});

it("shows exact automatic times, budget failure, and image outcomes without claiming missing images", () => {
  const html=render(<WorldCollectionPanel />,COLLECTION_KEY,{
    timezone:"Asia/Shanghai",new_events:2,schedule_times:["09:00","15:00"],next_run_at:"2026-11-18T01:00:00Z",
    settings:{enabled:true,new_events_per_day:20,collector:"websearch"},budget:{search_used:30,search_limit:30,llm_used:18,llm_limit:300},blocked_reason:"budget_exhausted",
    job:{id:"j",status:"done",updated_at:1,result:{new_events:2,images:1,missing_images:1,status:"done"}},
  });
  expect(html).toContain("09:00、15:00");
  expect(html).toContain("设置自动采集时间");
  expect(html).toContain("额度已用完");
  expect(html).toContain("配图 1 条");
  expect(html).toContain("1 条暂未获取到配图，文字已保存");
});

it("shows free collection and distinguishes source image references from authorized media",()=>{
  const html=render(<WorldCollectionPanel/>,COLLECTION_KEY,{
    timezone:"Asia/Shanghai",new_events:12,schedule_times:["09:00"],next_run_at:null,
    settings:{enabled:false,new_events_per_day:20,collector:"free_news"},budget:{search_used:30,search_limit:30,llm_used:300,llm_limit:300},
    job:{id:"free",status:"done",updated_at:1,result:{new_events:12,images:0,source_images:8,missing_images:12,status:"done"}},
  });
  expect(html).toContain("免费 RSS / Atom");
  expect(html).toContain("来源带图 8 条");
  expect(html).not.toContain("额度已用完");
});

it("shows independently failed sources and a free supplement without requesting credentials",()=>{
  const html=render(<NewsSourcesPanel/>,["admin","news-sources"],{
    settings:{gdelt_enabled:true,sources:[{id:"nasa",name:"NASA",field:"science",url:"https://www.nasa.gov/feed",enabled:true}]},
    health:{sources:[{id:"nasa",status:"ok"}],gdelt:{enabled:true,status:"rate_limited"}},
  });
  expect(html).toContain("NASA · 可用");
  expect(html).toContain("限流，稍后自动重试");
  expect(html).toContain("管理新闻源");
  expect(html).toContain("不消耗模型或付费搜索次数");
});

it("renders collected local images and original news source links", () => {
  const html=render(<WorldEventsSection />,["admin","world-events"],{items:[{
    id:"e",title:"真实报道",description:"已核实内容",tags:["science"],timezone:"UTC",status:"active",minimum_score:40,
    media:["/media/report.webp","javascript:bad"],sources:[{url:"https://example.org/report",title:"原始报道"}],
  }]});
  expect(html).toContain('src="/media/report.webp"');
  expect(html).toContain('href="https://example.org/report"');
  expect(html).toContain("原始报道");
  expect(html).not.toContain("javascript:bad");
});
