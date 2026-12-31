import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

import { CallOverlayV2 } from "./CallOverlayV2";
import { ChatWorkspace } from "./ChatWorkspace";
import { ExpressionsPanel } from "./ExpressionsPanel";
import { MemoryInspector } from "./MemoryInspector";
import { PanoramicHud } from "./PanoramicHud";
import { PenpalDossier } from "./PenpalDossier";
import { PenpalStudio } from "./PenpalStudio";
import { PhoneAppShell } from "./PhoneAppShell";
import { sendActivityPulse, speakMessageOnDemand, streamChatText, wakePenpal } from "./api";
import { callSession } from "../w4/v3/callSession";
import {
  computeScheduleRefreshDelayMs,
  defaultAppearanceForFriend,
  resolveDaylightPhase,
  VRM_PRESETS,
} from "./vrm/types";
import type {
  ChatMessage,
  ExpressionItem,
  PenpalFriend,
  PenpalLockState,
  PracticeSummary,
} from "./types";
import type { MemoryItem, PenpalOptionsResponse } from "../w4/v3/clientApi";
import type { PersonaProfile } from "../w4/v3/api";

vi.stubGlobal("React", React);

const SAMPLE_FRIEND: PenpalFriend = {
  id: "friend-tim",
  personaId: "persona-tim",
  name: "Tim",
  gender: "male",
  avatar: "data:image/svg+xml,<svg/>",
  city: "Lisbon",
  country: "Portugal",
  flag: "🇵🇹",
  language: "pt",
  languageLabel: "葡萄牙语",
  timezone: "Europe/Lisbon",
  localTime: "10:30",
  localPeriod: "上午",
  localActivity: "在咖啡馆看书",
  occupation: "建筑师",
  age: 27,
  bio: "喜欢老城步行和手冲咖啡",
  personality: "温和健谈",
  interests: ["摄影", "徒步"],
  quirks: [],
  turns: 5,
  online: true,
  voiceLabel: "默认",
};

const SAMPLE_LOCK: PenpalLockState = {
  singlePenpalMode: true,
  locked: true,
  friendId: "friend-tim",
  personaId: "persona-tim",
  lockedAt: "2026-12-29T10:00:00Z",
};

const SAMPLE_OPTIONS: PenpalOptionsResponse = {
  single_penpal_mode: true,
  languages: [
    { code: "en", label: "英语", native: "English", flag: "🇬🇧" },
    { code: "pt", label: "葡萄牙语", native: "Português", flag: "🇵🇹" },
  ],
  preset_locations: [
    {
      city: "Lisbon",
      country: "Portugal",
      label: "里斯本 · 葡萄牙",
      language: "pt",
      timezone: "Europe/Lisbon",
    },
  ],
  timezones: [{ value: "Europe/Lisbon", label: "Europe/Lisbon" }],
  preset_personalities: ["温和健谈", "幽默直接"],
  preset_occupations: ["建筑师", "书店店主"],
  preset_interests: ["咖啡", "电影"],
  voices: [{ voice_id: "default-pt", label: "葡萄牙语默认声线", language: "pt", gender: "male" }],
};

