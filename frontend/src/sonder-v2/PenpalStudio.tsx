"use client";

import React, { useEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, ArrowRight, ChevronDown, ChevronUp, Lock, Moon, Sun } from "lucide-react";

import { resolveAvatar } from "../w4/avatar";
import type {
  PenpalApiError,
  PenpalDraftPayload,
  PenpalOptionsResponse,
  PenpalPreviewResponse,
} from "../w4/v3/clientApi";
import { penpalStudioApi } from "./api";
import { formatLocalClock, type ThemeMode } from "./types";
import { loadAppearance, promoteDraftAppearance, saveAppearance } from "./vrm/storage";
import {
  resolveDaylightPhase,
  type VrmAppearanceConfig,
} from "./vrm/types";
import { VrmCanvas } from "./vrm/VrmCanvas";
import { VrmCustomizer } from "./vrm/VrmCustomizerPopover";

interface PenpalStudioProps {
  theme: ThemeMode;
  onToggleTheme: () => void;
  onCreated: () => Promise<void> | void;
  /** Optional pre-loaded options for deterministic SSR/tests */
  initialOptions?: PenpalOptionsResponse | null;
}

const DEFAULT_DRAFT: PenpalDraftPayload = {
  nickname: "",
  country: "",
  city: "",
  timezone: "",
  language: "en",
  personality: "",
  occupation: "",
  age: 26,
  gender: "",
  interests: [],
  bio: "",
  voice_preference: "",
};

