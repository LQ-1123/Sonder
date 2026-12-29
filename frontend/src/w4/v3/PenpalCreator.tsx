"use client";

import { useEffect, useMemo, useState } from "react";
import { ArrowLeft, ArrowRight, Check, Clock, Globe2, Loader2, Lock, Sparkles } from "lucide-react";

import { resolveAvatar } from "../avatar";
import { createClientId } from "../messageCache";
import { navigateTo } from "../navigationStore";
import { useApp } from "../store";
import { Confirm } from "../ui";
import {
  clientApi,
  type PenpalApiError,
  type PenpalDraftPayload,
  type PenpalOptionsResponse,
  type PenpalPreviewResponse,
} from "./clientApi";
import "../styles/penpal.css";

/* -------------------------------------------------------------------------- */
/* 预设兜底（离线或 /options 加载前也能立即交互）                               */
/* -------------------------------------------------------------------------- */

const FALLBACK_LANGUAGES = [
  { code: "en", label: "英语", native: "English", flag: "🇬🇧" },
  { code: "ja", label: "日语", native: "日本語", flag: "🇯🇵" },
  { code: "ko", label: "韩语", native: "한국어", flag: "🇰🇷" },
  { code: "fr", label: "法语", native: "Français", flag: "🇫🇷" },
  { code: "de", label: "德语", native: "Deutsch", flag: "🇩🇪" },
  { code: "es", label: "西班牙语", native: "Español", flag: "🇪🇸" },
  { code: "it", label: "意大利语", native: "Italiano", flag: "🇮🇹" },
  { code: "pt", label: "葡萄牙语", native: "Português", flag: "🇵🇹" },
];

const FALLBACK_LOCATIONS = [
  { city: "London", country: "United Kingdom", label: "伦敦 · 英国", language: "en", timezone: "Europe/London" },
  { city: "New York", country: "United States", label: "纽约 · 美国", language: "en", timezone: "America/New_York" },
  { city: "Melbourne", country: "Australia", label: "墨尔本 · 澳大利亚", language: "en", timezone: "Australia/Melbourne" },
  { city: "Tokyo", country: "Japan", label: "东京 · 日本", language: "ja", timezone: "Asia/Tokyo" },
  { city: "Seoul", country: "South Korea", label: "首尔 · 韩国", language: "ko", timezone: "Asia/Seoul" },
  { city: "Berlin", country: "Germany", label: "柏林 · 德国", language: "de", timezone: "Europe/Berlin" },
  { city: "Paris", country: "France", label: "巴黎 · 法国", language: "fr", timezone: "Europe/Paris" },
  { city: "Barcelona", country: "Spain", label: "巴塞罗那 · 西班牙", language: "es", timezone: "Europe/Madrid" },
  { city: "Rome", country: "Italy", label: "罗马 · 意大利", language: "it", timezone: "Europe/Rome" },
  { city: "Lisbon", country: "Portugal", label: "里斯本 · 葡萄牙", language: "pt", timezone: "Europe/Lisbon" },
];

const FALLBACK_TIMEZONES = [
  { value: "Europe/London", label: "伦敦 (Europe/London)" },
  { value: "Europe/Berlin", label: "柏林 / 法兰克福 (Europe/Berlin)" },
  { value: "Europe/Paris", label: "巴黎 (Europe/Paris)" },
  { value: "Europe/Madrid", label: "马德里 / 巴塞罗那 (Europe/Madrid)" },
  { value: "Europe/Rome", label: "罗马 / 米兰 (Europe/Rome)" },
  { value: "Europe/Lisbon", label: "里斯本 (Europe/Lisbon)" },
  { value: "America/New_York", label: "纽约 / 多伦多 (America/New_York)" },
  { value: "America/Chicago", label: "芝加哥 (America/Chicago)" },
  { value: "America/Los_Angeles", label: "洛杉矶 / 旧金山 (America/Los_Angeles)" },
  { value: "Asia/Tokyo", label: "东京 / 大阪 (Asia/Tokyo)" },
  { value: "Asia/Seoul", label: "首尔 (Asia/Seoul)" },
  { value: "Australia/Melbourne", label: "墨尔本 (Australia/Melbourne)" },
  { value: "Australia/Sydney", label: "悉尼 (Australia/Sydney)" },
];

