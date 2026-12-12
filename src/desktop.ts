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
  const grab = {
    x: clientX / window.innerWidth,
    y: clientY / window.innerHeight,
  };
  let frame = 0;
  let dragging = false;
  const stop = () => {
    cancelAnimationFrame(frame);
    window.removeEventListener("mousemove", move);
    window.removeEventListener("mouseup", stop);
    window.removeEventListener("blur", stop);
  };
  const move = (event: MouseEvent) => {
    if (!(event.buttons & 1)) return stop();
    const distance = Math.hypot(event.clientX - clientX, event.clientY - clientY);
    if (frame || distance < (dragging ? 1 : 4)) return;
    dragging = true;
    frame = requestAnimationFrame(() => {
      frame = 0;
      void invoke<boolean>("desktop_drag", grab).then((active) => {
        if (!active) stop();
      }).catch((error) => {
        stop();
        console.warn(error);
      });
    });
  };
  window.addEventListener("mousemove", move);
  window.addEventListener("mouseup", stop);
  window.addEventListener("blur", stop);
}
