import { watchDragRegion, watchMonitorScale } from "./desktop";
import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import { installFrontendDiagnostics } from "./diagnosticLog";

installFrontendDiagnostics();
watchMonitorScale();
watchDragRegion();

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
