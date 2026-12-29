"use client";

import React, { useMemo, useState } from "react";
import { CheckCircle2, Circle, Plus, Trash2 } from "lucide-react";

import { expressionApi } from "./api";
import type { ExpressionItem, PracticeSummary } from "./types";

interface ExpressionsPanelProps {
  expressions: ExpressionItem[];
  onChange: (next: ExpressionItem[]) => void;
  practiceSummary?: PracticeSummary | null;
}

export function ExpressionsPanel({
  expressions,
  onChange,
  practiceSummary = null,
}: ExpressionsPanelProps) {
  const [filter, setFilter] = useState<"all" | "learning" | "mastered">("all");
  const [better, setBetter] = useState("");
  const [why, setWhy] = useState("");
  const [adding, setAdding] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState("");

  const filtered = useMemo(() => {
    if (filter === "all") return expressions;
    return expressions.filter((e) => e.status === filter);
  }, [expressions, filter]);

  const handleAdd = async (e: React.FormEvent) => {
    e.preventDefault();
    const clean = better.trim();
    if (!clean || adding) return;
    setAdding(true);
    setError("");
    try {
      const created = await expressionApi.add(clean, "", why.trim());
      onChange([created, ...expressions]);
      setBetter("");
      setWhy("");
    } catch (err) {
      setError(err instanceof Error ? err.message : "添加表达失败，请重试");
    } finally {
      setAdding(false);
    }
  };

  const handleToggle = async (item: ExpressionItem) => {
    if (busyId) return;
    setBusyId(item.id);
    setError("");
    try {
      const updated = await expressionApi.toggleMastered(item);
      onChange(expressions.map((e) => (e.id === item.id ? updated : e)));
    } catch (err) {
      setError(err instanceof Error ? err.message : "更新状态失败");
    } finally {
      setBusyId(null);
    }
  };

  const handleDelete = async (id: string) => {
    if (busyId) return;
    setBusyId(id);
    setError("");
    try {
      await expressionApi.remove(id);
      onChange(expressions.filter((e) => e.id !== id));
    } catch (err) {
      setError(err instanceof Error ? err.message : "删除失败");
    } finally {
      setBusyId(null);
    }
  };

  const learningCount = expressions.filter((e) => e.status === "learning").length;
  const masteredCount = expressions.filter((e) => e.status === "mastered").length;

  return (
    <section aria-label="表达本">
      <div className="sv2-panel-head">
        <div>
          <h2>表达本</h2>
          <p className="sv2-panel-desc">
            在练 {learningCount} 条 · 已掌握 {masteredCount} 条。聊天中点「润色」可一键收进这里。
          </p>
        </div>
      </div>

      {practiceSummary ? (
        <div className="sv2-alert is-info" style={{ marginBottom: 12, fontSize: 12 }}>
          <span>
            近 {practiceSummary.windowDays} 天：开口{" "}
            <strong>{practiceSummary.voiceMinutes}</strong> 分钟 · 文字{" "}
            <strong>{practiceSummary.textMessages}</strong> 条 · 练习量{" "}
            <strong>{practiceSummary.practiceUnits}</strong> · 新增表达{" "}
            <strong>{practiceSummary.expressionsSaved7d}</strong> 条
          </span>
        </div>
      ) : null}

      <div className="sv2-filter-row" role="tablist" aria-label="表达状态筛选">
        <button
          type="button"
          role="tab"
          aria-selected={filter === "all"}
          className={`sv2-filter-pill ${filter === "all" ? "is-active" : ""}`}
          onClick={() => setFilter("all")}
        >
          全部
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={filter === "learning"}
          className={`sv2-filter-pill ${filter === "learning" ? "is-active" : ""}`}
          onClick={() => setFilter("learning")}
        >
          在练
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={filter === "mastered"}
          className={`sv2-filter-pill ${filter === "mastered" ? "is-active" : ""}`}
          onClick={() => setFilter("mastered")}
        >
          已掌握
        </button>
      </div>

      <form className="sv2-inline-form" onSubmit={(e) => void handleAdd(e)}>
        <div className="sv2-inline-form-row">
          <input
            aria-label="新增地道表达"
            value={better}
            onChange={(e) => setBetter(e.target.value)}
            placeholder="记一句好用的地道表达…"
            maxLength={180}
            style={{ flex: 1, minWidth: 0 }}
          />
          <button
            type="submit"
            className="sv2-btn sv2-btn-primary sv2-btn-sm"
            disabled={adding || !better.trim()}
          >
            <Plus size={14} /> 收录
          </button>
        </div>
        <input
          aria-label="用法备注（可选）"
          value={why}
          onChange={(e) => setWhy(e.target.value)}
          placeholder="场景或中文解释（选填）"
          maxLength={180}
        />
      </form>

      {error ? (
        <div className="sv2-alert is-error" role="alert" style={{ marginBottom: 10 }}>
          <span>{error}</span>
        </div>
      ) : null}

      {filtered.length === 0 ? (
        <div className="sv2-empty-note">
          {expressions.length === 0
            ? "表达本还是空的。发几句外语后点「润色」，把好用的地道说法收进来。"
            : "当前筛选条件下没有表达。"}
        </div>
      ) : (
        <div className="sv2-list">
          {filtered.map((item) => {
            const mastered = item.status === "mastered";
            return (
              <article key={item.id} className="sv2-list-item">
                <div className="sv2-item-top">
                  <span className="sv2-cat-tag">{mastered ? "已掌握" : "在练"}</span>
                  <div className="sv2-item-actions">
                    <button
                      type="button"
                      className={`sv2-msg-action ${mastered ? "is-active" : ""}`}
                      disabled={busyId === item.id}
                      onClick={() => void handleToggle(item)}
                    >
                      {mastered ? <CheckCircle2 size={13} /> : <Circle size={13} />}
                      {mastered ? "已掌握" : "标记掌握"}
                    </button>
                    <button
                      type="button"
                      className="sv2-msg-action is-error"
                      disabled={busyId === item.id}
                      onClick={() => void handleDelete(item.id)}
                      aria-label={`删除表达：${item.better}`}
                    >
                      <Trash2 size={12} />
                    </button>
                  </div>
                </div>
                <p className="sv2-item-content" style={{ fontWeight: 500 }}>
                  {item.better}
                </p>
                {item.original ? <p className="sv2-item-original">{item.original}</p> : null}
                {item.why ? <p className="sv2-item-sub">{item.why}</p> : null}
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
}
