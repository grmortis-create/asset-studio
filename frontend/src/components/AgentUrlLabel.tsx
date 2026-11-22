import { useEffect, useState } from "react";
import { api } from "../api/client";
import { pollWhileVisible } from "./ui";

/** The text on a pane's localhost button: the address the agent last gave in this chat, while
 *  its server answers; else the last address the button opened; else "localhost".
 *
 *  The button and the label agree because the backend makes the same choice when it is pressed
 *  (POST /api/workspace/open-browser with project_id). Polled, not pushed: one short read of the
 *  chat's tail every 15 s, and only while the window is visible. */
export function useAgentUrl(projectId: string): string {
  const [url, setUrl] = useState("");
  useEffect(() => {
    if (!projectId) { setUrl(""); return; }
    let alive = true;
    const stop = pollWhileVisible(() => api.wsAgentUrl(projectId)
      .then((r) => { if (alive) setUrl(r.url || ""); })
      .catch(() => { /* an older backend: keep the old label */ }), 15000);
    return () => { alive = false; stop(); };
  }, [projectId]);
  return url;
}

export function AgentUrlLabel({ projectId, served }: { projectId: string; served: string }) {
  const agent = useAgentUrl(projectId);
  const shown = agent || served;
  return (
    <span title={agent ? `The address the agent gave last: ${agent}` : served ? `Last opened: ${served}` : undefined}>
      {shown ? shown.replace(/^https?:\/\//, "").replace(/\/$/, "") : "localhost"}
    </span>
  );
}
