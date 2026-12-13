import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";

const appWindow = getCurrentWindow();
export const linux = navigator.platform.startsWith("Linux");

export function isFullscreen() {
  return linux ? invoke<boolean>("desktop_fullscreen") : appWindow.isFullscreen();
}

export async function setFullscreen(enabled: boolean) {
  if (linux) await invoke("desktop_fullscreen", { enabled });
  else await appWindow.setFullscreen(enabled);
}

export type WindowLayout = { maximized: boolean; floating: boolean };

/** Hyprland's maximize and float state for the title bar; null when not on Hyprland. */
export function windowLayout(action?: "maximize" | "float") {
  return invoke<WindowLayout | null>("desktop_window_layout", { action });
}

export function watchMonitorScale() {
  if (!linux) return;
  let timer = 0;
  const refresh = (initial = false) => {
    void invoke("refresh_monitor_scale", { initial }).catch(console.warn);
  };
  const schedule = () => {
    clearTimeout(timer);
    timer = window.setTimeout(refresh, 100);
  };
  refresh(true);
  window.addEventListener("resize", schedule);
  window.addEventListener("focus", schedule);
  void appWindow.onMoved(schedule);
}

let compositorDrag = false;

export function watchDragRegion() {
  if (!linux) return;
  let desired = false;
  let pending = false;
  // Serialize hover transitions so a late reply cannot arm dragging on a button.
  const update = async (enabled: boolean) => {
    if (desired === enabled) return;
    desired = enabled;
    if (pending) return;
    pending = true;
    do {
      enabled = desired;
      compositorDrag = await invoke<boolean>("set_drag_region", { enabled }).catch(() => false);
    } while (desired !== enabled);
    pending = false;
  };
  const hover = (event: PointerEvent) => {
    const target = event.target;
    void update(target instanceof Element && !!target.closest(".player-canvas, .window-titlebar") &&
      !target.closest(".window-controls"));
  };
  document.addEventListener("pointerover", hover, true);
  document.addEventListener("pointermove", hover, true);
  document.documentElement.addEventListener("pointerleave", () => void update(false));
  window.addEventListener("blur", () => void update(false));
}

export function beginWindowDrag(e: React.MouseEvent) {
  if (e.button === 0 && !compositorDrag) void appWindow.startDragging().catch(console.warn);
}
