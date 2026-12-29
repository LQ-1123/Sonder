"use client";

import React, { useSyncExternalStore } from "react";

const PORTRAIT_PREFIX = "sv2.vrm.portrait.v1.";
const memoryCache = new Map<string, string>();
const listeners = new Set<() => void>();

function emit(): void {
  for (const fn of listeners) {
    try {
      fn();
    } catch {
      /* ignore subscriber errors */
    }
  }
}

export function getVrmPortrait(key: string): string | null {
  const k = key || "draft";
  const inMem = memoryCache.get(k);
  if (inMem) return inMem;
  if (typeof window === "undefined") return null;
  try {
    const stored = window.localStorage.getItem(`${PORTRAIT_PREFIX}${k}`);
    if (stored && stored.startsWith("data:image/")) {
      memoryCache.set(k, stored);
      return stored;
    }
  } catch {
    /* ignore storage errors */
  }
  return null;
}

export function setVrmPortrait(key: string, dataUrl: string): void {
  const k = key || "draft";
  if (!dataUrl || !dataUrl.startsWith("data:image/")) return;
  memoryCache.set(k, dataUrl);
  if (typeof window !== "undefined") {
    try {
      window.localStorage.setItem(`${PORTRAIT_PREFIX}${k}`, dataUrl);
    } catch {
      /* ignore quota limits; memory cache still works */
    }
  }
  emit();
}

export function promoteDraftPortrait(friendId: string): void {
  const draftUrl = getVrmPortrait("draft");
  if (draftUrl && friendId) {
    setVrmPortrait(friendId, draftUrl);
  }
}

export function subscribeVrmPortrait(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

interface VrmPortraitBadgeProps {
  storageKey: string;
  name: string;
  size?: number;
  className?: string;
}

/**
 * Renders the live-captured 3D VRM headshot for this penpal.
 * Falls back only to a minimal typographic monogram crest before first capture (zero 2D cartoon avatars).
 */
export function VrmPortraitBadge({
  storageKey,
  name,
  size = 44,
  className = "",
}: VrmPortraitBadgeProps) {
  const src = useSyncExternalStore(
    subscribeVrmPortrait,
    () => getVrmPortrait(storageKey),
    () => null,
  );
  const initial = (name || "S").trim().slice(0, 1).toUpperCase();

  if (src) {
    return (
      <img
        className={`sv2-portrait-badge ${className}`.trim()}
        src={src}
        alt={`${name} 3D 肖像`}
        width={size}
        height={size}
        style={{ width: size, height: size }}
      />
    );
  }

  return (
    <span
      className={`sv2-portrait-monogram ${className}`.trim()}
      aria-label={`${name} 肖像`}
      style={{ width: size, height: size, fontSize: Math.max(13, Math.round(size * 0.4)) }}
    >
      {initial}
    </span>
  );
}
