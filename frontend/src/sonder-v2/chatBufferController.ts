import type { BufferEvalResponse, BufferedReplyMode } from "./types";

export const BURST_DEBOUNCE_MS = 2200;
export const INCOMPLETE_WAIT_MS = 60_000;

export type BufferPhase =
  | "idle"
  | "burst_debouncing"
  | "evaluating"
  | "waiting_more"
  | "replying";

export interface ChatBufferControllerDeps {
  enqueue: (text: string) => Promise<{ id: string }>;
  evaluate: (messageIds: string[]) => Promise<BufferEvalResponse>;
  replyStream: (
    messageIds: string[],
    mode: BufferedReplyMode,
    signal: AbortSignal,
  ) => Promise<void>;
  onPhaseChange?: (phase: BufferPhase) => void;
  onWaitingMoreChange?: (waiting: boolean) => void;
  burstDebounceMs?: number;
  incompleteWaitMs?: number;
}

export interface ChatBufferController {
  send: (text: string) => Promise<void>;
  cancelPending: () => void;
  dispose: () => void;
  getPhase: () => BufferPhase;
}

export function createChatBufferController(
  deps: ChatBufferControllerDeps,
): ChatBufferController {
  const debounceMs = deps.burstDebounceMs ?? BURST_DEBOUNCE_MS;
  const waitMs = deps.incompleteWaitMs ?? INCOMPLETE_WAIT_MS;

  let disposed = false;
  let phase: BufferPhase = "idle";
  let pendingIds: string[] = [];
  let queuedDuringReply: string[] = [];
  let evalGen = 0;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let waitTimer: ReturnType<typeof setTimeout> | null = null;
  let activeAbort: AbortController | null = null;

  const setPhase = (next: BufferPhase) => {
    if (phase === next) return;
    const prevWaiting = phase === "waiting_more";
    const nextWaiting = next === "waiting_more";
    phase = next;
    deps.onPhaseChange?.(next);
    if (prevWaiting !== nextWaiting) {
      deps.onWaitingMoreChange?.(nextWaiting);
    }
  };

  const clearTimers = () => {
    if (debounceTimer !== null) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    if (waitTimer !== null) {
      clearTimeout(waitTimer);
      waitTimer = null;
    }
  };

  const scheduleDebounce = () => {
    if (disposed) return;
    if (waitTimer !== null) {
      clearTimeout(waitTimer);
      waitTimer = null;
    }
    if (debounceTimer !== null) clearTimeout(debounceTimer);
    setPhase("burst_debouncing");
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      void runEvaluate();
    }, debounceMs);
  };

  const runReply = async (ids: string[], mode: BufferedReplyMode) => {
    if (disposed || ids.length === 0) {
      setPhase("idle");
      return;
    }
    clearTimers();
    const ac = new AbortController();
    activeAbort = ac;
    setPhase("replying");
    try {
      await deps.replyStream(ids, mode, ac.signal);
    } finally {
      if (activeAbort === ac) activeAbort = null;
      if (disposed) return;
      if (queuedDuringReply.length > 0) {
        pendingIds = queuedDuringReply;
        queuedDuringReply = [];
        scheduleDebounce();
      } else {
        setPhase("idle");
      }
    }
  };

  const runEvaluate = async () => {
    if (disposed || pendingIds.length === 0) {
      setPhase("idle");
      return;
    }
    const batch = [...pendingIds];
    const myGen = ++evalGen;
    setPhase("evaluating");
    let evalRes: BufferEvalResponse;
    try {
      evalRes = await deps.evaluate(batch);
    } catch {
      evalRes = {
        status: "complete",
        pending_ids: batch,
        combined_text: "",
        wait_seconds: Math.round(waitMs / 1000),
        judge: "fallback",
      };
    }
    if (disposed || myGen !== evalGen) return;

    // If user sent another bubble while evaluating, re-debounce instead of interrupting
    if (pendingIds.length > batch.length) {
      scheduleDebounce();
      return;
    }

    if (evalRes.status === "incomplete") {
      if (waitTimer !== null) {
        clearTimeout(waitTimer);
        waitTimer = null;
      }
      setPhase("waiting_more");
      waitTimer = setTimeout(() => {
        waitTimer = null;
        if (disposed || myGen !== evalGen) return;
        const timeoutBatch = [...pendingIds];
        pendingIds = [];
        void runReply(timeoutBatch, "incomplete_timeout");
      }, waitMs);
      return;
    }

    pendingIds = [];
    await runReply(batch, "normal");
  };

  const send = async (text: string) => {
    const clean = text.trim();
    if (!clean || disposed) return;

    // Invalidate any in-flight evaluation and cancel pending timers
    evalGen += 1;
    if (waitTimer !== null) {
      clearTimeout(waitTimer);
      waitTimer = null;
    }
    if (debounceTimer !== null) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }

    const prevPhase = phase;
    let saved: { id: string };
    try {
      saved = await deps.enqueue(clean);
    } catch (err) {
      if (!disposed && pendingIds.length > 0 && prevPhase !== "replying") {
        scheduleDebounce();
      } else if (!disposed && prevPhase !== "replying") {
        setPhase("idle");
      }
      throw err;
    }
    if (disposed) return;

    if (phase === "replying") {
      queuedDuringReply.push(saved.id);
      return;
    }

    pendingIds.push(saved.id);
    scheduleDebounce();
  };

  const cancelPending = () => {
    evalGen += 1;
    clearTimers();
    pendingIds = [];
    queuedDuringReply = [];
    if (phase !== "replying") {
      setPhase("idle");
    }
  };

  const dispose = () => {
    evalGen += 1;
    disposed = true;
    clearTimers();
    pendingIds = [];
    queuedDuringReply = [];
    activeAbort?.abort();
    activeAbort = null;
    if (phase === "waiting_more") {
      deps.onWaitingMoreChange?.(false);
    }
    phase = "idle";
  };

  return {
    send,
    cancelPending,
    dispose,
    getPhase: () => phase,
  };
}
