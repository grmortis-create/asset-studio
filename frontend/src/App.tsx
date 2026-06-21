import { useEffect } from "react";
import ClaudeLoginModal from "./components/ClaudeLoginModal";
import StatusBar from "./components/StatusBar";
import Toasts from "./components/Toasts";
import TopNav from "./components/TopNav";
import UpdateBanner from "./components/UpdateBanner";
import { cls } from "./components/ui";
import { tabFromPath, useStore } from "./store/useStore";
import { Gauge } from "lucide-react";

import Dashboard from "./pages/Dashboard";
import MissionControl from "./pages/MissionControl";
import Workspace from "./pages/Workspace";
import Workflows from "./pages/Workflows";
import AskAI from "./pages/AskAI";
import ImageStudio from "./pages/ImageStudio";
import Studio2D from "./pages/Studio2D";
import Studio3D from "./pages/Studio3D";
import Texture from "./pages/Texture";
import Rig from "./pages/Rig";
import Pipeline from "./pages/Pipeline";
import Catalog from "./pages/Catalog";
import Jobs from "./pages/Jobs";
import Compare from "./pages/Compare";
import Servers from "./pages/Servers";
import Settings from "./pages/Settings";

const PAGES: Record<string, React.FC> = {
  dashboard: Dashboard,
  mission: MissionControl,
  workspace: Workspace,
  workflows: Workflows,
  chat: AskAI,
  image: ImageStudio,
  studio2d: Studio2D,
  studio3d: Studio3D,
  texture: Texture,
  rig: Rig,
  pipeline: Pipeline,
  catalog: Catalog,
  jobs: Jobs,
  compare: Compare,
  servers: Servers,
  settings: Settings,
};

export default function App() {
  const tab = useStore((s) => s.tab);
  const Page = PAGES[tab] || Dashboard;
  const showStatusBar = useStore((s) => s.showStatusBar);
  const setShowStatusBar = useStore((s) => s.setShowStatusBar);
  useEffect(() => {
    const onPop = () => useStore.setState({ tab: tabFromPath() });
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);
  const fullWidth = tab === "mission"; // canvas tab uses the whole window
  const fullBleed = tab === "workspace" || tab === "chat" || tab === "workflows"; // these manage their own full-window layout
  return (
    <div className="h-screen flex flex-col bg-bg text-text">
      <TopNav />
      <main className={cls("flex-1 min-h-0", fullBleed ? "overflow-hidden" : "overflow-y-auto")}>
        {fullBleed ? (
          <Page />
        ) : (
          <div className={fullWidth ? "px-3 py-4" : "max-w-[1500px] mx-auto p-4"}>
            <Page />
          </div>
        )}
      </main>
      {showStatusBar ? (
        <StatusBar />
      ) : (
        <button onClick={() => setShowStatusBar(true)} title="Show status bar (CPU / GPU / RAM)"
          className="fixed bottom-1.5 right-1.5 z-40 p-1.5 rounded-lg bg-panel border border-line text-muted hover:text-text shadow-card">
          <Gauge size={15} />
        </button>
      )}
      <UpdateBanner />
      <Toasts />
      <ClaudeLoginModal />
    </div>
  );
}
