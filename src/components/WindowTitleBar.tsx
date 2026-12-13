import { beginWindowDrag, linux, windowLayout } from "../desktop";
import { useCallback, useEffect, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import appIconUrl from "../../src-tauri/icons/icon.png?url";

const appWindow = getCurrentWindow();

export function WindowTitleBar(props: { playerOpen: boolean; playerControlsChromeVisible: boolean }) {
  const { playerOpen, playerControlsChromeVisible } = props;
  const [maximized, setMaximized] = useState(false);
  // Null off Hyprland: the buttons then fall back to the native minimize/maximize.
  const [floating, setFloating] = useState<boolean | null>(null);

  const refreshMaximized = useCallback(async () => {
    try {
      const layout = linux ? await windowLayout() : null;
      if (layout) {
        setMaximized(layout.maximized);
        setFloating(layout.floating);
      } else {
        setFloating(null);
        setMaximized(await appWindow.isMaximized());
      }
    } catch {
      /* The title bar should never block the rest of the UI. */
    }
  }, []);

  useEffect(() => {
    void refreshMaximized();
    if (!linux) return;
    // Hyprland binds and gestures change the layout too; resizes follow every change.
    let timer = 0;
    const schedule = () => {
      clearTimeout(timer);
      timer = window.setTimeout(() => void refreshMaximized(), 100);
    };
    window.addEventListener("resize", schedule);
    window.addEventListener("focus", schedule);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("resize", schedule);
      window.removeEventListener("focus", schedule);
    };
  }, [refreshMaximized]);

  const toggleMaximized = useCallback(async () => {
    try {
      if (floating === null) await appWindow.toggleMaximize();
      else await windowLayout("maximize");
      await refreshMaximized();
    } catch {
      /* ignore */
    }
  }, [floating, refreshMaximized]);

  const toggleFloating = useCallback(async () => {
    try {
      await windowLayout("float");
      await refreshMaximized();
    } catch {
      /* ignore */
    }
  }, [refreshMaximized]);

  return (
    <header
      onMouseDown={linux ? (event) => {
        if ((event.target as Element).closest(".window-controls")) return;
        event.preventDefault();
        beginWindowDrag(event);
      } : undefined}
      className={`window-titlebar${playerOpen ? " window-titlebar--player" : ""}${
        playerOpen && playerControlsChromeVisible ? " window-titlebar--player-visible" : ""
      }`}
    >
      <div className="window-titlebar-title">
        <img className="window-titlebar-icon" src={appIconUrl} alt="" aria-hidden />
        <span>Anime Player</span>
      </div>
      <div className="window-controls">
        {floating === null ? (
          <button type="button" className="window-control" onClick={() => void appWindow.minimize()} aria-label="Minimize" tabIndex={-1}>
            <svg viewBox="0 0 12 12" aria-hidden>
              <path d="M2 6.5h8v1H2z" />
            </svg>
          </button>
        ) : (
          <button
            type="button"
            className="window-control"
            onClick={() => void toggleFloating()}
            aria-label={floating ? "Tile" : "Float"}
            title={floating ? "Tile" : "Float"}
            tabIndex={-1}
          >
            {floating ? (
              // Tiled: two panes side by side.
              <svg viewBox="0 0 12 12" aria-hidden>
                <path d="M1 2h4.5v8H1V2zm1 1v6h2.5V3H2zm4.5-1H11v8H6.5V2zm1 1v6H10V3H7.5z" />
              </svg>
            ) : (
              // Floating: a window lifted over another.
              <svg viewBox="0 0 12 12" aria-hidden>
                <path d="M1 5h1v5h5v1H1V5zm3-4h7v7H4V1zm1 1v5h5V2H5z" />
              </svg>
            )}
          </button>
        )}
        <button
          type="button"
          className="window-control"
          onClick={() => void toggleMaximized()}
          aria-label={maximized ? "Restore" : "Maximize"}
          tabIndex={-1}
        >
          {maximized ? (
            <svg viewBox="0 0 12 12" aria-hidden>
              <path d="M3 2h7v7H8V8h1V3H4v1H3V2zm-1 3h6v5H2V5zm1 1v3h4V6H3z" />
            </svg>
          ) : (
            <svg viewBox="0 0 12 12" aria-hidden>
              <path d="M2 2h8v8H2V2zm1 1v6h6V3H3z" />
            </svg>
          )}
        </button>
        <button
          type="button"
          className="window-control window-control--close"
          onClick={() => void appWindow.close()}
          aria-label="Close"
          tabIndex={-1}
        >
          <svg viewBox="0 0 12 12" aria-hidden>
            <path d="m3.1 2.4 2.9 2.9 2.9-2.9.7.7L6.7 6l2.9 2.9-.7.7L6 6.7 3.1 9.6l-.7-.7L5.3 6 2.4 3.1l.7-.7z" />
          </svg>
        </button>
      </div>
    </header>
  );
}
