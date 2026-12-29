import React from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Message } from "./model";

const runtime = vi.hoisted(() => ({ current: null as any }));
vi.mock("react", async (original) => {
  const actual = await original<typeof import("react")>();
  const memo = (fn: () => unknown, deps: unknown[]) => {
    const host = runtime.current;
    const index = host.cursor++;
    const previous = host.slots[index];
    if (!previous || deps.some((dep, i) => !Object.is(dep, previous.deps[i]))) {
      host.slots[index] = { value: fn(), deps };
    }
    return host.slots[index].value;
  };
  const effect = (fn: () => unknown, deps?: unknown[], layout = false) => {
    const host = runtime.current;
    const index = host.cursor++;
    const previous = host.slots[index];
    if (!previous || !deps || deps.some((dep, i) => !Object.is(dep, previous.deps?.[i]))) {
      const slot = { deps, cleanup: previous?.cleanup };
      host.slots[index] = slot;
      (layout ? host.layouts : host.effects).push(() => {
        slot.cleanup?.();
        slot.cleanup = fn();
      });
    }
  };
  return {
    ...actual,
    useState(initial: unknown) {
      const host = runtime.current;
      const index = host.cursor++;
      if (!(index in host.slots)) host.slots[index] = typeof initial === "function" ? initial() : initial;
      return [host.slots[index], (next: unknown) => {
        const value = typeof next === "function" ? next(host.slots[index]) : next;
        if (!Object.is(value, host.slots[index])) { host.slots[index] = value; host.dirty = true; }
      }];
    },
    useRef(initial: unknown) {
      const host = runtime.current;
      const index = host.cursor++;
      return host.slots[index] ??= { current: initial };
    },
    useMemo: memo,
    useCallback: (fn: () => unknown, deps: unknown[]) => memo(() => fn, deps),
    useEffect: effect,
    useLayoutEffect: (fn: () => unknown, deps?: unknown[]) => effect(fn, deps, true),
  };
});

const api = vi.hoisted(() => ({
  sendVoiceBlob: vi.fn(), sendText: vi.fn(), fetchMessages: vi.fn(), loadAll: vi.fn(async () => null),
}));
const latencySpy = vi.hoisted(() => vi.fn(async (_payload: { turn_ref: string; channel: string; client_ttft_ms: number; client_total_ms: number }) => ({ ok: true })));
vi.mock("./apiFacade", () => ({ ...api }));
vi.mock("./api", () => ({ mapClientBootstrap: vi.fn(), uploadChatImage: vi.fn(), addExpression: vi.fn() }));
vi.mock("./v3/clientApi", () => ({ clientApi: { latency: latencySpy }, nativeBridge: {} }));
vi.mock("./v3/clientEvents", () => ({ connectClientEvents: () => () => undefined }));
vi.mock("./queryClient", () => ({ queryClient: { fetchQuery: ({ queryFn }: any) => queryFn() } }));
vi.mock("./socialChanges", () => ({ subscribeSocialChanges: () => () => undefined }));
vi.mock("./notify", () => ({ playMessageSound: vi.fn(), playRequestSound: vi.fn(), unlockNotifyAudio: vi.fn() }));
vi.mock("./navigationStore", () => ({ useNavigation: { getState: () => ({ route: { name: "chat", friendId: "friend-a" } }) } }));

import { AppProvider } from "./store";

const hosts: any[] = [];
function mount() {
  const host: any = { cursor: 0, slots: [], layouts: [], effects: [], dirty: true };
  host.render = () => {
    for (let pass = 0; pass < 20 && host.dirty; pass++) {
      host.dirty = false;
      host.cursor = 0;
      runtime.current = host;
      const node = AppProvider({ children: null }) as React.ReactElement<any>;
      host.store = node.props.value;
      host.layouts.splice(0).forEach((run: () => void) => run());
      host.effects.splice(0).forEach((run: () => void) => run());
    }
    return host.store.getState();
  };
  host.unmount = () => { host.slots.forEach((slot: any) => slot?.cleanup?.()); host.slots = []; };
  hosts.push(host);
  host.render();
  return host;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("React", React);
  vi.stubGlobal("document", Object.assign(new EventTarget(), { visibilityState: "visible" }));
  vi.stubGlobal("window", { localStorage: {}, setTimeout, clearTimeout });
});
afterEach(() => {
  hosts.splice(0).forEach((host) => host.unmount());
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("reports numeric client TTFT/total latency without sending chat text", async () => {
  const reply: Message[] = [
    { id: "m-user", clientId: "cid-1", friendId: "friend-a", from: "me", kind: "text", text: "secret text", time: new Date().toISOString() },
    { id: "m-reply", friendId: "friend-a", from: "friend", kind: "text", text: "Hi there!", time: new Date().toISOString() },
  ];
  api.sendText.mockResolvedValueOnce(reply);
  const host = mount();
  host.render().sendText("friend-a", "secret text");
  for (let i = 0; i < 10; i++) {
    await Promise.resolve();
    host.render();
  }
  expect(latencySpy).toHaveBeenCalledTimes(1);
  const payload = latencySpy.mock.calls[0]?.[0];
  expect(payload).toBeDefined();
  expect(payload!.channel).toBe("chat_text");
  expect(payload!.client_ttft_ms).toBeGreaterThanOrEqual(0);
  expect(payload!.client_total_ms).toBeGreaterThanOrEqual(0);
  expect(JSON.stringify(payload)).not.toContain("secret text");
});
