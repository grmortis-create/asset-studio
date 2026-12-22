import React from "react";

/* Without this, one error while drawing removes the whole page and leaves a black window. */
export class ErrorBoundary extends React.Component<{ children: React.ReactNode }, { error: Error | null }> {
  state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: unknown) {
    return { error: error instanceof Error ? error : new Error(String(error)) };
  }

  componentDidCatch(error: unknown, info: React.ErrorInfo) {
    console.error("The page stopped:", error, info.componentStack);
  }

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    return (
      <div role="alert" style={{ minHeight: "100vh", display: "grid", placeItems: "center", padding: 32, background: "#0b0d12", color: "#e6e9f0", fontFamily: "'Segoe UI', system-ui, sans-serif" }}>
        <div style={{ maxWidth: 640 }}>
          <h1 style={{ fontSize: 20, fontWeight: 600, margin: 0 }}>This page stopped because of an error</h1>
          <p style={{ color: "#8b93a7", margin: "10px 0 16px" }}>Your chats and agents continue in the backend. Reload to open the page again.</p>
          <pre style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere", fontSize: 12, padding: 12, borderRadius: 8, background: "#141824", maxHeight: 220, overflow: "auto" }}>{error.message}</pre>
          <button onClick={() => window.location.reload()} style={{ marginTop: 16, padding: "8px 16px", borderRadius: 8, border: "1px solid #2b3245", background: "#1b2133", color: "inherit", cursor: "pointer" }}>Reload</button>
        </div>
      </div>
    );
  }
}
