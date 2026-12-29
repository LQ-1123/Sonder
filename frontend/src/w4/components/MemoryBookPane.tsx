"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { Check, Pencil, Plus, RefreshCw, Trash2, X } from "lucide-react";

import { useApp } from "../store";
import { Icon } from "../ui";
import { clientApi, type MemoryCategory, type MemoryItem } from "../v3/clientApi";
import "../styles/memoryBook.css";

export const MEMORY_CATEGORY_LABELS: Record<MemoryCategory, string> = {
  profile: "基本情况",
  interest: "兴趣爱好",
  recent_event: "近期动态",
  episode: "共同经历",
  open_loop: "待跟进事项",
  weakness: "语言练习",
};

const SLOT_LABELS: Record<string, string> = {
  "profile:nickname": "称呼",
  "profile:city": "城市",
  "profile:major_or_job": "职业 / 专业",
  "profile:routine": "生活习惯",
};

const FILTER_TABS: Array<{ key: "all" | MemoryCategory; label: string }> = [
  { key: "all", label: "全部" },
  { key: "profile", label: "基本情况" },
  { key: "interest", label: "兴趣爱好" },
  { key: "recent_event", label: "近期动态" },
  { key: "episode", label: "共同经历" },
  { key: "open_loop", label: "待跟进事项" },
  { key: "weakness", label: "语言练习" },
];

