/** Invalidation only: never copy account/private data between browser tabs. */
export const SOCIAL_CHANGE_KEY = "sonder.social.changed.v1";
const EVENT = "speakeasy:refresh";
let revision = 0;

export function publishSocialChange(): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new Event(EVENT));
  try {
    window.localStorage.setItem(SOCIAL_CHANGE_KEY, `${Date.now()}:${++revision}:${Math.random()}`);
  } catch { /* Focus/visibility still reconciles browsers with disabled storage. */ }
}

export function subscribeSocialChanges(refresh: () => void): () => void {
  const onStorage = (event: StorageEvent) => {
    if (event.key === SOCIAL_CHANGE_KEY || event.key === null) refresh();
  };
  const onVisible = () => { if (document.visibilityState === "visible") refresh(); };
  window.addEventListener(EVENT, refresh);
  window.addEventListener("storage", onStorage);
  window.addEventListener("focus", refresh);
  document.addEventListener("visibilitychange", onVisible);
  return () => {
    window.removeEventListener(EVENT, refresh);
    window.removeEventListener("storage", onStorage);
    window.removeEventListener("focus", refresh);
    document.removeEventListener("visibilitychange", onVisible);
  };
}
