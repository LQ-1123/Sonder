import { clientApi, nativeBridge } from "./clientApi";

/** Version/permission only; no UA fingerprint, token, push registration ID or content. */
export function startDeviceTelemetry(): () => void {
  let stopped = false;
  let sending = false;
  let last = "";
  let deviceId = crypto.randomUUID();
  try {
    deviceId = localStorage.getItem("speakeasy.telemetry.installation") || deviceId;
    localStorage.setItem("speakeasy.telemetry.installation", deviceId);
  } catch { /* Session-only identity when storage is unavailable. */ }
  const send = async () => {
    if (stopped || sending || document.visibilityState !== "visible") return;
    const bridge = nativeBridge();
    let app_version = "unknown";
    let notification_permission = "unknown";
    try {
      const version = JSON.parse(bridge?.getAppVersion?.() || "null") as { versionName?: string } | null;
      if (version?.versionName) app_version = version.versionName;
    } catch { /* Old native versions do not expose build details. */ }
    try {
      const status = JSON.parse(bridge?.getNotificationStatus?.() || "null") as { permission?: string; enabled?: boolean } | null;
      if (status?.permission === "granted" || status?.permission === "denied") {
        notification_permission = status.enabled === false ? "denied" : status.permission;
      } else if (!bridge && typeof Notification !== "undefined") notification_permission = Notification.permission;
    } catch { /* Unknown remains explicit. */ }
    const value = { device_id: deviceId, platform: bridge ? "android" : "web", app_version, notification_permission };
    const signature = JSON.stringify(value);
    if (signature === last) return;
    sending = true;
    try { await clientApi.telemetry(value); if (!stopped) last = signature; } catch { /* Try again on next foreground event. */ }
    finally { sending = false; }
  };
  const update = () => { void send(); };
  document.addEventListener("visibilitychange", update);
  window.addEventListener("focus", update);
  window.addEventListener("speakeasy:native", update);
  void send();
  return () => {
    stopped = true;
    document.removeEventListener("visibilitychange", update);
    window.removeEventListener("focus", update);
    window.removeEventListener("speakeasy:native", update);
  };
}

/** One server-timed session per mounted feed; hidden/background time never qualifies. */
export function trackFeedReading(): () => void {
  const id = crypto.randomUUID();
  let active = false;
  let stopped = false;
  let chain = Promise.resolve();
  const submit = (value: boolean) => {
    chain = chain.then(async () => {
      await clientApi.reading(id, value);
    }).catch(() => undefined);
  };
  const tick = () => {
    if (stopped) return;
    const visible = document.visibilityState === "visible" && document.hasFocus();
    if (visible || active) submit(visible);
    active = visible;
  };
  const timer = window.setInterval(tick, 10_000);
  document.addEventListener("visibilitychange", tick);
  window.addEventListener("focus", tick);
  window.addEventListener("blur", tick);
  tick();
  return () => {
    stopped = true;
    window.clearInterval(timer);
    document.removeEventListener("visibilitychange", tick);
    window.removeEventListener("focus", tick);
    window.removeEventListener("blur", tick);
    if (active) submit(false);
  };
}
