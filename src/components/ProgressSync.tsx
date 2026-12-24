import { invoke } from "@tauri-apps/api/core";
import { useState } from "react";
import type { ExportDestination } from "../types";
import { errorMessage } from "../utils";
import { useExportStatus } from "../exportClient";

export function ProgressSync({ destination }: { destination: ExportDestination | null }) {
  const running = useExportStatus()?.state === "running";
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ path: string; message: string }>();
  async function sync(path: string) {
    setBusy(true);
    try {
      const count = await invoke<number>("sync_progress", { path });
      setResult({ path, message: `Synced ${count} episode${count === 1 ? "" : "s"}` });
    } catch (error) {
      setResult({ path, message: errorMessage(error) });
    } finally {
      setBusy(false);
    }
  }
  return <div style={{ maxWidth: "20rem" }}>
    <button type="button" disabled={busy || running || !destination || !!destination.problem}
      title="Exchange playback progress and categories with this drive. The latest change wins."
      onClick={() => destination && void sync(destination.path)}>
      {busy ? "Syncing…" : "Sync progress"}
    </button>
    {!busy && result && result.path === destination?.path &&
      <div role="status" className="muted" style={{ overflowWrap: "anywhere" }}>{result.message}</div>}
  </div>;
}
