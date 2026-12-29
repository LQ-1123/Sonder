import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.stubGlobal("React", React);

vi.mock("./store", () => ({
  useApp: (selector?: (s: any) => any) => {
    const state = {
      reloadAll: vi.fn(async () => undefined),
      showToast: vi.fn(),
    };
    return selector ? selector(state) : state;
  },
}));

import { mapClientBootstrap, mapMessage } from "./api";
import {
  createEmptyPenpalDraft,
  PenpalCreator,
  toPenpalPayload,
  validatePenpalDraft,
} from "./v3/PenpalCreator";

describe("M2 PenpalCreator & single-penpal mapping", () => {
  it("validates required penpal fields, adult age, and required timezone fallback", () => {
    const empty = createEmptyPenpalDraft();
    const errs = validatePenpalDraft(empty);
    expect(errs).toContain("请填写笔友昵称");
    expect(errs).toContain("请填写笔友所在国家");
    expect(errs).toContain("请填写笔友所在城市");
    expect(errs).toContain("请填写或选择笔友性格");
    expect(errs).toContain("请填写或选择笔友职业");

    const underage = {
      ...empty,
      nickname: "Lukas",
      country: "Germany",
      city: "Berlin",
      language: "de",
      personality: "冷静直接",
      occupation: "建筑设计师",
      age: "16",
    };
    expect(validatePenpalDraft(underage)).toContain("笔友年龄需在 18 到 80 岁之间");

    const missingTz = { ...underage, age: "26", timezone: "" };
    expect(validatePenpalDraft(missingTz, { requireTimezone: true })).toContain(
      "未能自动识别该城市时区，请先选择当地时区",
    );

    const valid = { ...missingTz, timezone: "Europe/Berlin", interests: ["咖啡", "骑行"] };
    expect(validatePenpalDraft(valid, { requireTimezone: true })).toEqual([]);
    const payload = toPenpalPayload(valid, "req-1");
    expect(payload.nickname).toBe("Lukas");
    expect(payload.timezone).toBe("Europe/Berlin");
    expect(payload.age).toBe(26);
    expect(payload.request_id).toBe("req-1");
  });

  it("maps F5 system AI disclosure messages to from='system' and extracts penpal lock from bootstrap", () => {
    const sysMsg = mapMessage(
      {
        id: "m-sys-1",
        friend_id: "f-1",
        sender: "system",
        msg_type: "system",
        transcript: "你正在和亲手创建的 AI 外国笔友交流。",
        created_at: "2026-12-29T10:00:00Z",
        is_read: true,
      },
      "f-1",
    );
    expect(sysMsg?.from).toBe("system");
    expect(sysMsg?.kind).toBe("system");

    const snap = mapClientBootstrap({
      profile: {},
      friends: [],
      requests: [],
      conversations: [],
      expressions: [],
      capabilities: {},
      unread_events: 0,
      penpal: {
        single_penpal_mode: true,
        locked: true,
        friend_id: "f-locked-1",
        persona_id: "pp-1",
        locked_at: "2026-12-29T10:00:00Z",
      },
    });
    expect(snap.penpal).toEqual({
      singlePenpalMode: true,
      locked: true,
      friendId: "f-locked-1",
      personaId: "pp-1",
      lockedAt: "2026-12-29T10:00:00Z",
    });
  });

  it("renders PenpalCreator with once-only lock warning, AI badge, and zero self-profile questionnaire", () => {
    const html = renderToStaticMarkup(<PenpalCreator />);
    expect(html).toContain("亲手捏出你的唯一 AI 外国笔友");
    expect(html).toContain("你只有一次捏人机会");
    expect(html).toContain("AI 外国笔友");
    expect(html).toContain("下一步 · 预览笔友");
    // 旧三步自画像引导文案不再出现
    expect(html).not.toContain("Get to know you");
    expect(html).not.toContain("你的母语是");
  });
});