const FALLBACK_PERSONALITIES = [
  "幽默健谈、好奇心强",
  "温和细致、耐心倾听",
  "冷静直接、带点冷幽默",
  "随性松弛、喜欢分享日常细节",
  "爱较真但友善的观察者",
];

const FALLBACK_OCCUPATIONS = [
  "独立咖啡馆咖啡师",
  "建筑设计师",
  "软件工程师",
  "在读研究生",
  "独立书店店员",
  "插画师",
];

const FALLBACK_INTERESTS = [
  "咖啡", "街头摄影", "独立电影", "烹饪", "骑行", "黑胶唱片",
  "徒步", "逛跳蚤市场", "阅读", "设计", "足球", "旅行",
];

/* -------------------------------------------------------------------------- */
/* 纯校验函数（单测直接调用）                                                  */
/* -------------------------------------------------------------------------- */

export interface PenpalDraft {
  nickname: string;
  country: string;
  city: string;
  timezone: string;
  language: string;
  personality: string;
  occupation: string;
  age: string;
  gender: "" | "female" | "male" | "non_binary";
  interests: string[];
  bio: string;
  voice_preference: string;
}

export function createEmptyPenpalDraft(): PenpalDraft {
  return {
    nickname: "",
    country: "",
    city: "",
    timezone: "",
    language: "en",
    personality: "",
    occupation: "",
    age: "24",
    gender: "",
    interests: [],
    bio: "",
    voice_preference: "",
  };
}

const VALID_LANGS = new Set(FALLBACK_LANGUAGES.map((item) => item.code));

export function validatePenpalDraft(
  draft: PenpalDraft,
  opts?: { requireTimezone?: boolean },
): string[] {
  const errors: string[] = [];
  if (!draft.nickname.trim()) errors.push("请填写笔友昵称");
  else if (draft.nickname.trim().length > 30) errors.push("笔友昵称最多 30 个字符");
  if (!draft.country.trim()) errors.push("请填写笔友所在国家");
  if (!draft.city.trim()) errors.push("请填写笔友所在城市");
  if (!VALID_LANGS.has(draft.language)) errors.push("请选择系统支持的外语");
  if (!draft.personality.trim()) errors.push("请填写或选择笔友性格");
  if (!draft.occupation.trim()) errors.push("请填写或选择笔友职业");
  if (opts?.requireTimezone && !draft.timezone.trim()) {
    errors.push("未能自动识别该城市时区，请先选择当地时区");
  }
  if (draft.age.trim()) {
    const n = Number(draft.age);
    if (!Number.isInteger(n) || n < 18 || n > 80) {
      errors.push("笔友年龄需在 18 到 80 岁之间");
    }
  }
  return errors;
}

export function toPenpalPayload(draft: PenpalDraft, requestId?: string): PenpalDraftPayload {
  return {
    nickname: draft.nickname.trim(),
    country: draft.country.trim(),
    city: draft.city.trim(),
    timezone: draft.timezone.trim() || undefined,
    language: draft.language,
    personality: draft.personality.trim(),
    occupation: draft.occupation.trim(),
    age: draft.age.trim() ? Number(draft.age) : 24,
    gender: draft.gender,
    interests: draft.interests.slice(0, 8),
    bio: draft.bio.trim(),
    voice_preference: draft.voice_preference.trim(),
    request_id: requestId,
  };
}

/* -------------------------------------------------------------------------- */
/* 组件                                                                        */
/* -------------------------------------------------------------------------- */

