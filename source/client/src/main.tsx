import { spaceQueryClient } from "@hatch/space-sdk/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { Component, StrictMode, type ErrorInfo, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import "./theme.css";

const rootEl = document.querySelector<HTMLElement>("[data-generated-space-root]");
if (!rootEl) {
  throw new Error("missing generated space root element");
}

// 错误兜底(v78 加,v79 保留):渲染抛错显示大白话提示和
// 重新加载,错误原文小字留着截图定位。v79 已局部回退到
// v75 聊天渲染管线修 #185 死循环,这是兜底不是修复本身。
class RootBoundary extends Component<
  { children: ReactNode },
  { error: Error | null }
> {
  override state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  override componentDidCatch(error: Error, info: ErrorInfo) {
    console.error("页面出错", error, info.componentStack);
  }

  override render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    return (
      <div
        style={{
          position: "fixed",
          inset: 0,
          display: "flex",
          flexDirection: "column",
          alignItems: "center",
          justifyContent: "center",
          gap: 12,
          padding: 24,
          background: "var(--bg)",
          color: "var(--text)",
          textAlign: "center",
        }}
      >
        <p style={{ fontSize: 17, fontWeight: 600, margin: 0 }}>页面出错了</p>
        <p style={{ fontSize: 14, color: "var(--dim)", margin: 0 }}>
          点重新加载试试，还不行截图发给小助手。
        </p>
        <button
          type="button"
          onClick={() => window.location.reload()}
          style={{
            marginTop: 8,
            border: 0,
            borderRadius: 999,
            padding: "10px 28px",
            fontSize: 15,
            fontWeight: 600,
            color: "#fff",
            background: "var(--accent)",
          }}
        >
          重新加载
        </button>
        <p
          style={{
            fontSize: 11,
            color: "var(--faint)",
            margin: 0,
            maxWidth: 420,
            wordBreak: "break-all",
          }}
        >
          v79 · {error.message}
        </p>
      </div>
    );
  }
}

// If you edit this file: keep `<QueryClientProvider client={spaceQueryClient}>`
// wrapping the app (every space shares the SDK's QueryClient), and keep
// BOTH the `hatch-space-root` class AND the `data-hatch-space-root`
// attribute on the outer div. The SDK styles select on
// `.hatch-space-root[data-hatch-space-root]` to apply mobile safe-area
// insets (notches, gesture bars, etc.), correct viewport sizing, and the
// hosting header/chrome offsets — dropping either breaks layout silently.
createRoot(rootEl).render(
  <StrictMode>
    <QueryClientProvider client={spaceQueryClient}>
      <div className="hatch-space-root" data-hatch-space-root>
        <RootBoundary>
          <App />
        </RootBoundary>
      </div>
    </QueryClientProvider>
  </StrictMode>,
);