function makeRequestId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `penpal-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

export function PenpalStudio({
  theme,
  onToggleTheme,
  onCreated,
  initialOptions = null,
}: PenpalStudioProps) {
  const [options, setOptions] = useState<PenpalOptionsResponse | null>(initialOptions);
  const [loadingOptions, setLoadingOptions] = useState(!initialOptions);
  const [loadError, setLoadError] = useState("");

  const [step, setStep] = useState<"craft" | "preview">("craft");
  const [draft, setDraft] = useState<PenpalDraftPayload>(DEFAULT_DRAFT);
  const [appearance, setAppearance] = useState<VrmAppearanceConfig>(() =>
    loadAppearance("draft"),
  );
  const [customInterest, setCustomInterest] = useState("");
  const [showOptional, setShowOptional] = useState(false);
  const [showTimezoneSelect, setShowTimezoneSelect] = useState(false);

  const [previewing, setPreviewing] = useState(false);
  const [previewData, setPreviewData] = useState<PenpalPreviewResponse["preview"] | null>(null);
  const [errorMsg, setErrorMsg] = useState("");
  const [errorField, setErrorField] = useState("");

  const [confirmOpen, setConfirmOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  const confirmRequestIdRef = useRef<string>("");

  const loadOptions = async () => {
    setLoadingOptions(true);
    setLoadError("");
    try {
      const data = await penpalStudioApi.options();
      setOptions(data);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : "选项加载失败，请重试");
    } finally {
      setLoadingOptions(false);
    }
  };

  useEffect(() => {
    if (initialOptions) return;
    void loadOptions();
  }, [initialOptions]);

  const updateAppearance = (next: VrmAppearanceConfig) => {
    setAppearance(next);
    saveAppearance("draft", next);
  };

  const updateDraft = <K extends keyof PenpalDraftPayload>(
    key: K,
    value: PenpalDraftPayload[K],
  ) => {
    confirmRequestIdRef.current = "";
    setErrorMsg("");
    setErrorField("");
    setDraft((prev) => ({ ...prev, [key]: value }));
    if (key === "gender" && appearance.presetId !== "custom") {
      if (value === "male" && (appearance.presetId === "shino" || appearance.presetId === "victoria")) {
        updateAppearance({ ...appearance, presetId: "vita" });
      } else if (
        value === "female" &&
        (appearance.presetId === "vita" || appearance.presetId === "male_casual")
      ) {
        updateAppearance({ ...appearance, presetId: "shino" });
      }
    }
  };

  const applyLocationPreset = (preset: PenpalOptionsResponse["preset_locations"][number]) => {
    confirmRequestIdRef.current = "";
    setErrorMsg("");
    setErrorField("");
    setDraft((prev) => ({
      ...prev,
      city: preset.city,
      country: preset.country,
      language: preset.language || prev.language,
      timezone: preset.timezone || "",
    }));
  };

  const toggleInterest = (tag: string) => {
    const clean = tag.trim();
    if (!clean) return;
    const current = draft.interests ?? [];
    if (current.includes(clean)) {
      updateDraft(
        "interests",
        current.filter((item) => item !== clean),
      );
    } else if (current.length < 6) {
      updateDraft("interests", [...current, clean]);
    }
  };

  const addCustomInterest = () => {
    const clean = customInterest.trim();
    if (!clean) return;
    const current = draft.interests ?? [];
    if (!current.includes(clean) && current.length < 6) {
      updateDraft("interests", [...current, clean]);
    }
    setCustomInterest("");
  };

  const filteredVoices = useMemo(() => {
    if (!options?.voices) return [];
    const byLang = options.voices.filter(
      (v) => !v.language || v.language === draft.language,
    );
    return byLang.length ? byLang : options.voices;
  }, [options, draft.language]);

  const selectedLanguage = useMemo(
    () => options?.languages.find((l) => l.code === draft.language),
    [options, draft.language],
  );

  const liveAvatar = useMemo(
    () =>
      resolveAvatar({
        id: `preview-${draft.nickname || "penpal"}-${draft.city || "world"}`,
        name: draft.nickname || "Penpal",
        gender: draft.gender || "",
        country: draft.country || "",
      }),
    [draft.nickname, draft.city, draft.country, draft.gender],
  );

  const handlePreview = async (e?: React.FormEvent) => {
    e?.preventDefault();
    setErrorMsg("");
    setErrorField("");

    if (!draft.nickname.trim()) {
      setErrorField("nickname");
      setErrorMsg("请先给笔友起一个昵称");
      return;
    }
    if (!draft.country.trim() || !draft.city.trim()) {
      setErrorField(!draft.city.trim() ? "city" : "country");
      setErrorMsg("请填写笔友所在的城市与国家");
      return;
    }
    if (!draft.personality.trim()) {
      setErrorField("personality");
      setErrorMsg("请选择或填写笔友的性格特点");
      return;
    }
    if (!draft.occupation.trim()) {
      setErrorField("occupation");
      setErrorMsg("请选择或填写笔友的职业");
      return;
    }

    setPreviewing(true);
    try {
      const payload: PenpalDraftPayload = {
        ...draft,
        nickname: draft.nickname.trim(),
        city: draft.city.trim(),
        country: draft.country.trim(),
        personality: draft.personality.trim(),
        occupation: draft.occupation.trim(),
        bio: draft.bio?.trim() || "",
        timezone: draft.timezone?.trim() || undefined,
        voice_preference: draft.voice_preference?.trim() || undefined,
      };
      const res = await penpalStudioApi.preview(payload);
      setPreviewData(res.preview);
      setDraft((prev) => ({ ...prev, timezone: res.preview.timezone }));
      setStep("preview");
    } catch (rawErr) {
      const err = rawErr as PenpalApiError;
      if (err.code === "timezone_required" || err.field === "timezone") {
        setShowTimezoneSelect(true);
      }
      setErrorField(err.field || "");
      setErrorMsg(err.message || "预览校验未通过，请检查填写内容");
    } finally {
      setPreviewing(false);
    }
  };

  const handleConfirmCreate = async () => {
    if (creating) return;
    setCreating(true);
    setErrorMsg("");
    try {
      if (!confirmRequestIdRef.current) {
        confirmRequestIdRef.current = makeRequestId();
      }
      const createdRes = await penpalStudioApi.create({
        ...draft,
        nickname: draft.nickname.trim(),
        city: draft.city.trim(),
        country: draft.country.trim(),
        personality: draft.personality.trim(),
        occupation: draft.occupation.trim(),
        timezone: previewData?.timezone || draft.timezone || undefined,
        bio: draft.bio?.trim() || "",
        voice_preference: draft.voice_preference?.trim() || undefined,
        request_id: confirmRequestIdRef.current,
      });
      saveAppearance("draft", appearance);
      if (createdRes?.penpal?.friend_id) {
        await promoteDraftAppearance(createdRes.penpal.friend_id);
      }
      setConfirmOpen(false);
      await onCreated();
    } catch (rawErr) {
      const err = rawErr as PenpalApiError;
      setConfirmOpen(false);
      if (err.status === 409) {
        await onCreated();
        return;
      }
      setErrorField(err.field || "");
      setErrorMsg(err.message || "创建未完成，未消耗创建机会，请稍后重试。");
    } finally {
      setCreating(false);
    }
  };

  const currentStepIdx = confirmOpen ? 3 : step === "preview" ? 2 : 1;

  return (
    <div className="sv2-studio">
      <header className="sv2-studio-bar">
        <div className="sv2-studio-brand">
          <span className="sv2-wordmark">SONDER</span>
          <span className="sv2-ai-badge">AI 外国笔友</span>
        </div>

        <nav className="sv2-studio-steps" aria-label="创建步骤">
          <span className={`sv2-studio-step ${currentStepIdx === 1 ? "is-active" : "is-done"}`}>
            <span>01</span> 设定笔友
          </span>
          <span
            className={`sv2-studio-step ${
              currentStepIdx === 2 ? "is-active" : currentStepIdx > 2 ? "is-done" : ""
            }`}
          >
            <span>02</span> 预览资料
          </span>
          <span className={`sv2-studio-step ${currentStepIdx === 3 ? "is-active" : ""}`}>
            <span>03</span> 锁定确认
          </span>
        </nav>

        <button
          type="button"
          className="sv2-icon-btn"
          onClick={onToggleTheme}
          aria-label="切换浅色/深色外观"
          title="切换外观"
        >
          {theme === "dark" ? <Sun size={17} /> : <Moon size={17} />}
        </button>
      </header>

      <div className="sv2-studio-scroll">
        {loadingOptions ? (
          <div className="sv2-screen-center">
            <p>正在准备笔友设定选项…</p>
          </div>
        ) : loadError ? (
          <div className="sv2-screen-center">
            <p>{loadError}</p>
            <button type="button" className="sv2-btn sv2-btn-secondary" onClick={() => void loadOptions()}>
              重新加载
            </button>
          </div>
        ) : step === "craft" ? (
          <div className="sv2-studio-grid sv2-settle">
            <form onSubmit={(e) => void handlePreview(e)} noValidate>
              <div className="sv2-studio-intro">
                <h1>亲手捏出你的唯一一位 AI 外国笔友</h1>
                <p>
                  每个账号只有一次创建机会。填写、预览和返回修改都不会消耗机会；确认锁定后不可更换。
                </p>
              </div>

              {errorMsg ? (
                <div className="sv2-alert is-error" role="alert" style={{ marginBottom: 18 }}>
                  <span>{errorMsg}</span>
                </div>
              ) : null}

              {/* Section 1: Language & Location */}
              <section className="sv2-section">
                <div className="sv2-section-head">
                  <h2>语言与所在地</h2>
                  <span>决定 TA 的交流语言、当地作息与生活语境</span>
                </div>

                <div className="sv2-field">
                  <label>
                    交流语言 <small>必填</small>
                  </label>
                  <div className="sv2-chips">
                    {(options?.languages ?? []).map((lang) => (
                      <button
                        key={lang.code}
                        type="button"
                        className={`sv2-chip ${draft.language === lang.code ? "is-selected" : ""}`}
                        onClick={() => updateDraft("language", lang.code)}
                      >
                        <span>{lang.flag}</span>
                        <span>{lang.label}</span>
                      </button>
                    ))}
                  </div>
                </div>

                {options?.preset_locations?.length ? (
                  <div className="sv2-field">
                    <label>
                      快速选择城市 <small>可再自由修改</small>
                    </label>
                    <div className="sv2-chips">
                      {options.preset_locations.map((loc) => {
                        const selected =
                          draft.city === loc.city && draft.country === loc.country;
                        return (
                          <button
                            key={`${loc.city}-${loc.country}`}
                            type="button"
                            className={`sv2-chip ${selected ? "is-selected" : ""}`}
                            onClick={() => applyLocationPreset(loc)}
                          >
                            {loc.label}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                ) : null}

                <div className="sv2-field-grid">
                  <div className={`sv2-field ${errorField === "city" ? "is-error" : ""}`}>
                    <label htmlFor="sv2-city">
                      城市 <small>必填</small>
                    </label>
                    <input
                      id="sv2-city"
                      value={draft.city}
                      onChange={(e) => updateDraft("city", e.target.value)}
                      placeholder="例如 Lisbon / Kyoto / Berlin"
                    />
                  </div>
                  <div className={`sv2-field ${errorField === "country" ? "is-error" : ""}`}>
                    <label htmlFor="sv2-country">
                      国家 / 地区 <small>必填</small>
                    </label>
                    <input
                      id="sv2-country"
                      value={draft.country}
                      onChange={(e) => updateDraft("country", e.target.value)}
                      placeholder="例如 Portugal / Japan / Germany"
                    />
                  </div>
                </div>

                <div style={{ marginTop: 8 }}>
                  {!showTimezoneSelect ? (
                    <button
                      type="button"
                      className="sv2-btn sv2-btn-ghost sv2-btn-sm"
                      onClick={() => setShowTimezoneSelect(true)}
                    >
                      手动指定时区（默认按城市自动解析）
                    </button>
                  ) : (
                    <div className={`sv2-field ${errorField === "timezone" ? "is-error" : ""}`}>
                      <label htmlFor="sv2-timezone">
                        当地时区 <small>{errorField === "timezone" ? "需要手动选定" : "可选"}</small>
                      </label>
                      <select
                        id="sv2-timezone"
                        value={draft.timezone || ""}
                        onChange={(e) => updateDraft("timezone", e.target.value)}
                      >
                        <option value="">按城市自动解析</option>
                        {(options?.timezones ?? []).map((tz) => (
                          <option key={tz.value} value={tz.value}>
                            {tz.label}
                          </option>
                        ))}
                      </select>
                    </div>
                  )}
                </div>
              </section>

              {/* Section 2: Identity */}
              <section className="sv2-section">
                <div className="sv2-section-head">
                  <h2>TA 是谁</h2>
                  <span>笔友的姓名、性格与职业设定</span>
                </div>

                <div className={`sv2-field ${errorField === "nickname" ? "is-error" : ""}`}>
                  <label htmlFor="sv2-nickname">
                    笔友昵称 <small>必填</small>
                  </label>
                  <input
                    id="sv2-nickname"
                    value={draft.nickname}
                    onChange={(e) => updateDraft("nickname", e.target.value)}
                    placeholder="例如 Clara / Haruto / Mateo"
                    maxLength={32}
                  />
                </div>

                <div className={`sv2-field ${errorField === "personality" ? "is-error" : ""}`}>
                  <label htmlFor="sv2-personality">
                    性格特点 <small>必填</small>
                  </label>
                  <div className="sv2-chips" style={{ marginBottom: 6 }}>
                    {(options?.preset_personalities ?? []).map((item) => (
                      <button
                        key={item}
                        type="button"
                        className={`sv2-chip ${draft.personality === item ? "is-selected" : ""}`}
                        onClick={() => updateDraft("personality", item)}
                      >
                        {item}
                      </button>
                    ))}
                  </div>
                  <input
                    id="sv2-personality"
                    value={draft.personality}
                    onChange={(e) => updateDraft("personality", e.target.value)}
                    placeholder="可直接选择上方标签，或自己描述性格"
                    maxLength={80}
                  />
                </div>

                <div className={`sv2-field ${errorField === "occupation" ? "is-error" : ""}`}>
                  <label htmlFor="sv2-occupation">
                    职业 <small>必填</small>
                  </label>
                  <div className="sv2-chips" style={{ marginBottom: 6 }}>
                    {(options?.preset_occupations ?? []).map((item) => (
                      <button
                        key={item}
                        type="button"
                        className={`sv2-chip ${draft.occupation === item ? "is-selected" : ""}`}
                        onClick={() => updateDraft("occupation", item)}
                      >
                        {item}
                      </button>
                    ))}
                  </div>
                  <input
                    id="sv2-occupation"
                    value={draft.occupation}
                    onChange={(e) => updateDraft("occupation", e.target.value)}
                    placeholder="例如 书店店主 / 建筑师 / 咖啡烘焙师"
                    maxLength={60}
                  />
                </div>
              </section>

              {/* Section 2.5: 30-Second Modular VRM Appearance */}
              <section className="sv2-section">
                <div className="sv2-section-head">
                  <h2>形象外观 · 30 秒换装</h2>
                  <span>选基础形象与配饰，创建后仍可随时微调或导入 .vrm</span>
                </div>
                <VrmCustomizer
                  storageKey="draft"
                  appearance={appearance}
                  onChange={updateAppearance}
                  mode="inline"
                />
              </section>

              {/* Section 3: Optional details */}
              <section className="sv2-section">
                <div className="sv2-section-head">
                  <h2>更多细节 · 选填</h2>
                  <button
                    type="button"
                    className="sv2-btn sv2-btn-ghost sv2-btn-sm"
                    onClick={() => setShowOptional((prev) => !prev)}
                  >
                    {showOptional ? "收起" : "展开年龄、声线、兴趣与简介"}
                    {showOptional ? <ChevronUp size={15} /> : <ChevronDown size={15} />}
                  </button>
                </div>

                {showOptional ? (
                  <div className="sv2-settle">
                    <div className="sv2-field-grid">
                      <div className={`sv2-field ${errorField === "age" ? "is-error" : ""}`}>
                        <label htmlFor="sv2-age">
                          年龄 <small>18–99 岁</small>
                        </label>
                        <input
                          id="sv2-age"
                          type="number"
                          min={18}
                          max={99}
                          value={draft.age ?? 26}
                          onChange={(e) => updateDraft("age", Number(e.target.value) || 26)}
                        />
                      </div>
                      <div className="sv2-field">
                        <label htmlFor="sv2-gender">性别</label>
                        <select
                          id="sv2-gender"
                          value={draft.gender || ""}
                          onChange={(e) => updateDraft("gender", e.target.value)}
                        >
                          <option value="">不指定</option>
                          <option value="female">女</option>
                          <option value="male">男</option>
                        </select>
                      </div>
                    </div>

                    {filteredVoices.length ? (
                      <div className="sv2-field" style={{ marginTop: 12 }}>
                        <label htmlFor="sv2-voice">
                          声线偏好 <small>按当前配置解析</small>
                        </label>
                        <select
                          id="sv2-voice"
                          value={draft.voice_preference || ""}
                          onChange={(e) => updateDraft("voice_preference", e.target.value)}
                        >
                          <option value="">使用该语言默认声线</option>
                          {filteredVoices.map((v) => (
                            <option key={v.voice_id} value={v.voice_id}>
                              {v.label}
                            </option>
                          ))}
                        </select>
                      </div>
                    ) : null}

                    <div className="sv2-field" style={{ marginTop: 12 }}>
                      <label>
                        兴趣话题 <small>最多选 6 个</small>
                      </label>
                      <div className="sv2-chips" style={{ marginBottom: 8 }}>
                        {(options?.preset_interests ?? []).map((item) => (
                          <button
                            key={item}
                            type="button"
                            className={`sv2-chip ${
                              (draft.interests ?? []).includes(item) ? "is-selected" : ""
                            }`}
                            onClick={() => toggleInterest(item)}
                          >
                            {item}
                          </button>
                        ))}
                      </div>
                      <div className="sv2-inline-form-row">
                        <input
                          value={customInterest}
                          onChange={(e) => setCustomInterest(e.target.value)}
                          placeholder="自定义一个兴趣标签"
                          onKeyDown={(e) => {
                            if (e.key === "Enter") {
                              e.preventDefault();
                              addCustomInterest();
                            }
                          }}
                        />
                        <button
                          type="button"
                          className="sv2-btn sv2-btn-secondary sv2-btn-sm"
                          onClick={addCustomInterest}
                        >
                          添加
                        </button>
                      </div>
                    </div>

                    <div className="sv2-field" style={{ marginTop: 12 }}>
                      <label htmlFor="sv2-bio">一句话简介</label>
                      <textarea
                        id="sv2-bio"
                        value={draft.bio || ""}
                        onChange={(e) => updateDraft("bio", e.target.value)}
                        placeholder="写一点 TA 的生活细节、最近在忙什么…"
                        maxLength={240}
                      />
                    </div>
                  </div>
                ) : null}
              </section>

              <div className="sv2-studio-actions">
                <span style={{ fontSize: 12.5, color: "var(--sv2-muted)" }}>
                  下一步将预览当地时区与开场白，不会消耗创建机会
                </span>
                <button
                  type="submit"
                  className="sv2-btn sv2-btn-primary"
                  disabled={previewing}
                >
                  {previewing ? "正在校验…" : "预览笔友档案"}
                  <ArrowRight size={15} />
                </button>
              </div>
            </form>

            {/* Right sticky live 3D VRM dossier preview */}
            <aside className="sv2-passport sv2-studio-vrm-card" aria-label="实时笔友预览">
              <div
                className={`sv2-studio-window sv2-sky-${
                  resolveDaylightPhase(draft.timezone || undefined).phase
                }`}
              >
                <div className="sv2-window-scrim-top" aria-hidden />
                <div className="sv2-window-scrim-bottom" aria-hidden />
                <div className="sv2-studio-window-top">
                  <span className="sv2-window-ai-pill">PENPAL · AI</span>
                  <span className="sv2-studio-window-clock">
                    {draft.timezone
                      ? `${formatLocalClock(draft.timezone)} · ${
                          resolveDaylightPhase(draft.timezone).label
                        }`
                      : "等待选定城市"}
                  </span>
                </div>
                <div className="sv2-studio-window-stage">
                  {appearance.renderMode === "3d" ? (
                    <VrmCanvas
                      appearance={appearance}
                      storageKey="draft"
                      mood="idle"
                      daylight={resolveDaylightPhase(draft.timezone || undefined).phase}
                      variant="studio"
                      fallbackAvatar={liveAvatar}
                      friendName={draft.nickname.trim() || "笔友"}
                    />
                  ) : (
                    <div className="sv2-window-2d-stage">
                      <div className="sv2-window-2d-halo">
                        <img
                          className="sv2-window-2d-avatar"
                          src={liveAvatar}
                          alt={draft.nickname || "笔友预览头像"}
                          width={96}
                          height={96}
                        />
                      </div>
                    </div>
                  )}
                </div>
                <div className="sv2-studio-window-bottom">
                  <div className="sv2-window-name">
                    {draft.nickname.trim() || "未命名笔友"}
                  </div>
                  <div className="sv2-window-city">
                    {draft.city || draft.country
                      ? [draft.city, draft.country].filter(Boolean).join(", ")
                      : "尚未选择城市与国家"}
                  </div>
                </div>
              </div>

              <dl className="sv2-kv-list" style={{ padding: "14px 16px 16px" }}>
                <div className="sv2-kv-row">
                  <dt>交流语言</dt>
                  <dd>
                    {selectedLanguage
                      ? `${selectedLanguage.flag} ${selectedLanguage.label}`
                      : draft.language}
                  </dd>
                </div>
                <div className="sv2-kv-row">
                  <dt>当地时区</dt>
                  <dd>
                    {draft.timezone
                      ? `${draft.timezone} · ${formatLocalClock(draft.timezone)}`
                      : "预览时自动解析"}
                  </dd>
                </div>
                <div className="sv2-kv-row">
                  <dt>职业</dt>
                  <dd>{draft.occupation.trim() || "待填写"}</dd>
                </div>
                <div className="sv2-kv-row">
                  <dt>性格</dt>
                  <dd>{draft.personality.trim() || "待填写"}</dd>
                </div>
                {(draft.interests ?? []).length ? (
                  <div className="sv2-kv-row">
                    <dt>兴趣</dt>
                    <dd>{(draft.interests ?? []).join(" · ")}</dd>
                  </div>
                ) : null}
              </dl>
            </aside>
          </div>
        ) : (
          /* Step 2: Full Preview */
          <div className="sv2-preview-sheet sv2-settle">
            <div className="sv2-studio-intro">
              <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 8 }}>
                <span className="sv2-ai-badge">AI 生成角色</span>
                <span className="sv2-lock-badge">
                  <Lock size={12} /> 确认后将永久锁定
                </span>
              </div>
              <h1>确认这位笔友的档案</h1>
              <p>以下资料与当地时区已校验完成。你现在仍可以返回修改，不会消耗创建机会。</p>
            </div>

            {errorMsg ? (
              <div className="sv2-alert is-error" role="alert" style={{ marginBottom: 16 }}>
                <span>{errorMsg}</span>
              </div>
            ) : null}

            {previewData ? (
              <div className="sv2-passport" style={{ position: "static", marginBottom: 20 }}>
                <div className="sv2-passport-head">
                  <img
                    className="sv2-avatar"
                    src={resolveAvatar({
                      id: previewData.avatar_seed || previewData.nickname,
                      name: previewData.nickname,
                      gender: previewData.gender,
                      country: previewData.country,
                      avatar_seed: previewData.avatar_seed,
                      avatar_style: previewData.avatar_style,
                    })}
                    alt={previewData.nickname}
                    width={62}
                    height={62}
                  />
                  <div>
                    <div className="sv2-passport-name">
                      <span>{previewData.nickname}</span>
                      <span className="sv2-ai-badge">AI</span>
                    </div>
                    <div className="sv2-passport-sub">
                      {previewData.city}, {previewData.country} · 当地{" "}
                      {formatLocalClock(previewData.timezone, previewData.local_time)}
                      {previewData.local_period ? `（${previewData.local_period}）` : ""}
                    </div>
                  </div>
                </div>

                <dl className="sv2-kv-list">
                  <div className="sv2-kv-row">
                    <dt>交流语言</dt>
                    <dd>
                      {selectedLanguage
                        ? `${selectedLanguage.flag} ${selectedLanguage.label}`
                        : previewData.language}
                    </dd>
                  </div>
                  <div className="sv2-kv-row">
                    <dt>当地时区</dt>
                    <dd>
                      {previewData.timezone}
                      {previewData.timezone_inferred ? "（按城市解析）" : ""}
                    </dd>
                  </div>
                  <div className="sv2-kv-row">
                    <dt>职业</dt>
                    <dd>{previewData.occupation}</dd>
                  </div>
                  <div className="sv2-kv-row">
                    <dt>性格</dt>
                    <dd>{previewData.personality}</dd>
                  </div>
                  <div className="sv2-kv-row">
                    <dt>年龄</dt>
                    <dd>{previewData.age} 岁</dd>
                  </div>
                  {previewData.local_activity ? (
                    <div className="sv2-kv-row">
                      <dt>此刻状态</dt>
                      <dd>{previewData.local_activity}</dd>
                    </div>
                  ) : null}
                  {previewData.interests?.length ? (
                    <div className="sv2-kv-row">
                      <dt>兴趣</dt>
                      <dd>{previewData.interests.join(" · ")}</dd>
                    </div>
                  ) : null}
                  {previewData.bio ? (
                    <div className="sv2-kv-row">
                      <dt>简介</dt>
                      <dd>{previewData.bio}</dd>
                    </div>
                  ) : null}
                </dl>

                {previewData.sample_opening ? (
                  <div className="sv2-quote-box">
                    <div style={{ fontSize: 11.5, color: "var(--sv2-muted)", marginBottom: 4 }}>
                      开场白预览
                    </div>
                    <div>{previewData.sample_opening}</div>
                  </div>
                ) : null}
              </div>
            ) : null}

            <div className="sv2-studio-actions">
              <button
                type="button"
                className="sv2-btn sv2-btn-secondary"
                onClick={() => {
                  setStep("craft");
                  setErrorMsg("");
                }}
              >
                <ArrowLeft size={15} /> 返回修改
              </button>
              <button
                type="button"
                className="sv2-btn sv2-btn-primary"
                onClick={() => setConfirmOpen(true)}
              >
                确认并创建这位笔友
              </button>
            </div>
          </div>
        )}
      </div>

      {/* Step 3: High-clarity one-time lock confirmation dialog */}
      {confirmOpen && previewData ? (
        <div className="sv2-modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="sv2-lock-title">
          <div className="sv2-modal sv2-settle">
            <h3 id="sv2-lock-title">确认创建并锁定这位笔友？</h3>
            <p>
              <strong>你只有一次捏人机会。</strong>
              确认后，这位笔友就会被锁定，无法更换或重新捏人。请确认你的选择。
            </p>
            <div className="sv2-modal-summary">
              {previewData.nickname} · {previewData.city}, {previewData.country} ·{" "}
              {selectedLanguage?.label ?? previewData.language} · {previewData.occupation} ·{" "}
              {previewData.timezone}
            </div>
            <div className="sv2-modal-actions">
              <button
                type="button"
                className="sv2-btn sv2-btn-secondary"
                disabled={creating}
                onClick={() => setConfirmOpen(false)}
              >
                返回修改
              </button>
              <button
                type="button"
                className="sv2-btn sv2-btn-primary"
                disabled={creating}
                onClick={() => void handleConfirmCreate()}
              >
                {creating ? "正在创建并锁定…" : "确认创建并锁定"}
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