export function MemoryBookPane({ onBack }: { onBack?: () => void }) {
  const showToast = useApp((state) => state.showToast);
  const reloadAll = useApp((state) => state.reloadAll);
  const penpalFriendId = useApp((state) => state.penpal?.friendId ?? "");

  const [items, setItems] = useState<MemoryItem[]>([]);
  const [friendName, setFriendName] = useState("");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [filter, setFilter] = useState<"all" | MemoryCategory>("all");

  const [newCategory, setNewCategory] = useState<MemoryCategory>("interest");
  const [newContent, setNewContent] = useState("");
  const [adding, setAdding] = useState(false);

  const [editingId, setEditingId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState("");
  const [busyId, setBusyId] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const res = await clientApi.listMemories?.(penpalFriendId || undefined);
      if (res) {
        setItems(res.items ?? []);
        setFriendName(res.friend_name || "");
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "无法读取记忆本");
    } finally {
      setLoading(false);
    }
  }, [penpalFriendId]);

  useEffect(() => {
    void load();
  }, [load]);

  const visibleItems = useMemo(
    () => (filter === "all" ? items : items.filter((item) => item.category === filter)),
    [items, filter],
  );

  const handleAdd = async (e: React.FormEvent) => {
    e.preventDefault();
    const text = newContent.trim();
    if (!text) return;
    setAdding(true);
    try {
      const res = await clientApi.createMemory({
        friend_id: penpalFriendId || undefined,
        category: newCategory,
        content: text,
      });
      if (res?.item) {
        setItems((prev) => [res.item, ...prev.filter((x) => x.id !== res.item.id)]);
        setNewContent("");
        showToast("已添加到记忆本", "success");
        void reloadAll();
      }
    } catch (cause) {
      showToast(cause instanceof Error ? cause.message : "添加失败", "error");
    } finally {
      setAdding(false);
    }
  };

  const handleSaveEdit = async (item: MemoryItem) => {
    const text = editDraft.trim();
    if (!text) {
      showToast("内容不能为空", "error");
      return;
    }
    setBusyId(item.id);
    try {
      const res = await clientApi.updateMemory(item.id, { content: text });
      if (res?.item) {
        setItems((prev) => prev.map((x) => (x.id === item.id ? res.item : x)));
        setEditingId(null);
        setEditDraft("");
        showToast("已更新，后续对话将以你的修改为准", "success");
        void reloadAll();
      }
    } catch (cause) {
      showToast(cause instanceof Error ? cause.message : "修改失败", "error");
    } finally {
      setBusyId(null);
    }
  };

  const handleDelete = async (item: MemoryItem) => {
    setBusyId(item.id);
    try {
      await clientApi.deleteMemory(item.id);
      setItems((prev) => prev.filter((x) => x.id !== item.id));
      if (editingId === item.id) setEditingId(null);
      showToast("已删除，笔友后续不会再提起这条内容", "success");
      void reloadAll();
    } catch (cause) {
      showToast(cause instanceof Error ? cause.message : "删除失败", "error");
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="w4-main" data-memory-book="1">
      <div className="w4-head se-pane-head">
        {onBack ? (
          <button className="w4-icon-btn" onClick={onBack} aria-label="返回">
            <Icon strokeWidth={2}>
              <path d="M15 5l-7 7 7 7" />
            </Icon>
          </button>
        ) : null}
        <div className="w4-head-main">
          <div className="w4-head-title">TA 眼里的你</div>
          {friendName ? <div className="w4-head-sub">{friendName} 记下的关于你的事</div> : null}
        </div>
        <button
          className="w4-icon-btn"
          onClick={() => void load()}
          disabled={loading}
          aria-label="刷新记忆本"
          title="刷新"
        >
          <RefreshCw size={17} strokeWidth={1.8} />
        </button>
      </div>

      <div className="w4-scroll">
        <div className="se-mem-wrap">
          <p className="se-mem-intro">
            这里按条展示笔友在对话中记住的关于你的事。你可以随时修改记错的内容，或直接删除不想让 TA
            记住的信息——删除后不会保留原文，也不会再进入后续提示词。
          </p>

          <form className="se-mem-add" onSubmit={(e) => void handleAdd(e)}>
            <select
              className="se-mem-select"
              aria-label="记忆分类"
              value={newCategory}
              onChange={(e) => setNewCategory(e.target.value as MemoryCategory)}
            >
              {(Object.keys(MEMORY_CATEGORY_LABELS) as MemoryCategory[]).map((key) => (
                <option key={key} value={key}>
                  {MEMORY_CATEGORY_LABELS[key]}
                </option>
              ))}
            </select>
            <input
              className="se-mem-input"
              maxLength={200}
              value={newContent}
              placeholder="补充一条想让笔友记住的事（如：喜欢手冲咖啡、正在准备雅思）"
              onChange={(e) => setNewContent(e.target.value)}
            />
            <button
              type="submit"
              className="w4-btn is-primary"
              disabled={adding || !newContent.trim()}
            >
              <Plus size={14} />
              添加
            </button>
          </form>

          <div className="se-mem-tabs" role="tablist" aria-label="按分类筛选">
            {FILTER_TABS.map((tab) => (
              <button
                key={tab.key}
                type="button"
                role="tab"
                aria-selected={filter === tab.key}
                className={`se-mem-tab ${filter === tab.key ? "is-on" : ""}`}
                onClick={() => setFilter(tab.key)}
              >
                {tab.label}
              </button>
            ))}
          </div>

          {error ? (
            <div className="se-mem-empty" role="alert">
              {error}
            </div>
          ) : loading ? (
            <div className="se-mem-empty" role="status">
              正在读取记忆本…
            </div>
          ) : visibleItems.length === 0 ? (
            <div className="se-mem-empty">
              {items.length === 0
                ? "笔友还没有记下关于你的具体内容，聊几句后这里会自动出现。"
                : "当前分类下暂无记忆条目。"}
            </div>
          ) : (
            <div className="se-mem-list">
              {visibleItems.map((item) => {
                const isEditing = editingId === item.id;
                const isBusy = busyId === item.id;
                const catLabel =
                  SLOT_LABELS[item.slot_key] ||
                  MEMORY_CATEGORY_LABELS[item.category] ||
                  item.category;

                return (
                  <article key={item.id} className="se-mem-item">
                    <div className="se-mem-item-top">
                      <div className="se-mem-badges">
                        <span className="se-mem-tag">{catLabel}</span>
                        <span className="se-mem-source">
                          {item.user_edited || item.source === "user" ? "已手动修改" : "自动记住"}
                        </span>
                      </div>
                      {!isEditing ? (
                        <div className="se-mem-actions">
                          <button
                            type="button"
                            className="w4-mini-btn"
                            disabled={isBusy}
                            onClick={() => {
                              setEditingId(item.id);
                              setEditDraft(item.content);
                            }}
                          >
                            <Pencil size={12} />
                            修改
                          </button>
                          <button
                            type="button"
                            className="w4-mini-btn is-retry"
                            disabled={isBusy}
                            onClick={() => void handleDelete(item)}
                          >
                            <Trash2 size={12} />
                            删除
                          </button>
                        </div>
                      ) : null}
                    </div>

                    {isEditing ? (
                      <div className="se-mem-edit-row">
                        <input
                          className="se-mem-input"
                          maxLength={200}
                          value={editDraft}
                          onChange={(e) => setEditDraft(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter") {
                              e.preventDefault();
                              void handleSaveEdit(item);
                            } else if (e.key === "Escape") {
                              setEditingId(null);
                            }
                          }}
                        />
                        <button
                          type="button"
                          className="w4-btn is-primary"
                          disabled={isBusy}
                          onClick={() => void handleSaveEdit(item)}
                        >
                          <Check size={14} />
                          保存
                        </button>
                        <button
                          type="button"
                          className="w4-btn"
                          disabled={isBusy}
                          onClick={() => setEditingId(null)}
                        >
                          <X size={14} />
                          取消
                        </button>
                      </div>
                    ) : (
                      <p className="se-mem-content">{item.content}</p>
                    )}
                  </article>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