describe("Sonder v2 UI views", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("renders PenpalStudio as dual-hero 3D onboarding (桑妮薇娅 / 桑尼维亚) with zero legacy form fields", () => {
    const html = renderToStaticMarkup(
      <PenpalStudio
        theme="light"
        onToggleTheme={() => undefined}
        onCreated={() => undefined}
        initialOptions={SAMPLE_OPTIONS}
      />,
    );
    expect(html).toContain("桑妮薇娅");
    expect(html).toContain("桑尼维亚");
    expect(html).toContain("试听声音");
    expect(html).not.toContain("AI 外国笔友");
    expect(html).not.toContain("语言与所在地");
    expect(html).not.toContain("笔友昵称");
    expect(html).not.toContain("性格特点");
    expect(html).not.toContain("发现广场");
    expect(html).not.toContain("通讯录");
  });

  it("renders MemoryInspector with TA 眼里的你, category filters, source badges, edit/delete actions, and tombstone notice", () => {
    const items: MemoryItem[] = [
      {
        id: "mem-1",
        friend_id: "friend-tim",
        category: "profile",
        slot_key: "city",
        content: "住在上海",
        follow_up_after: "",
        loop_status: "",
        source: "auto",
        user_edited: false,
        created_at: "2026-12-29T09:00:00Z",
        updated_at: "2026-12-29T09:00:00Z",
      },
      {
        id: "mem-2",
        friend_id: "friend-tim",
        category: "interest",
        slot_key: "hobby",
        content: "喜欢周末骑行",
        follow_up_after: "",
        loop_status: "",
        source: "user",
        user_edited: true,
        created_at: "2026-12-29T09:10:00Z",
        updated_at: "2026-12-29T09:15:00Z",
      },
    ];
    const html = renderToStaticMarkup(
      <MemoryInspector
        friendId="friend-tim"
        friendName="Tim"
        refreshTick={0}
        initialItems={items}
        initialTombstoneCount={2}
      />,
    );
    expect(html).toContain("TA 眼里的你");
    expect(html).toContain("基本情况");
    expect(html).toContain("兴趣爱好");
    expect(html).toContain("住在上海");
    expect(html).toContain("自动记住");
    expect(html).toContain("喜欢周末骑行");
    expect(html).toContain("已修改");
    expect(html).toContain("编辑");
    expect(html).toContain("删除");
    expect(html).toContain("已屏蔽 2 条你删除的记忆");
  });

  it("renders PenpalDossier with AI badge, locked status, schedule, and NO delete-friend or discover UI", () => {
    const profile: PersonaProfile = {
      id: "persona-tim",
      nickname: "Tim",
      avatar: "data:image/svg+xml,<svg/>",
      bio: "喜欢老城步行",
      interests: ["摄影"],
      country: "Portugal",
      city: "Lisbon",
      occupation: "建筑师",
      age: 27,
      gender: "male",
      language: "pt",
      is_ai: true,
      ai_label: "AI",
      personality: "温和健谈",
      timezone: "Europe/Lisbon",
      post_count: 0,
      posts: { items: [], next_cursor: "" },
      friendship: null,
      schedule: {
        local_date: "2026-12-29",
        timezone: "Europe/Lisbon",
        current: {
          kind: "work",
          title: "整理设计图纸",
          start_at: "2026-12-29T09:00:00Z",
          end_at: "2026-12-29T12:00:00Z",
        },
        entries: [
          {
            kind: "work",
            title: "整理设计图纸",
            start_at: "2026-12-29T09:00:00Z",
            end_at: "2026-12-29T12:00:00Z",
            status: "current",
          },
        ],
      },
    };
    const html = renderToStaticMarkup(
      <PenpalDossier
        friend={SAMPLE_FRIEND}
        penpal={SAMPLE_LOCK}
        theme="light"
        onChangeTheme={() => undefined}
        initialProfile={profile}
      />,
    );
    expect(html).not.toContain("AI 外国笔友");
    expect(html).not.toContain("已锁定 · 不可更换");
    expect(html).not.toContain("交流语言");
    expect(html).toContain("名片");
    expect(html).toContain("北京时间");
    expect(html).not.toContain("TA 的今日日程");
    expect(html).not.toContain("删除好友");
    expect(html).not.toContain("发现");
    expect(html).not.toContain("重新捏人");
  });

  it("renders ChatWorkspace with AI badge, call CTA, prominent voice button, click-to-speak, sleep notice, and preserves text on TTS failure", () => {
    const messages: ChatMessage[] = [
      {
        id: "sys-1",
        friendId: "friend-tim",
        from: "system",
        kind: "system",
        text: "对方是由 AI 生成的外国笔友",
        time: "2026-12-29T10:00:00Z",
      },
      {
        id: "msg-1",
        friendId: "friend-tim",
        from: "friend",
        kind: "text",
        text: "Bom dia! Como estás hoje?",
        time: "2026-12-29T10:01:00Z",
        speakState: "error",
        speakError: "TTS 尚未配置，请稍后重试",
      },
    ];
    const html = renderToStaticMarkup(
      <ChatWorkspace
        friend={SAMPLE_FRIEND}
        onTurnComplete={() => undefined}
        onSaveExpression={async () => undefined}
        initialMessages={messages}
        initialSleepState={{ state: "waiting_sleep", next_wake_at: null, wake_until: null }}
      />,
    );
    expect(html).toContain("AI");
    expect(html).toContain("通话");
    expect(html).toContain("说语音");
    expect(html).toContain("Bom dia! Como estás hoje?");
    expect(html).toContain("朗读");
    expect(html).toContain("TTS 尚未配置，请稍后重试");
    expect(html).toContain("重试");
    expect(html).toContain("在左侧轻敲叫醒");
    expect(html).not.toContain("sv2-phone-statusbar");
    expect(html).not.toContain("sv2-phone-island");
    expect(html).not.toContain("切换浅色/深色外观");
    expect(html).not.toContain("打开笔记本抽屉");
  });

  it("renders ExpressionsPanel with saved items, weekly practice summary, and filter tabs", () => {
    const expressions: ExpressionItem[] = [
      {
        id: "exp-1",
        original: "I very like coffee",
        better: "I'm really into pour-over coffee",
        why: "更地道的口语表达",
        sourceFriendId: "friend-tim",
        createdAt: "2026-12-29T10:00:00Z",
        status: "learning",
        mastery: 1,
      },
    ];
    const practice: PracticeSummary = {
      windowDays: 7,
      textMessages: 8,
      voiceMessages: 3,
      voiceSeconds: 150,
      voiceMinutes: 2.5,
      practiceUnits: 10.5,
      expressionsTotal: 1,
      expressionsSaved7d: 1,
      expressionsMastered: 0,
    };
    const html = renderToStaticMarkup(
      <ExpressionsPanel
        expressions={expressions}
        onChange={() => undefined}
        practiceSummary={practice}
      />,
    );
    expect(html).toContain("表达本");
    expect(html).toContain("I&#x27;m really into pour-over coffee");
    expect(html).toContain("标记掌握");
    expect(html).toContain("近 7 天");
    expect(html).toContain("2.5");
    expect(html).toContain("10.5");
  });

  it("classifies penpal local daylight phases and deterministic VRM presets cleanly", () => {
    expect(resolveDaylightPhase("UTC", false, new Date("2026-12-29T06:30:00Z")).phase).toBe("dawn");
    expect(resolveDaylightPhase("UTC", false, new Date("2026-12-29T13:00:00Z")).phase).toBe("day");
    expect(resolveDaylightPhase("UTC", false, new Date("2026-12-29T18:30:00Z")).phase).toBe("dusk");
    expect(resolveDaylightPhase("UTC", false, new Date("2026-12-29T23:15:00Z")).phase).toBe("night");
    expect(resolveDaylightPhase("UTC", true, new Date("2026-12-29T13:00:00Z"))).toMatchObject({
      phase: "night",
      label: "深夜睡眠中",
    });

    const maleDef = defaultAppearanceForFriend({ id: "u-male-1", gender: "male" });
    const femaleDef = defaultAppearanceForFriend({ id: "u-female-1", gender: "female" });
    expect(["vita", "male_casual"]).toContain(maleDef.presetId);
    expect(["shino", "victoria"]).toContain(femaleDef.presetId);
    expect(VRM_PRESETS.every((p) => p.url.startsWith("/vrm/") && p.url.endsWith(".vrm"))).toBe(true);
  });

  it("renders PanoramicHud with AI status, wake CTA, 3D customizer, panorama toggle, and NO duplicate sleep label or phone tabs", () => {
    const html = renderToStaticMarkup(
      <PanoramicHud
        friend={SAMPLE_FRIEND}
        appearance={defaultAppearanceForFriend(SAMPLE_FRIEND)}
        onChangeAppearance={() => undefined}
        sleepState={{ state: "waiting_sleep", next_wake_at: null, wake_until: null }}
        personaProfile={null}
        chatHidden={false}
        onToggleChatHidden={() => undefined}
        customizerOpen={false}
        onToggleCustomizer={() => undefined}
        isOrbitOffCenter={false}
        onResetOrbit={() => undefined}
        onWake={() => undefined}
      />,
    );
    expect(html).toContain("Tim");
    expect(html).not.toContain("sv2-window-ai-pill");
    expect(html).toContain("换装");
    expect(html).toContain("看全景");
    expect(html).toContain("轻敲叫醒");
    expect(html.match(/深夜睡眠中/g)?.length).toBe(1);
    expect(html).not.toContain("TA 眼里的你");
    expect(html).not.toContain("表达本");
    expect(html).not.toContain("笔友档案");
    expect(html).not.toContain("2D 省电");

    const hiddenHtml = renderToStaticMarkup(
      <PanoramicHud
        friend={SAMPLE_FRIEND}
        appearance={defaultAppearanceForFriend(SAMPLE_FRIEND)}
        onChangeAppearance={() => undefined}
        sleepState={null}
        personaProfile={null}
        chatHidden={true}
        onToggleChatHidden={() => undefined}
        customizerOpen={false}
        onToggleCustomizer={() => undefined}
        isOrbitOffCenter={false}
        onResetOrbit={() => undefined}
      />,
    );
    expect(hiddenHtml).toContain("打开手机");
  });

  it("renders PanoramicHud with live schedule_activity, appended micro_action label, next slot, and prototype quick-trigger buttons with active state", () => {
    const html = renderToStaticMarkup(
      <PanoramicHud
        friend={SAMPLE_FRIEND}
        appearance={defaultAppearanceForFriend(SAMPLE_FRIEND)}
        onChangeAppearance={() => undefined}
        sleepState={{
          state: "awake",
          next_wake_at: null,
          wake_until: null,
          schedule_activity: {
            id: "se-1",
            kind: "leisure",
            activity: "drawing",
            title: "在素描本上画窗外光影",
            start_at: "2026-12-31T06:00:00+00:00",
            end_at: "2026-12-31T08:00:00+00:00",
          },
          next_schedule_activity: {
            kind: "leisure",
            activity: "gaming",
            title: "玩一会儿掌机解谜关",
            start_at: "2026-12-31T08:00:00+00:00",
            end_at: "2026-12-31T09:30:00+00:00",
          },
          micro_action: {
            kind: "tea",
            label: "刚端起热茶抿了一口",
            active: true,
          },
        }}
        personaProfile={null}
        chatHidden={false}
        onToggleChatHidden={() => undefined}
        customizerOpen={false}
        onToggleCustomizer={() => undefined}
        isOrbitOffCenter={false}
        onResetOrbit={() => undefined}
      />,
    );
    expect(html).toContain("在素描本上画窗外光影 · 刚端起热茶抿了一口");
    expect(html).toContain("稍后：玩一会儿掌机解谜关");
    for (const label of ["自动", "电脑", "画画", "游戏", "看书", "喝茶", "放空", "小憩"]) {
      expect(html).toContain(`<span>${label}</span>`);
    }
    expect(html).toMatch(/class="[^"]*is-active[^"]*"[^>]*aria-pressed="true"[^>]*><span>喝茶<\/span>/);
    expect(html).not.toMatch(/class="[^"]*is-active[^"]*"[^>]*aria-pressed="true"[^>]*><span>自动<\/span>/);

    // Override activity highlights the selected main activity button
    const overrideHtml = renderToStaticMarkup(
      <PanoramicHud
        friend={SAMPLE_FRIEND}
        appearance={defaultAppearanceForFriend(SAMPLE_FRIEND)}
        onChangeAppearance={() => undefined}
        sleepState={{
          state: "awake",
          next_wake_at: null,
          wake_until: null,
          schedule_activity: {
            kind: "leisure",
            activity: "drawing",
            title: "在素描本上画窗外光影",
            start_at: "2026-12-31T06:00:00+00:00",
            end_at: "2026-12-31T08:00:00+00:00",
          },
        }}
        overrideActivity="laptop"
        activeMicroAction="none"
        personaProfile={null}
        chatHidden={false}
        onToggleChatHidden={() => undefined}
        customizerOpen={false}
        onToggleCustomizer={() => undefined}
        isOrbitOffCenter={false}
        onResetOrbit={() => undefined}
      />,
    );
    expect(overrideHtml).toMatch(/class="[^"]*is-active[^"]*"[^>]*aria-pressed="true"[^>]*><span>电脑<\/span>/);
    expect(overrideHtml).not.toMatch(/class="[^"]*is-active[^"]*"[^>]*aria-pressed="true"[^>]*><span>自动<\/span>/);

    // When no override and no micro-action are active, 自动 is highlighted
    const autoHtml = renderToStaticMarkup(
      <PanoramicHud
        friend={SAMPLE_FRIEND}
        appearance={defaultAppearanceForFriend(SAMPLE_FRIEND)}
        onChangeAppearance={() => undefined}
        sleepState={{ state: "awake", next_wake_at: null, wake_until: null }}
        personaProfile={null}
        chatHidden={false}
        onToggleChatHidden={() => undefined}
        customizerOpen={false}
        onToggleCustomizer={() => undefined}
        isOrbitOffCenter={false}
        onResetOrbit={() => undefined}
        pokeCaption="刚被吵醒，正伸着懒腰…"
      />,
    );
    expect(autoHtml).toMatch(/class="[^"]*is-active[^"]*"[^>]*aria-pressed="true"[^>]*><span>自动<\/span>/);
    expect(autoHtml).toContain("刚被吵醒，正伸着懒腰…");
  });

  it("renders PhoneAppShell with status bar, dynamic island, 2-tab bar (对话/名片), and keeps chatSlot mounted across tabs", () => {
    const sleepingHtml = renderToStaticMarkup(
      <PhoneAppShell
        activeTab="chat"
        onSelectTab={() => undefined}
        isTextingActive={false}
        isSpeaking={false}
        isSleeping={true}
        memoryCount={4}
        hasNewMemory={true}
        expressionCount={2}
        chatSlot={<div>CHAT_CONTENT</div>}
        memoriesSlot={<div>MEMORIES_CONTENT</div>}
        expressionsSlot={<div>EXPRESSIONS_CONTENT</div>}
        dossierSlot={<div>DOSSIER_CONTENT</div>}
      />,
    );
    expect(sleepingHtml).toContain("sv2-phone-statusbar");
    expect(sleepingHtml).toContain("sv2-phone-island");
    expect(sleepingHtml).toContain("睡眠中");
    expect(sleepingHtml).toContain("sv2-phone-tabbar");
    expect(sleepingHtml).toContain("对话");
    expect(sleepingHtml).toContain("名片");
    expect(sleepingHtml).not.toContain("印象");
    expect(sleepingHtml).not.toContain("表达本");
    expect(sleepingHtml).toContain("sv2-phone-homebar");
    expect(sleepingHtml).toContain("CHAT_CONTENT");
    expect(sleepingHtml).not.toContain("MEMORIES_CONTENT");

    const dossierHtml = renderToStaticMarkup(
      <PhoneAppShell
        activeTab="dossier"
        onSelectTab={() => undefined}
        isTextingActive={true}
        isSpeaking={false}
        isSleeping={false}
        memoryCount={4}
        hasNewMemory={false}
        expressionCount={2}
        chatSlot={<div>CHAT_CONTENT</div>}
        memoriesSlot={<div>MEMORIES_CONTENT</div>}
        expressionsSlot={<div>EXPRESSIONS_CONTENT</div>}
        dossierSlot={<div>DOSSIER_CONTENT</div>}
      />,
    );
    expect(dossierHtml).toContain("正在回复…");
    expect(dossierHtml).toContain("DOSSIER_CONTENT");
    expect(dossierHtml).toContain("CHAT_CONTENT");
    expect(dossierHtml).toContain("sv2-phone-pane-chat is-hidden");
  });

  it("renders CallOverlayV2 cleanly in active preview mode without 2D fallback toggle", async () => {
    vi.stubGlobal("window", globalThis);
    callSession.startPreview({ id: "friend-tim", name: "Tim" }, "speaking");
    const html = renderToStaticMarkup(<CallOverlayV2 friend={SAMPLE_FRIEND} />);
    expect(html).toContain("Tim");
    expect(html).toContain("AI");
    expect(html).toContain("挂断");
    expect(html).toContain("试口型");
    expect(html).not.toContain("2D");
    await callSession.end();
  });
});

