import React from "react";
import ReactDOM from "react-dom/client";
import "@google/model-viewer";
import App from "./App";
import "./index.css";
import { connectWS } from "./api/ws";
import { initSkin, initTheme } from "./theme";

initTheme();
initSkin();
connectWS();

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
