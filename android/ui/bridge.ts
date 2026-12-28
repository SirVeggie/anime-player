import type { Details } from "./Collection";
import type { Sort } from "./sort";

export interface Folder {
  id: string;
  name: string;
  connected?: boolean;
}

/** A place videos can live. "app" is private storage, the rest are folders the user picked. */
export interface Location {
  id: string;
  name: string;
  volume: string;
  volumeName?: string;
  removable?: boolean;
  status: "ready" | "readonly" | "no_access" | "disconnected";
  /** Missing when the storage provider doesn't say. */
  free?: number;
  total?: number;
  used: number;
  budget: number;
  reserve: number;
}
export interface StorageEvent { type: "storage"; locations: Location[]; destination: string; smart: boolean; skipWatched: boolean; partials?: DrivePartial[] }
/** An unfinished download on a drive. Without an item, the PC no longer has that exact file. */
export interface DrivePartial { location: string; doc: string; folder: string; bytes: number; item?: RemoteFile }

export interface Segment { kind: "op" | "ed"; start: number; end: number }
export interface Removal { type: "removal"; id: string; message?: string; title?: string; count?: number; moved?: number; token?: string }
export interface Analysis { type: "analysis"; id: string; state: "running" | "done" | "failed" | "idle" | "waiting"; message: string }

