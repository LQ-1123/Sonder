"use client";
import { useEffect, useRef } from "react";
import { adEvent } from "./accountClient";
import { impressionAlreadyReported, markImpressionReported } from "./adEvents";

export function observeAdImpression(node: Element, report: () => Promise<void>) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let visible = false;
  let pending = false;
  let done = false;
  const cancel = () => { clearTimeout(timer); timer = undefined; };
  const update = () => {
    cancel();
    if (!visible || document.hidden || pending || done) return;
    timer = setTimeout(() => {
      pending = true;
      void report().then(() => { done = true; }).catch(() => undefined).finally(() => { pending = false; if (!done) update(); });
    }, 1000);
  };
  const observer = new IntersectionObserver(entries => {
    const entry = entries[0];
    visible = Boolean(entry?.isIntersecting && entry.intersectionRatio >= .5);
    update();
  }, { threshold: [0, .5, 1] });
  observer.observe(node);
  document.addEventListener("visibilitychange", update);
  return () => { done = true; cancel(); observer.disconnect(); document.removeEventListener("visibilitychange", update); };
}

export function useAdImpression(deliveryId?: string, hidden = false) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!deliveryId || hidden || impressionAlreadyReported(deliveryId) || !ref.current || typeof IntersectionObserver === "undefined") return;
    return observeAdImpression(ref.current, async () => {
      if (impressionAlreadyReported(deliveryId)) return;
      const result = await adEvent(deliveryId, "impression", { visible_ms: 1000 });
      if (!result.ok) throw new Error("impression-retry");
      markImpressionReported(deliveryId);
    });
  }, [deliveryId, hidden]);
  return ref;
}
