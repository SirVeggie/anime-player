import type { Episode } from "./bridge";

export function formatTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) seconds = 0;
  const s = Math.floor(seconds);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = String(s % 60).padStart(2, "0");
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${sec}` : `${m}:${sec}`;
}

export function size(bytes: number) {
  return bytes >= 2 ** 30 ? (bytes / 2 ** 30).toFixed(1) + " GiB" : Math.ceil(bytes / 2 ** 20) + " MiB";
}

export function formatRemaining(ep: Episode): string {
  const left = Math.max(0, ep.duration - ep.position);
  const min = Math.ceil(left / 60);
  return min >= 60 ? `${Math.floor(min / 60)}h ${min % 60}m left` : `${min}m left`;
}

export function progressOf(ep: Episode): number {
  return ep.duration > 0 ? Math.min(1, Math.max(0, ep.position / ep.duration)) : 0;
}

/** Watched once within the last 3% (or 90 s) of the file, roughly the ED. */
export function isWatched(ep: Episode): boolean {
  return ep.duration > 0 && (ep.position / ep.duration > 0.97 || ep.duration - ep.position < Math.min(90, ep.duration * 0.1));
}

export function isInProgress(ep: Episode): boolean {
  return ep.position >= 60 && !isWatched(ep);
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
export const naturalCompare = (a: string, b: string) => collator.compare(a, b);

export function seriesHue(name: string): number {
  let h = 0;
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) >>> 0;
  return h % 360;
}

export function initials(name: string): string {
  const words = name.replace(/[\[\(].*?[\]\)]/g, "").split(/[\s._-]+/).filter(Boolean);
  return (words.slice(0, 2).map((w) => w[0]).join("") || name.slice(0, 1)).toUpperCase();
}

export interface Series {
  name: string;
  episodes: Episode[];
  updated: number;
  watched: number;
  /** Episode to resume or start next. */
  next: Episode;
}

export function groupSeries(episodes: Episode[]): Series[] {
  const map = new Map<string, Episode[]>();
  for (const ep of episodes) {
    const list = map.get(ep.series);
    if (list) list.push(ep);
    else map.set(ep.series, [ep]);
  }
  return [...map.entries()].map(([name, all]) => {
    const list = mergeCopies(all);
    list.sort((a, b) => naturalCompare(a.title, b.title));
    return {
      name,
      episodes: list,
      updated: Math.max(...list.map((e) => e.updated || 0)),
      watched: list.filter(isWatched).length,
      next: nextEpisode(list),
    };
  });
}

/** One row per logical episode. Prefer a copy that can play now. */
function mergeCopies(all: Episode[]): Episode[] {
  const byKey = new Map<string, Episode[]>();
  for (const ep of all) {
    const key = ep.key ?? ep.id;
    const list = byKey.get(key);
    if (list) list.push(ep); else byKey.set(key, [ep]);
  }
  return [...byKey.values()].map(copies => copies.length === 1 ? copies[0] :
    { ...(copies.find(isAvailable) ?? copies[0]), copies });
}

export function isAvailable(ep: Episode): boolean {
  return ep.available !== false;
}

function nextEpisode(sorted: Episode[]): Episode {
  const recent = [...sorted].sort((a, b) => (b.updated || 0) - (a.updated || 0))[0];
  if (recent && recent.updated) {
    if (!isWatched(recent)) return recent;
    const i = sorted.indexOf(recent);
    const next = sorted.slice(i + 1).find((e) => !isWatched(e));
    if (next) return next;
  }
  return sorted.find((e) => !isWatched(e)) ?? sorted[0];
}
