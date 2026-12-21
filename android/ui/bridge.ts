import type { Details } from "./Collection";

export interface Folder {
  id: string;
  name: string;
}

export interface Segment { kind: "op" | "ed"; start: number; end: number }
export interface Removal { type: "removal"; id: string; message?: string; title?: string; count?: number; moved?: number; token?: string }
export interface Analysis { type: "analysis"; id: string; state: "running" | "done" | "failed" | "idle" | "waiting"; message: string }

export interface Episode extends Details {
  pcId?: string;
  pcSeries?: string;
  segments?: Segment[];
  autoSkip?: boolean;
  customCategory?: boolean;
  art?: string;
  number?: number;
  name?: string;
  filePath?: string;
  writable?: boolean;
  id: string;
  title: string;
  position: number;
  duration: number;
  updated: number;
}

export interface Track {
  type: "sub" | "audio";
  id: number;
  title: string;
  selected: boolean;
}

export interface LibraryEvent {
  type: "library";
  categories?: string[];
  folders: Folder[];
  episodes: Episode[];
  scanning: boolean;
  scanError?: string;
}

export interface PlayerEvent {
  type: "player";
  id: string;
  position: number;
  duration: number;
  paused: boolean;
  ended: boolean;
  fill: boolean;
  tracks: Track[];
  stats?: { codec?: string; decoder: string; resolution: string; dropped?: string; decoderDropped?: string; sync?: number };
}

export interface RemoteFile {
  id: string;
  name: string;
  series: string;
  number?: number | null;
  size: number;
  watched?: boolean;
  position?: number;
  duration?: number;
}
export interface Transfer {
  type: "transfer";
  free: number;
  queued?: string[];
  budget?: number;
  reserve?: number;
  message: string;
  catalog?: RemoteFile[];
  categories?: string[];
  series?: Details[];
  saved?: (RemoteFile & { complete: boolean; bytes: number })[];
  active?: string;
  bytes?: number;
  number?: number;
  total?: number;
  loading?: boolean;
}

export type NativeEvent =
  | Removal
  | Analysis
  | Transfer
  | LibraryEvent
  | PlayerEvent
  | { type: "closed" }
  | { type: "error"; message: string }
  | { type: "back" };

export type NativeAction =
  | { action: "removal"; id: string; token?: string }
  | { action: "deleteOriginals"; ids: string[] }
  | { action: "autoSkip"; series: string; enabled: boolean }
  | { action: "analysis"; id: string; start: boolean }
  | { action: "pc" | "stopDownloads" }
  | { action: "download"; ids: string[] }
  | { action: "grantFolder" | "deleteOriginal"; id: string }
  | { action: "removeDownload"; ids: string[] }
  | { action: "clearQueue" }
  | { action: "storage"; budget: number; reserve: number }
  | { action: "assignCategory"; series: string; category: string }
  | { action: "ready" }
  | { action: "update" }
  | { action: "exit" }
  | { action: "addFolder" }
  | { action: "scan" }
  | { action: "play"; id: string }
  | { action: "close" }
  | { action: "toggle" }
  | { action: "fit" }
  | { action: "volume"; begin: boolean; delta: number }
  | { action: "seek" | "preview"; seconds: number }
  | { action: "track"; type: "audio" | "sub"; id: number }
  | { action: "forget"; id: string };

declare global {
  interface Window {
    Native?: { post(message: string): void };
    receive?: (event: NativeEvent) => void;
  }
}

export function post(message: NativeAction): void {
  if (window.Native) window.Native.post(JSON.stringify(message));
  else console.debug("[native]", message);
}

/** Installs the receive callback, then tells native the UI is ready. */
export function connect(handler: (event: NativeEvent) => void): () => void {
  window.receive = handler;
  post({ action: "ready" });
  return () => {
    if (window.receive === handler) window.receive = undefined;
  };
}
