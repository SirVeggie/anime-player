import { createRoot } from "react-dom/client";
import { App } from "./App";
import "./styles.css";

// No StrictMode: its double-run effects would post "ready" to native twice.
createRoot(document.getElementById("root")!).render(<App />);