export function PenpalCreator() {
  const reloadAll = useApp((state) => state.reloadAll);
  const showToast = useApp((state) => state.showToast);

  const [options, setOptions] = useState<PenpalOptionsResponse | null>(null);
  const [draft, setDraft] = useState<PenpalDraft>(() => createEmptyPenpalDraft());
  const [step, setStep] = useState<"edit" | "preview">("edit");
  const [needTimezone, setNeedTimezone] = useState(false);
  const [previewData, setPreviewData] = useState<PenpalPreviewResponse["preview"] | null>(null);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [busy, setBusy] = useState<"" | "preview" | "create">("");
  const [error, setError] = useState("");
  const [requestId] = useState(() => createClientId());

  useEffect(() => {
    let alive = true;
    void clientApi
      .penpalOptions?.()
      .then((res) => {
        if (alive && res) setOptions(res);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, []);

  const languages = options?.languages?.length ? options.languages : FALLBACK_LANGUAGES;
  const presetLocations = options?.preset_locations?.length ? options.preset_locations : FALLBACK_LOCATIONS;
  const timezones = options?.timezones?.length ? options.timezones : FALLBACK_TIMEZONES;
  const personalities = options?.preset_personalities?.length ? options.preset_personalities : FALLBACK_PERSONALITIES;
  const occupations = options?.preset_occupations?.length ? options.preset_occupations : FALLBACK_OCCUPATIONS;
  const interestsList = options?.preset_interests?.length ? options.preset_interests : FALLBACK_INTERESTS;
  const voices = options?.voices ?? [];

  const langInfo = useMemo(
    () => languages.find((item) => item.code === draft.language) ?? languages[0],
    [languages, draft.language],
  );

  const liveAvatar = useMemo(
    () =>
      resolveAvatar({
        id: "preview",
        name: draft.nickname.trim() || "Penpal",
        gender: draft.gender,
        country: draft.country,
        avatar_seed: previewData?.avatar_seed || `${draft.nickname}-${draft.city}-${draft.language}`,
        avatar_style: "avataaars",
      }),
    [draft.nickname, draft.gender, draft.country, draft.city, draft.language, previewData?.avatar_seed],
  );

  const update = <K extends keyof PenpalDraft>(key: K, value: PenpalDraft[K]) => {
    setDraft((prev) => ({ ...prev, [key]: value }));
    setError("");
  };

  const applyLocationPreset = (loc: (typeof FALLBACK_LOCATIONS)[number]) => {
    setDraft((prev) => ({
      ...prev,
      city: loc.city,
      country: loc.country,
      timezone: loc.timezone,
      language: loc.language,
    }));
    setNeedTimezone(false);
    setError("");
  };

  const toggleInterest = (tag: string) => {
    setDraft((prev) => {
      if (prev.interests.includes(tag)) {
        return { ...prev, interests: prev.interests.filter((item) => item !== tag) };
      }
      if (prev.interests.length >= 8) return prev;
      return { ...prev, interests: [...prev.interests, tag] };
    });
  };

  const handlePreview = async (e: React.FormEvent) => {
    e.preventDefault();
    const issues = validatePenpalDraft(draft, { requireTimezone: needTimezone });
    if (issues.length > 0) {
      setError(issues[0]);
      return;
    }
    setBusy("preview");
    setError("");
    try {
      const res = await clientApi.previewPenpal(toPenpalPayload(draft));
      setPreviewData(res.preview);
      setNeedTimezone(false);
      if (res.preview.timezone) {
        setDraft((prev) => ({ ...prev, timezone: res.preview.timezone }));
      }
      setStep("preview");
    } catch (cause) {
      const err = cause as PenpalApiError;
      if (err.code === "timezone_required" || err.field === "timezone") {
        setNeedTimezone(true);
      }
      setError(err.message || "无法预览，请检查填写内容");
    } finally {
      setBusy("");
    }
  };

  const handleConfirmCreate = async () => {
    setBusy("create");
    setError("");
    try {
      const res = await clientApi.createPenpal(toPenpalPayload(draft, requestId));
      setConfirmOpen(false);
      await reloadAll();
      const fid = res?.penpal?.friend_id;
      if (fid) {
        navigateTo({ name: "chat", friendId: fid });
      }
      showToast("你的专属 AI 笔友已创建并锁定", "success");
    } catch (cause) {
      const err = cause as PenpalApiError;
      setConfirmOpen(false);
      if (err.code === "timezone_required" || err.field === "timezone") {
        setNeedTimezone(true);
        setStep("edit");
      }
      setError(err.message || "创建失败，请重试（未消耗机会）");
    } finally {
      setBusy("");
    }
  };

  return (
    <div className="se-pp-screen" data-penpal-creator="1">
      <header className="se-pp-topbar">
        <div className="se-pp-brand">
          <Sparkles size={18} strokeWidth={1.9} />
          <span className="se-pp-wordmark">SONDER</span>
          <span className="w4-ai-badge">AI 外国笔友</span>
        </div>
        <span className="se-pp-step-pill">
          {step === "edit" ? "步骤 1 / 2 · 设定笔友" : "步骤 2 / 2 · 确认前预览"}
        </span>
      </header>

      <div className="se-pp-scroll">
        <div className="se-pp-container">
          {step === "edit" ? (
            <>
              <div className="se-pp-intro">
                <h1 className="se-pp-title">亲手捏出你的唯一 AI 外国笔友</h1>
                <p className="se-pp-lead">
                  决定 TA 住在世界哪座城市、做什么工作、用什么语言与性格和你通信。
                  无需填写你的个人资料表，从创造这位笔友开始。
                </p>
                <div className="se-pp-once-banner" role="note">
                  <strong>你只有一次捏人机会。</strong>
                  预览阶段可以随时返回修改；点击确认创建后，这位 AI 笔友将被锁定，无法更换或重新捏人。
                </div>
              </div>

              <div className="se-pp-grid">
                <form className="se-pp-form" onSubmit={(e) => void handlePreview(e)} noValidate>
                  <section className="se-pp-section">
                    <h2 className="se-pp-section-title">TA 住在哪里、讲什么语言</h2>
                    <div className="se-pp-chips" aria-label="快捷城市推荐">
                      {presetLocations.map((loc) => {
                        const active = draft.city === loc.city && draft.country === loc.country;
                        return (
                          <button
                            key={`${loc.country}-${loc.city}`}
                            type="button"
                            className={`se-pp-chip ${active ? "is-on" : ""}`}
                            onClick={() => applyLocationPreset(loc)}
                          >
                            {loc.label}
                          </button>
                        );
                      })}
                    </div>

                    <div className="se-pp-row-2">
                      <label className="se-pp-field">
                        <span className="se-pp-label">
                          所在国家<span className="se-pp-req">*</span>
                        </span>
                        <input
                          className="se-pp-input"
                          value={draft.country}
                          placeholder="例如 Germany / Japan / United Kingdom"
                          onChange={(e) => {
                            update("country", e.target.value);
                            setDraft((prev) => ({ ...prev, timezone: "" }));
                          }}
                        />
                      </label>
                      <label className="se-pp-field">
                        <span className="se-pp-label">
                          所在城市<span className="se-pp-req">*</span>
                        </span>
                        <input
                          className="se-pp-input"
                          value={draft.city}
                          placeholder="例如 Berlin / Tokyo / London"
                          onChange={(e) => {
                            update("city", e.target.value);
                            setDraft((prev) => ({ ...prev, timezone: "" }));
                          }}
                        />
                      </label>
                    </div>

                    {needTimezone || draft.timezone ? (
                      <label className="se-pp-field">
                        <span className="se-pp-label">
                          当地时区{needTimezone ? <span className="se-pp-req">*</span> : "（已自动匹配，可调整）"}
                        </span>
                        <select
                          className="se-pp-select"
                          value={draft.timezone}
                          onChange={(e) => update("timezone", e.target.value)}
                        >
                          <option value="">请选择当地时区…</option>
                          {timezones.map((tz) => (
                            <option key={tz.value} value={tz.value}>
                              {tz.label}
                            </option>
                          ))}
                        </select>
                      </label>
                    ) : null}

                    <div className="se-pp-field">
                      <span className="se-pp-label">
                        交流外语<span className="se-pp-req">*</span>
                      </span>
                      <div className="se-pp-chips">
                        {languages.map((lang) => (
                          <button
                            key={lang.code}
                            type="button"
                            className={`se-pp-chip ${draft.language === lang.code ? "is-on" : ""}`}
                            onClick={() => update("language", lang.code)}
                          >
                            <span>{lang.flag}</span>
                            <span>{lang.label}</span>
                          </button>
                        ))}
                      </div>
                    </div>
                  </section>

                  <section className="se-pp-section">
                    <h2 className="se-pp-section-title">TA 是怎样的人</h2>
                    <div className="se-pp-row-2">
                      <label className="se-pp-field">
                        <span className="se-pp-label">
                          笔友昵称<span className="se-pp-req">*</span>
                        </span>
                        <input
                          className="se-pp-input"
                          maxLength={30}
                          value={draft.nickname}
                          placeholder="例如 Lukas / Hana / Mateo"
                          onChange={(e) => update("nickname", e.target.value)}
                        />
                      </label>
                      <label className="se-pp-field">
                        <span className="se-pp-label">
                          职业<span className="se-pp-req">*</span>
                        </span>
                        <input
                          className="se-pp-input"
                          maxLength={60}
                          value={draft.occupation}
                          placeholder="例如 建筑设计师 / 咖啡师"
                          onChange={(e) => update("occupation", e.target.value)}
                        />
                      </label>
                    </div>
                    <div className="se-pp-chips" aria-label="职业参考">
                      {occupations.map((occ) => (
                        <button
                          key={occ}
                          type="button"
                          className={`se-pp-chip ${draft.occupation === occ ? "is-on" : ""}`}
                          onClick={() => update("occupation", occ)}
                        >
                          {occ}
                        </button>
                      ))}
                    </div>

                    <label className="se-pp-field">
                      <span className="se-pp-label">
                        性格特点<span className="se-pp-req">*</span>
                      </span>
                      <input
                        className="se-pp-input"
                        maxLength={120}
                        value={draft.personality}
                        placeholder="选择下方标签，或自己描述 TA 的性格"
                        onChange={(e) => update("personality", e.target.value)}
                      />
                    </label>
                    <div className="se-pp-chips" aria-label="性格参考">
                      {personalities.map((p) => (
                        <button
                          key={p}
                          type="button"
                          className={`se-pp-chip ${draft.personality === p ? "is-on" : ""}`}
                          onClick={() => update("personality", p)}
                        >
                          {p}
                        </button>
                      ))}
                    </div>
                  </section>

                  <details className="se-pp-details">
                    <summary>更多可选设定（年龄、性别、兴趣、简介{voices.length ? "、声线偏好" : ""}）</summary>
                    <div className="se-pp-form" style={{ marginTop: 12 }}>
                      <div className="se-pp-row-2">
                        <label className="se-pp-field">
                          <span className="se-pp-label">年龄（18–80 岁）</span>
                          <input
                            className="se-pp-input"
                            type="number"
                            min={18}
                            max={80}
                            value={draft.age}
                            onChange={(e) => update("age", e.target.value)}
                          />
                        </label>
                        <label className="se-pp-field">
                          <span className="se-pp-label">性别（可选）</span>
                          <select
                            className="se-pp-select"
                            value={draft.gender}
                            onChange={(e) =>
                              update("gender", e.target.value as PenpalDraft["gender"])
                            }
                          >
                            <option value="">不限定</option>
                            <option value="female">女</option>
                            <option value="male">男</option>
                            <option value="non_binary">非二元</option>
                          </select>
                        </label>
                      </div>

                      <div className="se-pp-field">
                        <span className="se-pp-label">TA 平时喜欢的事情（最多 8 项）</span>
                        <div className="se-pp-chips">
                          {interestsList.map((tag) => (
                            <button
                              key={tag}
                              type="button"
                              className={`se-pp-chip ${draft.interests.includes(tag) ? "is-on" : ""}`}
                              onClick={() => toggleInterest(tag)}
                            >
                              {tag}
                            </button>
                          ))}
                        </div>
                      </div>

                      <label className="se-pp-field">
                        <span className="se-pp-label">简短背景（可选，最多 240 字）</span>
                        <textarea
                          className="se-pp-textarea"
                          rows={2}
                          maxLength={240}
                          value={draft.bio}
                          placeholder="留空时系统会根据城市、职业与性格自动生成一段自然简介"
                          onChange={(e) => update("bio", e.target.value)}
                        />
                      </label>

                      {voices.length ? (
                        <label className="se-pp-field">
                          <span className="se-pp-label">声线偏好（可选，跟随当前配置的语音服务）</span>
                          <select
                            className="se-pp-select"
                            value={draft.voice_preference}
                            onChange={(e) => update("voice_preference", e.target.value)}
                          >
                            <option value="">使用当前默认声线</option>
                            {voices.map((v) => (
                              <option key={v.voice_id} value={v.voice_id}>
                                {v.label}
                              </option>
                            ))}
                          </select>
                        </label>
                      ) : null}
                    </div>
                  </details>

                  {error ? (
                    <div className="se-pp-error" role="alert">
                      {error}
                    </div>
                  ) : null}

                  <div className="se-pp-actions">
                    <button
                      type="submit"
                      className="w4-btn is-primary"
                      disabled={busy === "preview"}
                    >
                      {busy === "preview" ? (
                        <>
                          <Loader2 size={15} className="se-spin" />
                          正在解析时区与生成预览…
                        </>
                      ) : (
                        <>
                          下一步 · 预览笔友
                          <ArrowRight size={15} />
                        </>
                      )}
                    </button>
                    <p className="se-pp-hint">预览不消耗创建机会，可随时回来调整</p>
                  </div>
                </form>

                {/* 右侧实时笔友通行证预览 */}
                <aside className="se-pp-passport" aria-label="实时笔友预览">
                  <div className="se-pp-passport-head">
                    <img
                      src={liveAvatar}
                      alt=""
                      width={60}
                      height={60}
                      style={{ borderRadius: "50%", objectFit: "cover", flex: "none" }}
                    />
                    <div>
                      <div className="se-pp-passport-name">
                        <span>{draft.nickname.trim() || "未命名笔友"}</span>
                        <span className="w4-ai-badge">AI</span>
                      </div>
                      <div className="se-pp-passport-sub">
                        {draft.city.trim() || "选择城市"}
                        {draft.country.trim() ? ` · ${draft.country.trim()}` : ""}
                      </div>
                    </div>
                  </div>

                  <div className="se-pp-kv-list">
                    <div className="se-pp-kv">
                      <span>交流语言</span>
                      <span>
                        {langInfo?.flag} {langInfo?.label}
                      </span>
                    </div>
                    <div className="se-pp-kv">
                      <span>职业</span>
                      <span>{draft.occupation.trim() || "待填写"}</span>
                    </div>
                    <div className="se-pp-kv">
                      <span>性格</span>
                      <span>{draft.personality.trim() || "待填写"}</span>
                    </div>
                    <div className="se-pp-kv">
                      <span>当地时区</span>
                      <span>{draft.timezone || "预览时自动解析"}</span>
                    </div>
                  </div>
                </aside>
              </div>
            </>
          ) : (
            /* 第二步：完整预览 + 二次确认锁定 */
            <div className="se-pp-preview-wrap">
              <div className="se-pp-intro" style={{ marginBottom: 0 }}>
                <h1 className="se-pp-title">确认你的唯一 AI 外国笔友</h1>
                <p className="se-pp-lead">
                  检查下面的完整资料与当地时区。此时仍可返回修改，不消耗捏人机会。
                </p>
              </div>

              {previewData ? (
                <div className="se-pp-passport" style={{ position: "static" }}>
                  <div className="se-pp-passport-head">
                    <img
                      src={liveAvatar}
                      alt=""
                      width={72}
                      height={72}
                      style={{ borderRadius: "50%", objectFit: "cover", flex: "none" }}
                    />
                    <div>
                      <div className="se-pp-passport-name">
                        <span>{previewData.nickname}</span>
                        <span className="w4-ai-badge">AI 外国笔友</span>
                      </div>
                      <div className="se-pp-passport-sub">
                        {previewData.age} 岁 · {previewData.city}，{previewData.country} · {previewData.occupation}
                      </div>
                    </div>
                  </div>

                  <p className="se-pp-lead" style={{ color: "var(--md-on-surface)" }}>
                    {previewData.bio}
                  </p>

                  <div className="se-pp-kv-list">
                    <div className="se-pp-kv">
                      <span>
                        <Globe2 size={12} style={{ verticalAlign: "-1px", marginRight: 4 }} />
                        交流外语
                      </span>
                      <span>
                        {langInfo?.flag} {langInfo?.label}
                      </span>
                    </div>
                    <div className="se-pp-kv">
                      <span>
                        <Clock size={12} style={{ verticalAlign: "-1px", marginRight: 4 }} />
                        当地时间与时区
                      </span>
                      <span>
                        {previewData.local_time} · {previewData.local_period}（{previewData.timezone}）
                      </span>
                    </div>
                    <div className="se-pp-kv">
                      <span>性格</span>
                      <span>{previewData.personality}</span>
                    </div>
                    {previewData.interests.length ? (
                      <div className="se-pp-kv">
                        <span>兴趣</span>
                        <span>{previewData.interests.join("、")}</span>
                      </div>
                    ) : null}
                  </div>

                  <div className="se-pp-opening">
                    <div className="se-pp-opening-label">示例开场白（AI 生成角色）</div>
                    <div>“{previewData.sample_opening}”</div>
                  </div>
                </div>
              ) : null}

              {error ? (
                <div className="se-pp-error" role="alert">
                  {error}
                </div>
              ) : null}

              <div className="se-pp-actions">
                <button
                  type="button"
                  className="w4-btn is-tonal"
                  disabled={busy === "create"}
                  onClick={() => {
                    setStep("edit");
                    setError("");
                  }}
                >
                  <ArrowLeft size={15} />
                  返回修改
                </button>
                <button
                  type="button"
                  className="w4-btn is-primary"
                  disabled={busy === "create"}
                  onClick={() => setConfirmOpen(true)}
                >
                  <Lock size={15} />
                  创建这位笔友
                </button>
              </div>
            </div>
          )}
        </div>
      </div>

      {confirmOpen ? (
        <Confirm
          title="确认创建并锁定笔友"
          text={
            <>
              <strong>你只有一次捏人机会。</strong>
              <br />
              确认后，这位笔友就会被锁定，无法更换或重新捏人。请确认你的选择。
            </>
          }
          cancelText="返回修改"
          confirmText={busy === "create" ? "正在创建并锁定…" : "确认创建并锁定"}
          onCancel={() => {
            if (busy !== "create") setConfirmOpen(false);
          }}
          onConfirm={() => {
            if (busy !== "create") void handleConfirmCreate();
          }}
        />
      ) : null}
    </div>
  );
}
