import { useState } from "react";
import type { Episode, Location, StorageEvent, Transfer } from "./bridge";
import { formatTime, isInProgress, isWatched, size, type Series } from "./format";
import { remaining } from "./select";
import { isRemoteOnly } from "./unify";
import { IconCheck } from "./Icons";
import { LocationPicker, locationName, roomIn, Sheet } from "./Storage";

const copiesOf = (ep: Episode) => (ep.copies ?? [ep]).filter(c => !isRemoteOnly(c));
export const placeOf = (ep: Episode) => ep.folder === "pc" ? "app" : ep.folder;

/** A series keeps to the drive it is already on. Otherwise downloads use the default. */
export function targetFor(series: Series, storage: StorageEvent): string {
  const ready = new Set(storage.locations.filter(l => l.status === "ready").map(l => l.id));
  return series.episodes.flatMap(copiesOf).map(placeOf).find(id => id && ready.has(id)) ?? storage.destination;
}

export function placeNames(ep: Episode, locations: Location[]): string {
  return [...new Set(copiesOf(ep).map(c => locations.find(l => l.id === placeOf(c))).map(l => l && (l.volumeName ?? l.name)))]
    .filter(Boolean).join(", ");
}

export function DownloadSheet({ series, storage, transfer: t, start, close }: {
  series: Series; storage: StorageEvent; transfer: Transfer;
  start: (ids: string[], location: string) => void; close: () => void;
}) {
  const [picked, setPicked] = useState<string | null>(null);
  const [picking, setPicking] = useState(false);
  const [chosen, setChosen] = useState<string[] | null>(null);
  const { locations } = storage;
  const target = picked ?? targetFor(series, storage);
  const place = locations.find(l => l.id === target);
  const queued = new Set(t.queued);
  const saved = new Map(t.saved?.map(f => [f.id, f]));
  const files = new Map(t.catalog?.map(f => [f.id, f]));
  const rows = series.episodes.filter(ep => ep.remote);
  const here = (ep: Episode) => copiesOf(ep).some(c => placeOf(c) === target);
  const canFetch = (ep: Episode) => !!ep.remote && !queued.has(ep.remote.id) && !here(ep);
  const all = rows.filter(canFetch);
  const choices = series.episodes.map(ep => ({ id: ep.id, ep, watched: isWatched(ep), position: isInProgress(ep) ? ep.position : 0, updated: ep.updated }));
  const rest = remaining(choices, storage.skipWatched).map(c => c.ep).filter(canFetch);
  const selected = all.filter(ep => (chosen ?? rest.map(e => e.id)).includes(ep.id));
  const partial = (id: string, at: string) => at === "app" ? saved.get(id)?.bytes ?? 0 : 0;
  const bytes = selected.reduce((sum, ep) => sum + Math.max(0, ep.remote!.size - partial(ep.remote!.id, target)), 0);
  // Queued episodes going to the same physical drive have already claimed their space.
  const reserved = [...queued].reduce((sum, id) => {
    const at = t.targets?.[id] ?? "app";
    if (locations.find(l => l.id === at)?.volume !== place?.volume) return sum;
    return sum + Math.max(0, (files.get(id)?.size ?? 0) - (id === t.active ? t.bytes ?? 0 : partial(id, at)));
  }, 0);
  const space = place ? roomIn(place) : 0;
  const ready = place?.status === "ready";
  const fits = ready && (space == null || reserved + bytes <= space);
  const same = (list: Episode[]) => list.length > 0 && list.length === selected.length && list.every(ep => selected.includes(ep));

  if (picking) return <LocationPicker locations={locations} value={target} change={id => { setPicked(id); setChosen(null); }} close={() => setPicking(false)}/>;
  return <Sheet title="Download" onClose={close} tall>
    <button className="btn destination" onClick={() => setPicking(true)}>
      <span className="location-text"><span>To {place ? locationName(place) : "a missing folder"}</span>
        <small>{!place || place.status === "disconnected" ? "Not connected" : !ready ? "Needs access" :
          space == null ? "Free space unknown" : `Room for ${size(Math.max(0, space - reserved))}`}</small></span>▾
    </button>
    <div className="presets">
      <button className="chip" aria-pressed={same(rest)} disabled={!rest.length} onClick={() => setChosen(rest.map(e => e.id))}>Remaining · {rest.length}</button>
      <button className="chip" aria-pressed={same(all) && !same(rest)} disabled={!all.length} onClick={() => setChosen(all.map(e => e.id))}>All · {all.length}</button>
      <button className="chip" disabled={!selected.length} onClick={() => setChosen([])}>None</button>
    </div>
    <p className="sheet-note">Remaining starts at {series.next.title}{storage.skipWatched ? " and skips watched episodes" : ""}.</p>
    <div className="pick-list">
      {rows.map(ep => {
        const f = ep.remote!;
        const present = here(ep);
        const checked = selected.includes(ep);
        const places = placeNames(ep, locations);
        return <button key={ep.id} className="pc-row" disabled={!canFetch(ep)} aria-pressed={checked}
          onClick={() => setChosen(checked ? selected.filter(e => e !== ep).map(e => e.id) : [...selected.map(e => e.id), ep.id])}>
          <span className="pc-check">{(checked || present) && <IconCheck/>}</span>
          <span className="location-text"><span>{ep.title} · {size(f.size)}</span>
            <small>{[isWatched(ep) ? "Watched" : isInProgress(ep) ? "At " + formatTime(ep.position) : "",
              places && "On " + places, queued.has(f.id) ? "Queued" : ""].filter(Boolean).join(" · ") || "Unwatched"}</small></span>
        </button>;
      })}
    </div>
    <button className="btn primary large sheet-submit" disabled={!selected.length || !fits}
      onClick={() => { start(selected.map(ep => ep.remote!.id), target); close(); }}>
      {!selected.length ? "Nothing selected" : !ready ? "Destination unavailable" : !fits ? `Not enough space · ${size(bytes)}` :
        `${t.active ? "Add to queue" : "Download"} · ${selected.length} · ${size(bytes)}`}
    </button>
  </Sheet>;
}
