import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createChatBufferController } from "./chatBufferController";
import type { BufferedReplyMode } from "./types";

describe("chatBufferController (WeChat-style multi-bubble buffering)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("merges 3 rapid bubbles ('我' -> '喜欢' -> '你') into 1 evaluate and 1 normal reply", async () => {
    let seq = 0;
    const enqueue = vi.fn(async (text: string) => {
      seq += 1;
      return { id: `m${seq}`, text };
    });
    const evaluate = vi.fn(async (ids: string[]) => ({
      status: "complete" as const,
      pending_ids: ids,
      combined_text: "我喜欢你",
      wait_seconds: 60,
      judge: "rule" as const,
    }));
    const replyStream = vi.fn(async (_ids: string[], _mode: BufferedReplyMode) => undefined);
    const onWaitingMoreChange = vi.fn();

    const ctrl = createChatBufferController({
      enqueue,
      evaluate,
      replyStream,
      onWaitingMoreChange,
      burstDebounceMs: 2200,
      incompleteWaitMs: 60_000,
    });

    await ctrl.send("我");
    await vi.advanceTimersByTimeAsync(300);
    await ctrl.send("喜欢");
    await vi.advanceTimersByTimeAsync(300);
    await ctrl.send("你");

    expect(enqueue).toHaveBeenCalledTimes(3);
    expect(evaluate).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(2200);
    expect(evaluate).toHaveBeenCalledTimes(1);
    expect(evaluate).toHaveBeenCalledWith(["m1", "m2", "m3"]);
    expect(replyStream).toHaveBeenCalledTimes(1);
    expect(replyStream).toHaveBeenCalledWith(["m1", "m2", "m3"], "normal", expect.any(AbortSignal));
    expect(onWaitingMoreChange).not.toHaveBeenCalledWith(true);
  });

  it("waits 60s on incomplete fragment and fires incomplete_timeout when silent", async () => {
    const enqueue = vi.fn(async (text: string) => ({ id: "m1", text }));
    const evaluate = vi.fn(async (ids: string[]) => ({
      status: "incomplete" as const,
      pending_ids: ids,
      combined_text: "我刚才看到",
      wait_seconds: 60,
      judge: "rule" as const,
    }));
    const replyStream = vi.fn(async () => undefined);
    const onWaitingMoreChange = vi.fn();

    const ctrl = createChatBufferController({
      enqueue,
      evaluate,
      replyStream,
      onWaitingMoreChange,
      burstDebounceMs: 2200,
      incompleteWaitMs: 60_000,
    });

    await ctrl.send("我刚才看到");
    await vi.advanceTimersByTimeAsync(2200);

    expect(onWaitingMoreChange).toHaveBeenLastCalledWith(true);
    expect(replyStream).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(59_000);
    expect(replyStream).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1_000);
    expect(replyStream).toHaveBeenCalledTimes(1);
    expect(replyStream).toHaveBeenCalledWith(["m1"], "incomplete_timeout", expect.any(AbortSignal));
    expect(onWaitingMoreChange).toHaveBeenLastCalledWith(false);
  });

  it("cancels 60s timer when user follows up at 10s and sends 1 merged normal reply", async () => {
    let seq = 0;
    const enqueue = vi.fn(async (text: string) => {
      seq += 1;
      return { id: `m${seq}`, text };
    });
    const evaluate = vi.fn(async (ids: string[]) => ({
      status: ids.length === 1 ? ("incomplete" as const) : ("complete" as const),
      pending_ids: ids,
      combined_text: ids.length === 1 ? "我" : "我喜欢你",
      wait_seconds: 60,
      judge: "rule" as const,
    }));
    const replyStream = vi.fn(async () => undefined);
    const onWaitingMoreChange = vi.fn();

    const ctrl = createChatBufferController({
      enqueue,
      evaluate,
      replyStream,
      onWaitingMoreChange,
      burstDebounceMs: 2200,
      incompleteWaitMs: 60_000,
    });

    await ctrl.send("我");
    await vi.advanceTimersByTimeAsync(2200);
    expect(onWaitingMoreChange).toHaveBeenLastCalledWith(true);

    await vi.advanceTimersByTimeAsync(10_000);
    await ctrl.send("喜欢你");
    expect(onWaitingMoreChange).toHaveBeenLastCalledWith(false);

    await vi.advanceTimersByTimeAsync(2200);
    expect(replyStream).toHaveBeenCalledTimes(1);
    expect(replyStream).toHaveBeenCalledWith(["m1", "m2"], "normal", expect.any(AbortSignal));

    await vi.advanceTimersByTimeAsync(60_000);
    expect(replyStream).toHaveBeenCalledTimes(1);
  });

  it("queues new bubbles sent during active reply streaming and runs next burst after stream ends", async () => {
    let seq = 0;
    let resolveFirstStream: (() => void) | null = null;
    const enqueue = vi.fn(async (text: string) => {
      seq += 1;
      return { id: `m${seq}`, text };
    });
    const evaluate = vi.fn(async (ids: string[]) => ({
      status: "complete" as const,
      pending_ids: ids,
      combined_text: "",
      wait_seconds: 60,
      judge: "rule" as const,
    }));
    const replyStream = vi.fn(async (ids: string[]) => {
      if (ids[0] === "m1") {
        await new Promise<void>((resolve) => {
          resolveFirstStream = resolve;
        });
      }
    });

    const ctrl = createChatBufferController({
      enqueue,
      evaluate,
      replyStream,
      burstDebounceMs: 2200,
      incompleteWaitMs: 60_000,
    });

    await ctrl.send("你好");
    await vi.advanceTimersByTimeAsync(2200);
    expect(replyStream).toHaveBeenCalledTimes(1);

    // User keeps typing while AI is replying
    await ctrl.send("补充一句");
    expect(enqueue).toHaveBeenCalledTimes(2);
    expect(replyStream).toHaveBeenCalledTimes(1);

    // First stream finishes -> queued bubble schedules next debounce
    (resolveFirstStream as (() => void) | null)?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(replyStream).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(2200);
    expect(replyStream).toHaveBeenCalledTimes(2);
    expect(replyStream).toHaveBeenLastCalledWith(["m2"], "normal", expect.any(AbortSignal));
  });

  it("dispose clears all timers so zero late requests fire", async () => {
    const enqueue = vi.fn(async (text: string) => ({ id: "m1", text }));
    const evaluate = vi.fn(async (ids: string[]) => ({
      status: "incomplete" as const,
      pending_ids: ids,
      combined_text: "我",
      wait_seconds: 60,
      judge: "rule" as const,
    }));
    const replyStream = vi.fn(async () => undefined);

    const ctrl = createChatBufferController({
      enqueue,
      evaluate,
      replyStream,
      burstDebounceMs: 2200,
      incompleteWaitMs: 60_000,
    });

    await ctrl.send("我");
    await vi.advanceTimersByTimeAsync(2200);
    ctrl.dispose();
    await vi.advanceTimersByTimeAsync(120_000);

    expect(replyStream).not.toHaveBeenCalled();
  });

  it("cancelPending invalidates an in-flight evaluate so it cannot start replyStream", async () => {
    let resolveEval: ((v: { status: "complete"; pending_ids: string[]; combined_text: string; wait_seconds: number; judge: "rule" }) => void) | null = null;
    const enqueue = vi.fn(async (text: string) => ({ id: "m1", text }));
    const evaluate = vi.fn(
      () =>
        new Promise<{ status: "complete"; pending_ids: string[]; combined_text: string; wait_seconds: number; judge: "rule" }>((resolve) => {
          resolveEval = resolve;
        }),
    );
    const replyStream = vi.fn(async () => undefined);

    const ctrl = createChatBufferController({
      enqueue,
      evaluate,
      replyStream,
      burstDebounceMs: 2200,
      incompleteWaitMs: 60_000,
    });

    await ctrl.send("你好");
    await vi.advanceTimersByTimeAsync(2200);
    ctrl.cancelPending();

    (resolveEval as ((v: { status: "complete"; pending_ids: string[]; combined_text: string; wait_seconds: number; judge: "rule" }) => void) | null)?.({
      status: "complete",
      pending_ids: ["m1"],
      combined_text: "你好",
      wait_seconds: 60,
      judge: "rule",
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(replyStream).not.toHaveBeenCalled();
  });

  it("resets phase back to idle when enqueue fails on an empty buffer", async () => {
    const enqueue = vi.fn(async () => {
      throw new Error("network down");
    });
    const evaluate = vi.fn(async (ids: string[]) => ({
      status: "complete" as const,
      pending_ids: ids,
      combined_text: "",
      wait_seconds: 60,
      judge: "rule" as const,
    }));
    const replyStream = vi.fn(async () => undefined);

    const ctrl = createChatBufferController({
      enqueue,
      evaluate,
      replyStream,
      burstDebounceMs: 2200,
      incompleteWaitMs: 60_000,
    });

    await expect(ctrl.send("嗨")).rejects.toThrow("network down");
    expect(ctrl.getPhase()).toBe("idle");
  });
});