describe("Sonder v2 API streaming and on-demand TTS contracts", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("calls POST /api/v2/messages/{id}/speak on demand and reports tts_click latency without prefetch", async () => {
    const calls: Array<{ url: string; method?: string; body?: string }> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      calls.push({ url, method: init?.method, body: typeof init?.body === "string" ? init.body : undefined });
      if (url.includes("/api/v2/messages/msg-42/speak")) {
        return new Response(
          JSON.stringify({
            audio_url: "/api/v2/audio/msg-42.mp3",
            cache_hit: false,
            tts_ms: 120,
            message: {
              id: "msg-42",
              friend_id: "friend-tim",
              sender: "friend",
              msg_type: "text",
              transcript: "Olá!",
              audio_url: "/api/v2/audio/msg-42.mp3",
              created_at: "2026-12-29T10:00:00Z",
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/api/v3/client/latency")) {
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("{}", { status: 404 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const result = await speakMessageOnDemand("msg-42", "friend-tim");
    expect(result.audioUrl).toBe("/api/v2/audio/msg-42.mp3");
    expect(calls.some((c) => c.url.includes("/api/v2/messages/msg-42/speak") && c.method === "POST")).toBe(
      true,
    );
    const latencyCall = calls.find((c) => c.url.includes("/api/v3/client/latency"));
    expect(latencyCall).toBeTruthy();
    expect(JSON.parse(latencyCall!.body!)).toMatchObject({
      turn_ref: "msg-42",
      channel: "tts_click",
    });
  });

  it("streams NDJSON deltas from /api/v2/chat/{id}/text/stream and reports chat_text TTFT/total latency", async () => {
    const encoder = new TextEncoder();
    const ndjsonLines = [
      JSON.stringify({
        type: "user_message",
        user_message: {
          id: "u-1",
          client_message_id: "cid-1",
          friend_id: "friend-tim",
          sender: "user",
          msg_type: "text",
          transcript: "Olá Tim!",
          created_at: "2026-12-29T10:00:00Z",
        },
      }),
      JSON.stringify({ type: "delta", text: "Olá! " }),
      JSON.stringify({ type: "delta", text: "Tudo bem?" }),
      JSON.stringify({
        type: "done",
        user_message: {
          id: "u-1",
          client_message_id: "cid-1",
          friend_id: "friend-tim",
          sender: "user",
          msg_type: "text",
          transcript: "Olá Tim!",
          created_at: "2026-12-29T10:00:00Z",
        },
        friend_messages: [
          {
            id: "f-1",
            friend_id: "friend-tim",
            sender: "friend",
            msg_type: "text",
            transcript: "Olá! Tudo bem?",
            created_at: "2026-12-29T10:00:01Z",
          },
        ],
      }),
    ].join("\n") + "\n";

    let latencyPayload: Record<string, unknown> | null = null;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/api/v2/chat/friend-tim/text/stream")) {
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue(encoder.encode(ndjsonLines));
            controller.close();
          },
        });
        return new Response(stream, { status: 200 });
      }
      if (url.includes("/api/v3/client/latency")) {
        latencyPayload = JSON.parse(String(init?.body || "{}"));
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      return new Response("{}", { status: 404 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const deltas: string[] = [];
    const userMsgs: ChatMessage[] = [];
    const res = await streamChatText("friend-tim", "Olá Tim!", "cid-1", {
      onUserMessage: (m) => userMsgs.push(m),
      onDelta: (d) => deltas.push(d),
    });

    expect(deltas.join("")).toBe("Olá! Tudo bem?");
    expect(userMsgs).toHaveLength(1);
    expect(res.messages).toHaveLength(2);
    expect(res.ttftMs).toBeGreaterThanOrEqual(1);
    expect(res.totalMs).toBeGreaterThanOrEqual(res.ttftMs);
    expect(latencyPayload).toMatchObject({
      turn_ref: "cid-1",
      channel: "chat_text",
    });
  });

  it("sends request_id / retry_event_id to POST /api/v2/friends/{id}/wake and maps grumpy reply", async () => {
    let sentBody: Record<string, unknown> | null = null;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/api/v2/friends/friend-tim/wake")) {
        sentBody = JSON.parse(String(init?.body || "{}"));
        return new Response(
          JSON.stringify({
            state: "awake",
            next_wake_at: "2026-12-30T07:00:00Z",
            wake_until: "2026-12-30T03:30:00Z",
            woken: true,
            reply_failed: false,
            retry_event_id: "",
            friend_messages: [
              {
                id: "wake-m-1",
                friend_id: "friend-tim",
                sender: "friend",
                msg_type: "text",
                transcript: "Mmm... it's 2am here, what's up?",
                created_at: "2026-12-30T02:00:00Z",
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("{}", { status: 404 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const res = await wakePenpal("friend-tim", { requestId: "wake-req-42" });
    expect(sentBody).toEqual({ request_id: "wake-req-42" });
    expect(res.woken).toBe(true);
    expect(res.replyFailed).toBe(false);
    expect(res.friendMessages).toHaveLength(1);
    expect(res.friendMessages[0].text).toContain("2am");
  });

  it("preserves extended wake_phase / wake_count / low_willingness / wake_turns fields in wakePenpal", async () => {
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({
          state: "awake",
          next_wake_at: "2026-12-30T07:00:00Z",
          wake_until: "2026-12-30T02:01:00Z",
          wake_phase: "fatigued",
          wake_count: 3,
          low_willingness: true,
          wake_turns: 2,
          insomnia_turns_target: 5,
          wake_started_at: "2026-12-30T02:00:00Z",
          insomnia_recorded: false,
          woken: true,
          reply_failed: false,
          retry_event_id: "",
          friend_messages: [],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    const res = await wakePenpal("friend-tim", { requestId: "wake-ext-1" });
    expect(res.sleepState).toMatchObject({
      state: "awake",
      wake_phase: "fatigued",
      wake_count: 3,
      low_willingness: true,
      wake_turns: 2,
      insomnia_turns_target: 5,
      wake_started_at: "2026-12-30T02:00:00Z",
      insomnia_recorded: false,
    });
  });

  it("resolves vrmMood priority accurately across woken, fatigued, low_willingness, and insomnia", async () => {
    const vrmTypes = await import("./vrm/types");
    const resolveVrmMood = (vrmTypes as Record<string, unknown>).resolveVrmMood as (
      input: Record<string, unknown>,
    ) => string;

    const base = {
      speaking: false,
      callSpeaking: false,
      isWoken: false,
      texting: false,
      previewTexting: false,
      callThinking: false,
      isSleeping: false,
      isCallFullScreen: false,
      isPoked: false,
      isGlanceSmile: false,
      thinking: false,
      wakePhase: "none",
      lowWillingness: false,
    };

    expect(resolveVrmMood({ ...base, speaking: true, isWoken: true })).toBe("speaking");
    expect(resolveVrmMood({ ...base, isWoken: true, texting: true })).toBe("woken");
    expect(resolveVrmMood({ ...base, texting: true, isSleeping: true })).toBe("texting");
    expect(resolveVrmMood({ ...base, isSleeping: true, isPoked: true })).toBe("poked");
    expect(resolveVrmMood({ ...base, isSleeping: true })).toBe("sleeping");
    expect(resolveVrmMood({ ...base, isPoked: true, wakePhase: "fatigued" })).toBe("poked");
    expect(resolveVrmMood({ ...base, wakePhase: "fatigued" })).toBe("drowsy");
    // Insomnia returns to normal idle/thinking EVEN WHEN low_willingness is true!
    expect(resolveVrmMood({ ...base, wakePhase: "insomnia", lowWillingness: true })).toBe("idle");
    expect(resolveVrmMood({ ...base, wakePhase: "insomnia", lowWillingness: true, thinking: true })).toBe("thinking");
    expect(resolveVrmMood({ ...base, wakePhase: "none", lowWillingness: true })).toBe("drowsy");
    expect(resolveVrmMood({ ...base, isGlanceSmile: true })).toBe("poked");
    expect(resolveVrmMood({ ...base, thinking: true })).toBe("thinking");
    expect(resolveVrmMood(base)).toBe("idle");
  });

  it("schedules and replaces wake_until expiry refresh timer cleanly when wake_until changes", async () => {
    const vrmTypes = await import("./vrm/types");
    const computeWakeExpiryDelayMs = (vrmTypes as Record<string, unknown>).computeWakeExpiryDelayMs as (
      state: { state: string; wake_until: string | null } | null,
      nowMs: number,
    ) => number | null;

    const nowMs = Date.parse("2026-12-30T02:00:00.000Z");
    expect(computeWakeExpiryDelayMs(null, nowMs)).toBeNull();
    expect(computeWakeExpiryDelayMs({ state: "waiting_sleep", wake_until: "2026-12-30T02:00:10.000Z" }, nowMs)).toBeNull();
    expect(computeWakeExpiryDelayMs({ state: "awake", wake_until: "2026-12-30T02:00:10.000Z" }, nowMs)).toBe(10_350);
    expect(computeWakeExpiryDelayMs({ state: "awake", wake_until: "2026-12-30T02:01:00.000Z" }, nowMs)).toBe(60_350);
    expect(computeWakeExpiryDelayMs({ state: "awake", wake_until: "2026-12-30T01:59:50.000Z" }, nowMs)).toBe(50);
  });

  it("posts JSON to /api/v2/friends/{id}/activity-pulse in sendActivityPulse and swallows transient failures", async () => {
    const calls: Array<{ url: string; method?: string; body?: Record<string, unknown> }> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      calls.push({
        url,
        method: init?.method,
        body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
      });
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    await sendActivityPulse("friend-tim", {
      micro_action: "tea",
      label: "刚端起热茶抿了一口",
    });
    await sendActivityPulse("friend-tim", {
      override_activity: null,
      micro_action: null,
    });

    expect(calls).toHaveLength(2);
    expect(calls[0].url).toContain("/api/v2/friends/friend-tim/activity-pulse");
    expect(calls[0].method).toBe("POST");
    expect(calls[0].body).toEqual({
      micro_action: "tea",
      label: "刚端起热茶抿了一口",
    });
    expect(calls[1].body).toEqual({
      override_activity: null,
      micro_action: null,
    });

    // Transient network error must be silently caught
    vi.stubGlobal("fetch", vi.fn(async () => {
      throw new Error("network down");
    }));
    await expect(
      sendActivityPulse("friend-tim", { override_activity: "laptop", override_label: "在用电脑处理东西" }),
    ).resolves.toBeUndefined();
  });

  it("computes schedule boundary refresh delay at end_at + 500ms", () => {
    const nowMs = Date.parse("2026-12-31T07:59:50.000Z");
    expect(computeScheduleRefreshDelayMs(null, nowMs)).toBeNull();
    expect(computeScheduleRefreshDelayMs(undefined, nowMs)).toBeNull();
    expect(computeScheduleRefreshDelayMs("not-a-date", nowMs)).toBeNull();
    expect(computeScheduleRefreshDelayMs("2026-12-31T08:00:00.000Z", nowMs)).toBe(10_500);
    expect(computeScheduleRefreshDelayMs("2026-12-31T07:59:40.000Z", nowMs)).toBe(50);
  });
});