export interface Episode extends Details {
  pcId?: string;
  pcSeries?: string;
  segments?: Segment[];
  customCategory?: boolean;
  art?: string;
  number?: number;
  name?: string;
  filePath?: string;
  writable?: boolean;
  folder?: string;
  /** Same for every copy of one logical episode. */
  key?: string;
  /** False while its drive is unplugged. */
  available?: boolean;
  /** The PC file for this episode. */
  remote?: RemoteFile;
  watched?: boolean;
  changedAt?: number;
  /** Name parsed from local files, when the PC title replaced it. */
  localSeries?: string;
  /** Resume point from another copy or the PC, when newer than this copy's own. */
  start?: number;
  /** Every copy including this one, when there are several. */
  copies?: Episode[];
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

export type History = Record<string, Pick<Episode, "position" | "duration" | "watched"> & { changedAt: number }>;

/** ok, old (the PC app needs an update). A failed try reports nothing. */
export interface SyncEvent { type: "sync"; state: "ok" | "old"; at: number }

export interface LibraryEvent {
  /** Categories picked for series by name. They win over the PC catalog until it has them. */
  chosen?: Record<string, string>;
  history?: History;
  type: "library";
  categories?: string[];
  folders: Folder[];
  episodes: Episode[];
  scanning: boolean;
  scanError?: string;
  autoSkip?: boolean;
  /** Fade what cannot play from this device. On unless turned off. */
  dimAway?: boolean;
  /** Turn the screen to match the video. On unless turned off. */
  rotate?: boolean;
  /** Keep the sound going after the screen is turned off. Off unless turned on. */
  screenOff?: boolean;
  /** Seconds of one double tap in the player. */
  skip?: number;
  sort?: Sort;
  /** Sorts that mix all categories on the All tab. */
  flat?: Sort[];
  /** Installed app version. */
  version?: string;
}

export interface PlayerEvent {
  type: "player";
  id: string;
  position: number;
  duration: number;
  paused: boolean;
  ended: boolean;
  /** Only the sound plays, with the screen off. */
  background?: boolean;
  fill: boolean;
  tracks: Track[];
  /** What of a stream is on this device, as [from, to] between 0 and 1. */
  loaded?: [number, number][];
  /** What is streaming. Missing for a file on this device. */
  quality?: Streaming["quality"];
  stats?: { codec?: string; decoder: string; resolution: string; dropped?: string; decoderDropped?: string; sync?: number };
}

export interface Streaming {
  type: "streaming";
  quality: 0 | 480 | 720;
  limit: number;
  preload: boolean;
  used: number;
  cached: Record<string, number>;
  complete: string[];
}

export interface RemoteFile {
  cached?: number;
  reduced?: number;
  ready?: boolean;
  quality?: number;
  segments?: Segment[];
  id: string;
  name: string;
  series: string;
  number?: number | null;
  seriesId?: string;
  episodeId?: string;
  /** When the PC last played it. */
  played?: number;
  size: number;
  watched?: boolean;
  position?: number;
  duration?: number;
}
export interface Transfer {
  type: "transfer";
  queued?: string[];
  /** Destination of each queued id. */
  targets?: Record<string, string>;
  message: string;
  catalog?: RemoteFile[];
  categories?: string[];
  series?: Details[];
  saved?: (RemoteFile & { complete: boolean; bytes: number })[];
  active?: string;
  moving?: boolean;
  bytes?: number;
  number?: number;
  total?: number;
  loading?: boolean;
  /** Whether the last contact with the PC worked. */
  online?: boolean;
}

/** The paired PC. The link itself, with its code, stays in the native layer. */
export interface LinkEvent {
  type: "link";
  /** "lost" means the saved pairing can't be read any more. */
  state: "none" | "paired" | "removed" | "lost";
  name?: string;
  route?: "lan" | "relay";
  manage?: boolean;
  /** A link was opened and waits for the user. */
  offer?: { id: number; name: string; replaces?: string; busy: boolean; expired: boolean; error?: string };
}
/** The series' AniList score, asked through the PC. No score means it has none. */
export interface ScoreEvent {
  type: "score"; id: string; state: "ready" | "signedOut" | "unlinked" | "failed"; score?: number | null; message?: string;
  /** Answers a save, not a look. */
  saving: boolean;
}
export interface UpdateEvent { type: "update"; version?: string; hidden: boolean }

export type NativeEvent =
  | Streaming
  | ScoreEvent
  | LinkEvent
  | UpdateEvent
  | Removal
  | Analysis
  | Transfer
  | StorageEvent
  | LibraryEvent
  | PlayerEvent
  | { type: "closed"; id?: string; message?: string }
  | SyncEvent
  | { type: "syncResult"; message: string }
  | { type: "error"; message: string }
  /** A button on a headset, keyboard or other remote. */
  | { type: "media"; key: "next" | "previous" }
  | { type: "back" };

export type NativeAction =
  | { action: "streaming"; quality: Streaming["quality"]; limit: number; preload: boolean }
  /** With a score, saves it. Zero removes it. */
  | { action: "score"; id: string; score?: number }
  | { action: "removal"; id: string; token?: string }
  | { action: "deleteOriginals"; ids: string[] }
  | { action: "autoSkip" | "dimAway" | "rotate" | "screenOff"; enabled: boolean }
  | { action: "skip"; seconds: number }
  | { action: "sort"; value: Sort }
  | { action: "flat"; sort: Sort; enabled: boolean }
  | { action: "analysis"; id: string; start: boolean }
  | { action: "pc" | "stopDownloads" }
  | { action: "download"; ids: string[]; location: string }
  | { action: "grantFolder" | "deleteOriginal"; id: string }
  | { action: "grantFolder"; folder: string }
  | { action: "moveDownloads"; ids: string[]; location: string }
  | { action: "removeDownload"; ids: string[] }
  | { action: "removePartial"; location: string; doc: string }
  | { action: "clearQueue" }
  | { action: "storage"; id: string; budget: number; reserve: number }
  | { action: "destination"; id: string }
  | { action: "skipWatched" | "smart"; enabled: boolean }
  /** PC series, the last watched first. Decides which downloads come first. */
  | { action: "recent"; series: string[] }
  | { action: "assignCategory"; series: string; category: string }
  | { action: "ready" }
  | { action: "update" | "hideUpdate" }
  | { action: "scanLink" | "pasteLink" | "unpair" }
  | { action: "pair" | "dismissPair"; id: number }
  | { action: "exit" }
  | { action: "addFolder" }
  | { action: "scan" }
  | { action: "syncProgress"; folder: string }
  | { action: "play"; id: string; title?: string; series?: string; pc?: string; pcSeries?: string; stream?: string; nextStream?: string; nextOriginal?: boolean; original?: boolean; start?: number; paused?: boolean }
  | { action: "close" }
  | { action: "toggle" }
  | { action: "fit" }
  | { action: "volume"; begin: boolean; delta: number }
  | { action: "seek"; seconds: number }
  /** Exact is for rewinding, where every picture counts. */
  | { action: "preview"; seconds: number; exact?: boolean }
  /** Double speed while a finger is held. */
  | { action: "fast"; /** Left out to go back to normal. */ speed?: number }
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
