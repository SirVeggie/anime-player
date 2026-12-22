import { useEffect, useState, useSyncExternalStore } from "react";
import { listen } from "@tauri-apps/api/event";
import { exportGetStatus } from "./api";
import type { ExportMode, ExportStatus } from "./types";

/** Series chosen for export. Kept while the user moves around the app. */
let picks: ReadonlyMap<number, ExportMode> = new Map();
const listeners = new Set<() => void>();

export function setExportPicks(next: ReadonlyMap<number, ExportMode>) {
  picks = next;
  for (const listener of listeners) listener();
}

export function pickForExport(animeId: number, mode?: ExportMode) {
  setExportPicks(new Map(picks).set(animeId, mode ?? picks.get(animeId) ?? "remaining"));
}

export function useExportPicks(): ReadonlyMap<number, ExportMode> {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => picks,
  );
}

export function useExportStatus(): ExportStatus | null {
  const [status, setStatus] = useState<ExportStatus | null>(null);
  useEffect(() => {
    let closed = false;
    const unlisten = listen<ExportStatus>("export://updated", (event) => setStatus(event.payload));
    void unlisten
      .then(exportGetStatus)
      .then((current) => {
        // An event may have arrived first.
        if (!closed) setStatus((known) => known ?? current);
      })
      .catch(() => {});
    return () => {
      closed = true;
      void unlisten.then((stop) => stop());
    };
  }, []);
  return status;
}

export function countEpisodes(count: number): string {
  return `${count} episode${count === 1 ? "" : "s"}`;
}

/** One or two sentences on how a finished export went. */
export function exportResultMessage(status: ExportStatus): string {
  const eject = status.safe ? " You can eject the drive now." : "";
  if (status.state === "failed") return status.error ?? "The export stopped.";
  if (status.state === "canceled") {
    return `Export canceled after ${countEpisodes(status.copied)}. Retry continues where it stopped.${eject}`;
  }
  const copied = status.copied > 0 ? `${countEpisodes(status.copied)} copied.` : "Nothing new to copy.";
  const problems = status.failures.length;
  const failed = problems > 0 ? ` ${problems} problem${problems === 1 ? "" : "s"}, listed in Export.` : "";
  return `Export finished. ${copied}${failed}${eject}`;
}
