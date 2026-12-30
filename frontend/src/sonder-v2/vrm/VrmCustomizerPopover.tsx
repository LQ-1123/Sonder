"use client";

import React, { useRef, useState } from "react";
import { Glasses, Trash2, Upload, X } from "lucide-react";

import {
  deleteCustomOutfitBlob,
  deleteCustomVrmBlob,
  saveCustomOutfitBlob,
  saveCustomVrmBlob,
} from "./storage";
import {
  ACCESSORY_OPTIONS,
  HAIR_TINT_SWATCHES,
  OUTFIT_TINT_SWATCHES,
  VRM_OUTFIT_PRESETS,
  VRM_PRESETS,
  type VrmAppearanceConfig,
} from "./types";

interface VrmCustomizerProps {
  storageKey: string;
  appearance: VrmAppearanceConfig;
  onChange: (next: VrmAppearanceConfig) => void;
  /** Render inline inside PenpalStudio or as a floating popover over the 3D panoramic stage */
  mode?: "popover" | "inline";
  onClose?: () => void;
}

export function VrmCustomizer({
  storageKey,
  appearance,
  onChange,
  mode = "popover",
  onClose,
}: VrmCustomizerProps) {
  const fileRef = useRef<HTMLInputElement>(null);
  const outfitFileRef = useRef<HTMLInputElement>(null);
  const [uploadErr, setUploadErr] = useState("");
  const [uploading, setUploading] = useState(false);
  const [outfitUploading, setOutfitUploading] = useState(false);

  const patch = (partial: Partial<VrmAppearanceConfig>) => {
    setUploadErr("");
    onChange({ ...appearance, ...partial });
  };

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    setUploadErr("");
    setUploading(true);
    try {
      const buf = await file.arrayBuffer();
      await saveCustomVrmBlob(storageKey, buf);
      onChange({
        ...appearance,
        presetId: "custom",
        customFileName: file.name,
      });
    } catch (err) {
      setUploadErr(err instanceof Error ? err.message : "导入 .vrm 文件失败");
    } finally {
      setUploading(false);
    }
  };

  const handleClearCustom = async () => {
    await deleteCustomVrmBlob(storageKey);
    onChange({
      ...appearance,
      presetId: "vita",
      customFileName: undefined,
    });
  };

  const handleOutfitFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    setUploadErr("");
    setOutfitUploading(true);
    try {
      const buf = await file.arrayBuffer();
      await saveCustomOutfitBlob(storageKey, buf);
      onChange({
        ...appearance,
        outfitPresetId: "custom",
        customOutfitFileName: file.name,
      });
    } catch (err) {
      setUploadErr(err instanceof Error ? err.message : "导入衣服 .vrm 文件失败");
    } finally {
      setOutfitUploading(false);
    }
  };

  const handleClearCustomOutfit = async () => {
    await deleteCustomOutfitBlob(storageKey);
    onChange({
      ...appearance,
      outfitPresetId: "default",
      customOutfitFileName: undefined,
    });
  };

  return (
    <div
      className={mode === "popover" ? "sv2-customizer-popover sv2-settle" : "sv2-customizer-inline"}
      role={mode === "popover" ? "dialog" : undefined}
      aria-label="笔友 3D 形象定制"
    >
      {mode === "popover" ? (
        <div className="sv2-customizer-head">
          <div>
            <strong>3D 形象与换装</strong>
            <span>实时更新全景形象与 3D 肖像</span>
          </div>
          {onClose ? (
            <button
              type="button"
              className="sv2-icon-btn"
              onClick={onClose}
              aria-label="关闭外观面板"
            >
              <X size={15} />
            </button>
          ) : null}
        </div>
      ) : null}

      {/* Base 3D VRM Presets */}
      <div className="sv2-customizer-group">
        <div className="sv2-customizer-label">基础 3D 形象</div>
        <div className="sv2-preset-grid">
          {VRM_PRESETS.map((preset) => {
            const active = appearance.presetId === preset.id;
            return (
              <button
                key={preset.id}
                type="button"
                className={`sv2-preset-pill ${active ? "is-active" : ""}`}
                onClick={() => patch({ presetId: preset.id })}
              >
                <span
                  className="sv2-preset-dot"
                  style={{ background: preset.swatchColor }}
                  aria-hidden
                />
                <span className="sv2-preset-text">
                  <strong>{preset.label}</strong>
                  <small>{preset.subtitle}</small>
                </span>
              </button>
            );
          })}
        </div>
      </div>

      {/* Hair tint */}
      <div className="sv2-customizer-group">
        <div className="sv2-customizer-label">发色倾向</div>
        <div className="sv2-swatch-row">
          {HAIR_TINT_SWATCHES.map((sw) => (
            <button
              key={sw.label}
              type="button"
              className={`sv2-swatch ${appearance.hairTint === sw.value ? "is-active" : ""}`}
              onClick={() => patch({ hairTint: sw.value })}
              title={sw.label}
              aria-label={`发色：${sw.label}`}
              aria-pressed={appearance.hairTint === sw.value}
            >
              <span style={{ background: sw.preview }} />
            </button>
          ))}
        </div>
      </div>

      {/* Outfit Swap (fixed face & hair, CLOTH-only bone sync) */}
      <div className="sv2-customizer-group">
        <div className="sv2-customizer-label">穿搭款式（固定当前脸与发型）</div>
        <div className="sv2-chips">
          {VRM_OUTFIT_PRESETS.map((opt) => {
            const active = (appearance.outfitPresetId ?? "default") === opt.id;
            return (
              <button
                key={opt.id}
                type="button"
                className={`sv2-chip ${active ? "is-selected" : ""}`}
                title={opt.subtitle}
                onClick={() => patch({ outfitPresetId: opt.id })}
              >
                {opt.label}
              </button>
            );
          })}
        </div>
        <input
          ref={outfitFileRef}
          type="file"
          accept=".vrm,model/gltf-binary"
          hidden
          onChange={(e) => void handleOutfitFileChange(e)}
        />
        <div className="sv2-customizer-upload-row" style={{ marginTop: 8 }}>
          <button
            type="button"
            className="sv2-btn sv2-btn-secondary sv2-btn-sm"
            disabled={outfitUploading}
            onClick={() => outfitFileRef.current?.click()}
          >
            <Upload size={13} />
            {outfitUploading ? "加载中…" : "导入衣服 .vrm"}
          </button>
          {appearance.outfitPresetId === "custom" ? (
            <div className="sv2-custom-file-chip">
              <span title={appearance.customOutfitFileName || "自定义衣服"}>
                {appearance.customOutfitFileName || "已穿戴自定义衣服"}
              </span>
              <button
                type="button"
                className="sv2-msg-action is-error"
                onClick={() => void handleClearCustomOutfit()}
                aria-label="脱下自定义衣服"
              >
                <Trash2 size={12} />
              </button>
            </div>
          ) : (
            <span className="sv2-customizer-hint">自动隐藏头模颈部以下，无缝穿戴对方身体与服装</span>
          )}
        </div>
      </div>

      {/* Outfit tint */}
      <div className="sv2-customizer-group">
        <div className="sv2-customizer-label">穿搭色系</div>
        <div className="sv2-swatch-row">
          {OUTFIT_TINT_SWATCHES.map((sw) => (
            <button
              key={sw.label}
              type="button"
              className={`sv2-swatch ${appearance.outfitTint === sw.value ? "is-active" : ""}`}
              onClick={() => patch({ outfitTint: sw.value })}
              title={sw.label}
              aria-label={`穿搭：${sw.label}`}
              aria-pressed={appearance.outfitTint === sw.value}
            >
              <span style={{ background: sw.preview }} />
            </button>
          ))}
        </div>
      </div>

      {/* Procedural 3D Accessories */}
      <div className="sv2-customizer-group">
        <div className="sv2-customizer-label">
          <Glasses size={12} aria-hidden /> 3D 随身配饰
        </div>
        <div className="sv2-chips">
          {ACCESSORY_OPTIONS.map((opt) => (
            <button
              key={opt.id}
              type="button"
              className={`sv2-chip ${appearance.accessory === opt.id ? "is-selected" : ""}`}
              onClick={() => patch({ accessory: opt.id })}
            >
              {opt.label}
            </button>
          ))}
        </div>
      </div>

      {/* Custom local .vrm file import */}
      <div className="sv2-customizer-group">
        <div className="sv2-customizer-label">导入自定义 .vrm 模型</div>
        <input
          ref={fileRef}
          type="file"
          accept=".vrm,model/gltf-binary"
          hidden
          onChange={(e) => void handleFileChange(e)}
        />
        <div className="sv2-customizer-upload-row">
          <button
            type="button"
            className="sv2-btn sv2-btn-secondary sv2-btn-sm"
            disabled={uploading}
            onClick={() => fileRef.current?.click()}
          >
            <Upload size={13} />
            {uploading ? "解析中…" : "导入 .vrm"}
          </button>
          {appearance.presetId === "custom" ? (
            <div className="sv2-custom-file-chip">
              <span title={appearance.customFileName || "自定义模型"}>
                {appearance.customFileName || "已载入自定义 .vrm"}
              </span>
              <button
                type="button"
                className="sv2-msg-action is-error"
                onClick={() => void handleClearCustom()}
                aria-label="移除自定义模型"
              >
                <Trash2 size={12} />
              </button>
            </div>
          ) : (
            <span className="sv2-customizer-hint">支持 VRoid Studio 导出的标准 .vrm</span>
          )}
        </div>
        {uploadErr ? (
          <div className="sv2-alert is-error" role="alert" style={{ marginTop: 8 }}>
            <span>{uploadErr}</span>
          </div>
        ) : null}
      </div>
    </div>
  );
}
