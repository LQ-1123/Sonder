import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
  sendVoiceBlob: vi.fn(),
  sendText: vi.fn(),
  sendTextStream: vi.fn(),
  speakMessage: vi.fn(),
  fetchMessages: vi.fn(),
  loadAll: vi.fn(async () => null),
}));
const latencySpy = vi.hoisted(() =>
  vi.fn(async (_payload: { turn_ref: string; channel: string; client_ttft_ms: number; client_total_ms: number }) => ({ ok: true })),
);
vi.mock("./apiFacade", () => ({ ...api }));
vi.mock("./api", async (original) => {
  const actual = await original<typeof import("./api")>();
  return {
    ...actual,
    mapClientBootstrap: vi.fn(),
    uploadChatImage: vi.fn(),
    addExpression: vi.fn(),
  };
});
vi.mock("./v3/clientApi", () => ({ clientApi: { latency: latencySpy }, nativeBridge: {} }));
vi.mock("./v3/clientEvents", () => ({ connectClientEvents: () => () => undefined }));
vi.mock("./queryClient", () => ({ queryClient: { fetchQuery: ({ queryFn }: any) => queryFn() } }));
vi.mock("./socialChanges", () => ({ subscribeSocialChanges: () => () => undefined }));
vi.mock("./notify", () => ({ playMessageSound: vi.fn(), playRequestSound: vi.fn(), unlockNotifyAudio: vi.fn() }));
vi.mock("./navigationStore", () => ({ useNavigation: { getState: () => ({ route: { name: "chat", friendId: "friend-a" } }) } }));

import { AppProvider } from "./store";
import { sendTextStream as realSendTextStream } from "./api";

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

