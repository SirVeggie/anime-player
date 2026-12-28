/** One library from local copies and the PC catalog. Pure, so android/select.test.mjs can cover it. */
import type { Episode, RemoteFile, History, Streaming } from "./bridge";
import type { Details } from "./Collection";

/** An episode without any copy on this device. */
export const isRemoteOnly = (ep: Episode) => ep.id.startsWith("remote-");

export function streamSource(ep: Episode, online?: boolean) {
  return ep.available === false && (online || ep.remote?.ready) && ep.remote?.size ? ep.remote.id : undefined;
}

export function withCache(files: RemoteFile[], state: Streaming): RemoteFile[] {
  const complete = new Set(state.complete);
  return files.map(f => {
    const cached = state.cached[f.id + ".0"] ?? 0;
    const quality = cached === f.size ? 0 : state.quality;
    const key = f.id + "." + quality;
    return { ...f, cached, quality, reduced: quality ? state.cached[key] : undefined,
      ready: cached === f.size || complete.has(key) };
  });
}

function remoteProgress(f: RemoteFile) {
  const duration = f.duration || 1;
  if (f.watched) return { position: duration, duration, updated: f.played ?? 0, start: 0 };
  if (f.position) return { position: f.position, duration, updated: f.played ?? 0, start: f.position };
  return null;
}

export function unify(local: Episode[], catalog: RemoteFile[], series: Details[], history: History = {}, chosen: Record<string, string> = {}): Episode[] {
  const details = new Map(series.map(s => [s.series, s]));
  const byFile = new Map<string, Episode[]>();
  const byKey = new Map<string, Episode[]>();
  const add = (map: Map<string, Episode[]>, key: string | undefined, ep: Episode) => {
    if (key) map.set(key, [...map.get(key) ?? [], ep]);
  };
  // Files without a PC match follow their siblings, when those all agree on a PC title.
  const titles = new Map<string, Set<string>>();
  for (const ep of local) {
    add(byFile, ep.pcId, ep);
    add(byKey, ep.key, ep);
    if (ep.pcSeries) titles.set(ep.series, (titles.get(ep.series) ?? new Set()).add(ep.pcSeries));
  }
  const links = new Map<Episode, RemoteFile>();
  const missing: Episode[] = [];
  for (const f of catalog) {
    const copies = new Set([...byFile.get(f.id) ?? [], ...byKey.get(f.episodeId ?? "") ?? []]);
    for (const ep of copies) links.set(ep, f);
    if (copies.size) continue;
    const info = details.get(f.series);
    const number = f.number == null ? undefined : f.number - (info?.offset ?? 0);
    const saved = history[f.episodeId ?? "remote-" + f.id];
    const progress = saved && saved.changedAt >= (f.played ?? 0)
      ? { ...saved, updated: saved.position || saved.watched ? saved.changedAt : 0 }
      : remoteProgress(f);
    missing.push({
      ...info, category: chosen[f.series] ?? info?.category, series: f.series, id: "remote-" + f.id, key: f.episodeId ?? f.id, pcId: f.id, pcSeries: f.series,
      remote: f, available: false, name: f.name, number, segments: f.segments ?? [],
      title: number == null ? f.name.replace(/\.[^.]*$/, "") : `Episode ${number}`,
      position: 0, duration: f.duration ?? 0, updated: 0, ...progress,
    });
  }
  return [...local.map(ep => {
    const names = titles.get(ep.series);
    const f = links.get(ep);
    const title = f?.series ?? ep.pcSeries ?? (names?.size === 1 ? [...names][0] : ep.series);
    const info = details.get(title);
    const base: Episode = { ...ep, series: title, localSeries: ep.series, poster: ep.poster ?? info?.poster,
      displayTitle: info ? info.displayTitle : ep.displayTitle, added: info?.added ?? ep.added,
      anilist: info ? info.anilist : ep.anilist };
    if (!f) return base;
    // Whichever device played it last decides where to continue.
    const progress = remoteProgress(f);
    const newer = progress && (!(ep.changedAt || ep.updated) || progress.updated > (ep.changedAt || ep.updated)) ? { ...progress, watched: f.watched } : null;
    return { ...base, ...newer, remote: f, key: f.episodeId ?? ep.key };
  }), ...missing];
}

const isAvailable = (ep: Episode) => ep.available !== false;

/** One row per logical episode. Prefers a copy that plays now, and the latest progress of any copy. */
export function mergeCopies(all: Episode[]): Episode[] {
  const groups = new Map<string, Episode[]>();
  for (const ep of all) {
    let key = ep.key ?? ep.id;
    // Two files in one folder are never copies of each other.
    if (groups.get(key)?.some(other => other.folder === ep.folder)) key = ep.id;
    const list = groups.get(key);
    if (list) list.push(ep); else groups.set(key, [ep]);
  }
  return [...groups.values()].map(copies => {
    if (copies.length === 1) return copies[0];
    const shown = copies.find(isAvailable) ?? copies[0];
    const latest = copies.reduce((a, b) => b.updated > a.updated ? b : a, shown);
    const start = latest === shown || latest.position === shown.position ? shown.start : latest.start ?? latest.position;
    return { ...shown, copies, remote: copies.find(c => c.remote)?.remote, start,
      watched: latest.watched, position: latest.position, duration: latest.duration || shown.duration, updated: latest.updated };
  });
}
