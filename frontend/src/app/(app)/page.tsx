"use client";

/**
 * 首页入口：Sonder v2 单一 AI 外国笔友工作台（取代旧版微信风 w4）。
 *
 * 使用 dynamic(ssr:false) 仅客户端挂载，确保静态导出与浏览器会话/主题状态一致。
 * 旧版 w4 保留在 /w4 隔离观察，/admin 管理台不受影响。
 */

import dynamic from "next/dynamic";

const App = dynamic(() => import("@/sonder-v2/App").then((m) => m.App), {
  ssr: false,
  loading: () => null,
});

export default function Page() {
  return <App />;
}