async function flush(host: any, ticks = 8) {
  for (let i = 0; i < ticks; i++) {
    await Promise.resolve();
    host.render();
  }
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

describe("M1 streaming text & on-demand click-to-speak", () => {
  it("streams delta chunks before done, reconciles cleanly, and reports real TTFT <= total without chat text", async () => {
    let resolveDone!: (msgs: Message[]) => void;
    let onDeltaFn: ((delta: string) => void) | undefined;
    let nowValue = 1000;
    vi.spyOn(performance, "now").mockImplementation(() => nowValue);

    api.sendTextStream.mockImplementation((_friendId: string, _text: string, _cid: string, cbs?: { onDelta?: (d: string) => void }) => {
      onDeltaFn = cbs?.onDelta;
      return new Promise<Message[]>((resolve) => {
        resolveDone = resolve;
      });
    });

    const host = mount();
    host.render().sendText("friend-a", "private secret message");
    await flush(host, 4);

    // First token arrives at +120ms
    nowValue = 1120;
    onDeltaFn?.("Hello ");
    host.render();
    let msgs = host.render().messagesOf("friend-a");
    const streaming = msgs.find((m: Message) => m.id.startsWith("stream-"));
    expect(streaming).toBeDefined();
    expect(streaming?.text).toBe("Hello ");
    // Zero automatic TTS calls when text arrives
    expect(api.speakMessage).not.toHaveBeenCalled();

    // Second token arrives at +240ms
    nowValue = 1240;
    onDeltaFn?.("world!");
    host.render();
    msgs = host.render().messagesOf("friend-a");
    expect(msgs.find((m: Message) => m.id.startsWith("stream-"))?.text).toBe("Hello world!");

    // Stream completes at +360ms
    nowValue = 1360;
    const cid = msgs.find((m: Message) => m.from === "me")?.clientId;
    resolveDone([
      { id: "srv-u1", clientId: cid, friendId: "friend-a", from: "me", kind: "text", text: "private secret message", time: new Date().toISOString() },
      { id: "srv-f1", friendId: "friend-a", from: "friend", kind: "text", text: "Hello world!", time: new Date().toISOString() },
    ]);
    await flush(host, 10);

    msgs = host.render().messagesOf("friend-a");
    expect(msgs.some((m: Message) => m.id.startsWith("stream-"))).toBe(false);
    expect(msgs.find((m: Message) => m.id === "srv-f1")?.text).toBe("Hello world!");
    expect(api.speakMessage).not.toHaveBeenCalled();

    expect(latencySpy).toHaveBeenCalledTimes(1);
    const payload = latencySpy.mock.calls[0]?.[0];
    expect(payload?.channel).toBe("chat_text");
    expect(payload?.client_ttft_ms).toBe(120);
    expect(payload?.client_total_ms).toBe(360);
    expect(JSON.stringify(payload)).not.toContain("private secret message");
  });

  it("calls speakMessage only on click, preserves text on failure, and succeeds on retry", async () => {
    api.sendTextStream.mockResolvedValueOnce([
      { id: "srv-u2", friendId: "friend-a", from: "me", kind: "text", text: "hi", time: new Date().toISOString() },
      { id: "srv-f2", friendId: "friend-a", from: "friend", kind: "text", text: "Nice to meet you!", time: new Date().toISOString() },
    ]);

    const host = mount();
    host.render().sendText("friend-a", "hi");
    await flush(host, 10);
    expect(api.speakMessage).not.toHaveBeenCalled();

    // First click fails (e.g. TTS unconfigured 503) -> preserves text and marks failed
    api.speakMessage.mockRejectedValueOnce(new Error("TTS 未配置"));
    const firstResult = await host.render().speakMessage("srv-f2");
    host.render();
    expect(firstResult).toBeNull();
    let reply = host.render().messagesOf("friend-a").find((m: Message) => m.id === "srv-f2");
    expect(reply?.text).toBe("Nice to meet you!");
    expect(reply?.audioStatus).toBe("failed");
    expect(reply?.audioError).toBe("TTS 未配置");
    expect(reply?.audio).toBeUndefined();

    // Retry click succeeds -> updates audio and marks ready
    api.speakMessage.mockResolvedValueOnce({
      message: {
        id: "srv-f2",
        friendId: "friend-a",
        from: "friend",
        kind: "text",
        text: "Nice to meet you!",
        audio: "/api/v2/audio/tts_abc.mp3",
        audioStatus: "ready",
        time: new Date().toISOString(),
      },
      audioUrl: "/api/v2/audio/tts_abc.mp3",
    });
    const retryResult = await host.render().speakMessage("srv-f2");
    host.render();
    expect(retryResult).toBe("/api/v2/audio/tts_abc.mp3");
    reply = host.render().messagesOf("friend-a").find((m: Message) => m.id === "srv-f2");
    expect(reply?.text).toBe("Nice to meet you!");
    expect(reply?.audio).toBe("/api/v2/audio/tts_abc.mp3");
    expect(reply?.audioStatus).toBe("ready");
  });

  it("sendTextStream parses chunked NDJSON lines incrementally", async () => {
    const encoder = new TextEncoder();
    const chunks = [
      encoder.encode('{"type":"user_message","user_message":{"id":"u1","friend_id":"f1","sender":"user","msg_type":"text","transcript":"hi","created_at":"2026-12-29T10:00:00Z"}}\n{"type":"delta","text":"Hel'),
      encoder.encode('lo"}\n{"type":"delta","text":" there"}\n{"type":"done","user_message":{"id":"u1","friend_id":"f1","sender":"user","msg_type":"text","transcript":"hi","created_at":"2026-12-29T10:00:00Z"},"friend_messages":[{"id":"m1","friend_id":"f1","sender":"friend","msg_type":"text","transcript":"Hello there","created_at":"2026-12-29T10:00:01Z"}]}\n'),
    ];
    let idx = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (idx < chunks.length) controller.enqueue(chunks[idx++]);
        else controller.close();
      },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(stream, { status: 200, headers: { "Content-Type": "application/x-ndjson" } })),
    );

    const deltas: string[] = [];
    const seenUsers: Message[] = [];
    const result = await realSendTextStream("f1", "hi", "cid-stream-1", {
      onUserMessage: (m) => seenUsers.push(m),
      onDelta: (d) => deltas.push(d),
    });

    expect(seenUsers).toHaveLength(1);
    expect(seenUsers[0].id).toBe("u1");
    expect(deltas).toEqual(["Hello", " there"]);
    expect(result).not.toBeNull();
    expect(result?.map((m) => m.id)).toEqual(["u1", "m1"]);
    expect(result?.[1].text).toBe("Hello there");
  });
});
