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

// Delay the compositor grab until a real drag so it cannot consume a double click.
export function beginWindowDrag(e: React.MouseEvent) {
  if (e.button !== 0) return;
  const { clientX, clientY } = e;
  const stop = () => {
    window.removeEventListener("mousemove", move);
    window.removeEventListener("mouseup", stop);
    window.removeEventListener("blur", stop);
  };
  const move = (event: MouseEvent) => {
    if (!(event.buttons & 1)) return stop();
    if (Math.hypot(event.clientX - clientX, event.clientY - clientY) < 4) return;
    stop();
    void invoke("desktop_drag").catch(console.warn);
  };
  window.addEventListener("mousemove", move);
  window.addEventListener("mouseup", stop);
  window.addEventListener("blur", stop);
}
