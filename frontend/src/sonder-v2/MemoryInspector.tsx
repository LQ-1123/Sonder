"use client";

import React, { useCallback, useEffect, useMemo, useState } from "react";
import { Check, Pencil, Plus, RefreshCw, Trash2, X } from "lucide-react";

import { memoryApi } from "./api";
import {
  MEMORY_CATEGORIES,
  MEMORY_CATEGORY_LABEL,
  type MemoryCategory,
  type MemoryItem,
} from "./types";

interface MemoryInspectorProps {
  friendId: string;
  friendName: string;
  refreshTick: number;
  onCountChange?: (count: number) => void;
  /** Optional fixture data for deterministic SSR / unit tests */
  initialItems?: MemoryItem[];
  initialTombstoneCount?: number;
}

export function MemoryInspector({
  friendId,
  friendName,
  refreshTick,
  onCountChange,
  initialItems,
  initialTombstoneCount = 0,
}: MemoryInspectorProps) {
  const [items, setItems] = useState<MemoryItem[]>(initialItems ?? []);
  const [tombstoneCount, setTombstoneCount] = useState<number>(initialTombstoneCount);
  const [loading, setLoading] = useState(!initialItems);
  const [error, setError] = useState("");
  const [filter, setFilter] = useState<MemoryCategory | "all">("all");

  const [newCategory, setNewCategory] = useState<MemoryCategory>("profile");
  const [newContent, setNewContent] = useState("");
  const [adding, setAdding] = useState(false);

  const [editingId, setEditingId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState("");
  const [savingId, setSavingId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  const loadMemories = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const res = await memoryApi.list(friendId);
      setItems(res.items ?? []);
      setTombstoneCount(Number(res.tombstone_count ?? 0));
      onCountChange?.((res.items ?? []).length);
    } catch (err) {
      setError(err instanceof Error ? err.message : "记忆本加载失败，请重试");
    } finally {
      setLoading(false);
    }
  }, [friendId, onCountChange]);

  useEffect(() => {
    if (initialItems) {
      onCountChange?.(initialItems.length);
      return;
    }
    void loadMemories();
  }, [loadMemories, refreshTick, initialItems, onCountChange]);

  const filteredItems = useMemo(() => {
    if (filter === "all") return items;
    return items.filter((item) => item.category === filter);
  }, [items, filter]);

  const handleAdd = async (e: React.FormEvent) => {
    e.preventDefault();
    const content = newContent.trim();
    if (!content || adding) return;
    setAdding(true);
    setError("");
    try {
      const res = await memoryApi.create({
        friend_id: friendId,
        category: newCategory,
        content,
      });
      const next = [res.item, ...items];
      setItems(next);
      onCountChange?.(next.length);
      setNewContent("");
    } catch (err) {
      setError(err instanceof Error ? err.message : "添加记忆失败，请重试");
    } finally {
      setAdding(false);
    }
  };

  const handleSaveEdit = async (itemId: string) => {
    const content = editDraft.trim();
    if (!content || savingId) return;
    setSavingId(itemId);
    setError("");
    try {
      const res = await memoryApi.update(itemId, { content });
      setItems((prev) => prev.map((it) => (it.id === itemId ? res.item : it)));
      setEditingId(null);
      setEditDraft("");
    } catch (err) {
      setError(err instanceof Error ? err.message : "保存修改失败，请重试");
    } finally {
      setSavingId(null);
    }
  };

  const handleDelete = async (itemId: string) => {
    if (deletingId) return;
    setDeletingId(itemId);
    setError("");
    try {
      await memoryApi.remove(itemId);
      const next = items.filter((it) => it.id !== itemId);
      setItems(next);
      setTombstoneCount((prev) => prev + 1);
      onCountChange?.(next.length);
      if (editingId === itemId) {
        setEditingId(null);
        setEditDraft("");
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "删除失败，请重试");
    } finally {
      setDeletingId(null);
    }
  };

  return (
    <section aria-label="TA 眼里的你">
      <div className="sv2-panel-head">
        <div>
          <h2>TA 眼里的你</h2>
          <p className="sv2-panel-desc">
            {friendName} 记住的关于你的细节。修改后以你为准，删除后会立即失效且不会再被写回。
          </p>
        </div>
        <button
          type="button"
          className="sv2-icon-btn"
          onClick={() => void loadMemories()}
          disabled={loading}
          aria-label="刷新记忆本"
          title="刷新"
        >
          <RefreshCw size={15} />
        </button>
      </div>

      <div className="sv2-filter-row" role="tablist" aria-label="记忆分类筛选">
        {MEMORY_CATEGORIES.map((cat) => (
          <button
            key={cat.key}
            type="button"
            role="tab"
            aria-selected={filter === cat.key}
            className={`sv2-filter-pill ${filter === cat.key ? "is-active" : ""}`}
            onClick={() => setFilter(cat.key)}
          >
            {cat.label}
          </button>
        ))}
      </div>

      <form className="sv2-inline-form" onSubmit={(e) => void handleAdd(e)}>
        <div className="sv2-inline-form-row">
          <select
            aria-label="记忆分类"
            value={newCategory}
            onChange={(e) => setNewCategory(e.target.value as MemoryCategory)}
            style={{ width: 108, flexShrink: 0 }}
          >
            {MEMORY_CATEGORIES.filter((c) => c.key !== "all").map((c) => (
              <option key={c.key} value={c.key}>
                {c.label}
              </option>
            ))}
          </select>
          <input
            aria-label="补充一条记忆"
            value={newContent}
            onChange={(e) => setNewContent(e.target.value)}
            placeholder="补充一条想让 TA 记住的事…"
            maxLength={180}
            style={{ flex: 1, minWidth: 0 }}
          />
          <button
            type="submit"
            className="sv2-btn sv2-btn-primary sv2-btn-sm"
            disabled={adding || !newContent.trim()}
            aria-label="添加记忆"
          >
            <Plus size={14} />
            添加
          </button>
        </div>
      </form>

      {error ? (
        <div className="sv2-alert is-error" role="alert" style={{ marginBottom: 10 }}>
          <span>{error}</span>
          <button type="button" onClick={() => setError("")} aria-label="关闭错误提示">
            <X size={14} />
          </button>
        </div>
      ) : null}

      {loading && items.length === 0 ? (
        <div className="sv2-empty-note">正在读取记忆本…</div>
      ) : filteredItems.length === 0 ? (
        <div className="sv2-empty-note">
          {items.length === 0
            ? "还没有记录。和笔友多聊几句后，TA 会自动提炼重要信息；你也可以直接在上方补充。"
            : "这个分类下暂时没有记忆条目。"}
        </div>
      ) : (
        <div className="sv2-list">
          {filteredItems.map((item) => {
            const isEditing = editingId === item.id;
            const sourceLabel = item.user_edited
              ? "已修改"
              : item.source === "user"
                ? "你补充"
                : "自动记住";
            return (
              <article key={item.id} className="sv2-list-item">
                <div className="sv2-item-top">
                  <div className="sv2-item-tags">
                    <span className="sv2-cat-tag">
                      {MEMORY_CATEGORY_LABEL[item.category] ?? item.category}
                    </span>
                    <span className={`sv2-src-tag ${item.user_edited ? "is-edited" : ""}`}>
                      {sourceLabel}
                    </span>
                  </div>
                  {!isEditing ? (
                    <div className="sv2-item-actions">
                      <button
                        type="button"
                        className="sv2-msg-action"
                        onClick={() => {
                          setEditingId(item.id);
                          setEditDraft(item.content);
                        }}
                        aria-label={`编辑记忆：${item.content}`}
                      >
                        <Pencil size={12} /> 编辑
                      </button>
                      <button
                        type="button"
                        className="sv2-msg-action is-error"
                        disabled={deletingId === item.id}
                        onClick={() => void handleDelete(item.id)}
                        aria-label={`删除记忆：${item.content}`}
                      >
                        <Trash2 size={12} /> 删除
                      </button>
                    </div>
                  ) : null}
                </div>

                {isEditing ? (
                  <div className="sv2-inline-form-row" style={{ marginTop: 4 }}>
                    <input
                      value={editDraft}
                      onChange={(e) => setEditDraft(e.target.value)}
                      maxLength={240}
                      style={{ flex: 1, minWidth: 0, padding: "6px 9px", fontSize: 13 }}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          e.preventDefault();
                          void handleSaveEdit(item.id);
                        } else if (e.key === "Escape") {
                          setEditingId(null);
                        }
                      }}
                    />
                    <button
                      type="button"
                      className="sv2-btn sv2-btn-primary sv2-btn-sm"
                      disabled={savingId === item.id || !editDraft.trim()}
                      onClick={() => void handleSaveEdit(item.id)}
                    >
                      <Check size={13} /> 保存
                    </button>
                    <button
                      type="button"
                      className="sv2-btn sv2-btn-ghost sv2-btn-sm"
                      onClick={() => setEditingId(null)}
                    >
                      取消
                    </button>
                  </div>
                ) : (
                  <p className="sv2-item-content">{item.content}</p>
                )}
              </article>
            );
          })}
        </div>
      )}

      {tombstoneCount > 0 ? (
        <p className="sv2-tombstone-note">
          已屏蔽 {tombstoneCount} 条你删除的记忆，后续对话与后台提炼不会再将它们写回。
        </p>
      ) : null}
    </section>
  );
}
