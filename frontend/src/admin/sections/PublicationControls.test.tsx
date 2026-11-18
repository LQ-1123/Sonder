import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vitest";
import { DraftGenerator, PublicationControls } from "./PublicationControls";

vi.stubGlobal("React", React);
const clients: QueryClient[] = [];
afterEach(() => { clients.forEach((client) => client.clear()); clients.length = 0; });
function render(node: React.ReactNode, entries: Array<[string[], unknown]>) {
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
  clients.push(client);
  entries.forEach(([key, data]) => client.setQueryData(key, data));
  return renderToStaticMarkup(<QueryClientProvider client={client}>{node}</QueryClientProvider>);
}

it("shows actual attempt usage, collection counts and separate pacing controls", () => {
  const data = {
    settings: { posts_per_local_day: 2, minimum_gap_hours: 4, auto_publish: true },
    counts: { queued: 3, waiting_media: 2 },
    budget: { day: "2026-11-15", llm_used: 18, llm_limit: 300, search_used: 4, search_limit: 30 },
    collection: { new_events: 5, settings: { enabled: true, rounds_per_day: 4, new_events_per_day: 20, field_weights: { science: 2, culture: 1 } }, rounds: [{ slot: 0, status: "done" }, { slot: 1, status: "pending", reason: "budget_exhausted" }] },
  };
  const html = render(<PublicationControls mode="collection" />, [[["admin", "publication-status"], data]]);
  const publisher = render(<PublicationControls mode="publication" />, [[["admin", "publication-status"], data]]);
  expect(html).toContain("18/300");
  expect(html).toContain("4/30");
  expect(html).not.toContain('id="publication-day-cap"');
  expect(publisher).toContain('id="publication-day-cap"');
  expect(publisher).toContain('id="publication-gap"');
  expect(publisher).not.toContain('id="collection-weight-culture"');
  expect(html).toContain('id="collection-weight-culture"');
  expect(html).toContain("budget_exhausted");
  expect(html).toContain("授权图片");
});

it("offers selected roles and bounded random generation for world developments", () => {
  const html = render(<DraftGenerator defaultSource="world" eventId="we_fixture" />, [
    [["admin", "posts", "personas"], { items: [{ id: "p1", nickname: "One" }] }],
  ]);
  expect(html).toContain("指定角色");
  expect(html).toContain("随机 N 个角色");
  expect(html).toContain('id="generate-count-we_fixture"');
  expect(html).toContain('value="world" selected=""');
  expect(html).toContain("知情不等于参与");
});
