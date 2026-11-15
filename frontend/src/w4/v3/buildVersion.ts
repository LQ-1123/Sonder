/** Report the installed Android build or the metadata embedded in this web build. */
export function clientBuildVersion(): string {
  if (typeof window !== "undefined" && window.SpeakEasyNative) {
    try {
      const value = JSON.parse(window.SpeakEasyNative.getAppVersion?.() || "null") as { versionName?: string; versionCode?: number } | null;
      if (value?.versionName) return `${value.versionName}${value.versionCode === undefined ? "" : ` (${value.versionCode})`}`;
    } catch { /* An older native bridge cannot report its installed version. */ }
    return "当前安装包未提供版本信息";
  }
  return process.env.NEXT_PUBLIC_WEB_BUILD_ID ? `Web · ${process.env.NEXT_PUBLIC_WEB_BUILD_ID}` : "Web · 本地开发";
}
