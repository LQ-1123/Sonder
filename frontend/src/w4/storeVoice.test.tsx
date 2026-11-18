import React from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Message } from "./model";

// Drive the actual provider callbacks without a browser or a second React renderer.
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
vi.mock("./apiFacade", () => ({ ...api }));
vi.mock("./api", () => ({ mapClientBootstrap: vi.fn(), uploadChatImage: vi.fn(), addExpression: vi.fn() }));
vi.mock("./v3/clientApi", () => ({ clientApi: {}, nativeBridge: {} }));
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
    expect(host.dirty).toBe(false);
    return host.store.getState();
  };
  host.unmount = () => { host.slots.forEach((slot: any) => slot?.cleanup?.()); host.slots = []; };
  hosts.push(host);
  host.render();
  return host;
}
async function settle(host: any) { for (let i = 0; i < 10; i++) { await Promise.resolve(); host.render(); } }
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((r, j) => { resolve = r; reject = j; });
  return { promise, resolve, reject };
}
function saved(clientId: string, patch: Partial<Message> = {}): Message {
  return { id: `server-${clientId}`, clientId, friendId: "friend-a", from: "me", kind: "voice", text: "Hello", time: new Date().toISOString(), audio: "/audio/saved.webm", ...patch };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  vi.stubGlobal("React", React);
  vi.stubGlobal("document", Object.assign(new EventTarget(), { visibilityState: "visible" }));
  vi.stubGlobal("window", { localStorage: {}, setTimeout, clearTimeout });
  vi.spyOn(URL, "createObjectURL").mockImplementation(() => `blob:voice-${Math.random()}`);
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
});
afterEach(() => {
  hosts.splice(0).forEach((host) => host.unmount());
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("keeps a failed recording playable and retries the same Blob and client id as voice", async () => {
  api.sendVoiceBlob.mockResolvedValueOnce(null);
  const host = mount();
  const blob = new Blob(["recorded words"], { type: "audio/webm" });
  await host.render().sendVoiceBlob("friend-a", blob, 2100, { openTranscript: true });
  let state = host.render();
  expect(state.messages).toHaveLength(1);
  const failed = state.messages[0];
  expect(failed).toMatchObject({ kind: "voice", failed: true, shownText: true, durationMs: 2100 });
  expect(failed.clientId).toEqual(expect.any(String));
  expect(failed.id).toMatch(/^pending-/);
  expect(failed.audio).toMatch(/^blob:/);
  expect(state.typing["friend-a"]).toBe(false);
  expect(URL.revokeObjectURL).not.toHaveBeenCalled();

  api.sendVoiceBlob.mockResolvedValueOnce([saved(failed.clientId)]);
  state.retryMessage(failed.id);
  await settle(host);
  state = host.render();
  expect(api.sendVoiceBlob).toHaveBeenNthCalledWith(1, "friend-a", blob, 2100, failed.clientId);
  expect(api.sendVoiceBlob).toHaveBeenNthCalledWith(2, "friend-a", blob, 2100, failed.clientId);
  expect(api.sendText).not.toHaveBeenCalled();
  expect(state.messages).toHaveLength(1);
  expect(state.messages[0]).toMatchObject({ id: `server-${failed.clientId}`, shownText: true });
  expect(state.messages[0].failed).toBeUndefined();
  expect(URL.revokeObjectURL).toHaveBeenCalledWith(failed.audio);
});

it("clears typing after a rejected upload and retains the recording for retry", async () => {
  api.sendVoiceBlob.mockRejectedValueOnce(new TypeError("Failed to fetch"));
  const host = mount();
  await expect(host.render().sendVoiceBlob("friend-a", new Blob(["voice"]), 2000)).resolves.toBeUndefined();
  expect(host.render().typing["friend-a"]).toBe(false);
  expect(host.render().messages[0]).toMatchObject({ kind: "voice", failed: true });
});

it("keeps the shared typing count until overlapping text and voice sends finish", async () => {
  const text = deferred<Message[]>();
  const voice = deferred<Message[]>();
  api.sendText.mockReturnValueOnce(text.promise);
  api.sendVoiceBlob.mockReturnValueOnce(voice.promise);
  const host = mount();
  host.render().sendText("friend-a", "Hello from text");
  const sendingVoice = host.render().sendVoiceBlob("friend-a", new Blob(["voice"]), 2500);
  const voiceId = host.render().messages.find((m: Message) => m.kind === "voice")?.clientId;
  voice.resolve([saved(voiceId)]);
  await sendingVoice;
  expect(host.render().typing["friend-a"]).toBe(true);
  const textId = host.render().messages.find((m: Message) => m.kind === "text")?.clientId;
  text.resolve([saved(textId, { kind: "text", text: "Hello from text" })]);
  await settle(host);
  expect(host.render().typing["friend-a"]).toBe(false);
});

it("keeps reply failures retryable after a thread refresh confirms the uploaded user message", async () => {
  api.sendVoiceBlob.mockRejectedValueOnce(new Error("语音已收到，但对方暂时没能回复，请点重试"));
  const host = mount();
  await host.render().sendVoiceBlob("friend-a", new Blob(["voice"]), 2000);
  const failed = host.render().messages[0];
  api.fetchMessages.mockResolvedValueOnce([saved(failed.clientId)]);
  await host.render().loadThread("friend-a");
  expect(host.render().messages[0]).toMatchObject({ clientId: failed.clientId, failed: true });
  expect(host.render().toast.text).toContain("语音已收到");
  api.sendVoiceBlob.mockResolvedValueOnce([saved(failed.clientId)]);
  host.render().retryMessage(host.render().messages[0].id);
  await settle(host);
  expect(host.render().messages[0].failed).toBeUndefined();
});

it("releases retained recording URLs when the provider unmounts", async () => {
  api.sendVoiceBlob.mockResolvedValueOnce(null);
  const host = mount();
  await host.render().sendVoiceBlob("friend-a", new Blob(["voice"]), 2000);
  const url = host.render().messages[0].audio;
  host.unmount();
  expect(URL.revokeObjectURL).toHaveBeenCalledWith(url);
});

it("coalesces repeated retry taps while preserving the same recording", async () => {
  api.sendVoiceBlob.mockResolvedValueOnce(null);
  const host = mount();
  await host.render().sendVoiceBlob("friend-a", new Blob(["voice"]), 2000);
  const state = host.render();
  const target = state.messages[0];
  const retry = deferred<Message[]>();
  api.sendVoiceBlob.mockReturnValueOnce(retry.promise);
  state.retryMessage(target.id);
  state.retryMessage(target.id);
  expect(api.sendVoiceBlob).toHaveBeenCalledTimes(2);
  retry.resolve([saved(target.clientId)]);
  await settle(host);
  expect(host.render().messages).toHaveLength(1);
  expect(host.render().typing["friend-a"]).toBe(false);
});

it("keeps local audio usable when a successful receipt has no audio URL yet", async () => {
  const response = deferred<Message[]>();
  api.sendVoiceBlob.mockReturnValueOnce(response.promise);
  const host = mount();
  const sending = host.render().sendVoiceBlob("friend-a", new Blob(["voice"]), 2000);
  const pending = host.render().messages[0];
  response.resolve([saved(pending.clientId, { audio: undefined })]);
  await sending;
  expect(host.render().messages[0].audio).toBe(pending.audio);
  expect(URL.revokeObjectURL).not.toHaveBeenCalled();
  host.unmount();
  expect(URL.revokeObjectURL).toHaveBeenCalledWith(pending.audio);
});

it("releases in-flight recordings on logout and absorbs a late upload rejection", async () => {
  const response = deferred<Message[]>();
  api.sendVoiceBlob.mockReturnValueOnce(response.promise);
  const host = mount();
  const sending = host.render().sendVoiceBlob("friend-a", new Blob(["voice"]), 2000);
  const pending = host.render().messages[0];
  host.unmount();
  response.reject(new TypeError("Failed to fetch"));
  await expect(sending).resolves.toBeUndefined();
  expect(URL.revokeObjectURL).toHaveBeenCalledExactlyOnceWith(pending.audio);
});
