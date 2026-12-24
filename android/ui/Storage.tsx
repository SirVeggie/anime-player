import { useEffect, useRef, useState, type MutableRefObject } from "react";
import { post, type Location } from "./bridge";
import { size } from "./format";
import { IconChevron, IconPlus, IconTrash } from "./Icons";

const GIB = 2 ** 30;

export function Sheet({ title, onClose, children, tall }: { title: string; onClose: () => void; tall?: boolean; children: React.ReactNode }) {
  return (
    <div className="sheet-backdrop" onClick={onClose}>
      <div className={`sheet${tall ? " tall" : ""}`} role="dialog" aria-label={title} onClick={(e) => e.stopPropagation()}>
        <div className="sheet-handle" />
        <h3 className="sheet-title">{title}</h3>
        {children}
      </div>
    </div>
  );
}

export function locationName(l: Location) {
  return l.volumeName ? `${l.name} · ${l.volumeName}` : l.name;
}

/** Bytes that can still be written, after the reserve and budget. Null when the provider doesn't report capacity. */
export function roomIn(l: Location): number | null {
  if (l.free == null) return null;
  return Math.max(0, Math.min(l.free - l.reserve, l.budget ? l.budget - l.used : Infinity));
}

function stateOf(l: Location): string {
  if (l.status === "disconnected") return "Not connected";
  if (l.status === "no_access") return "Access removed. Add the folder again.";
  if (l.free == null) return "Free space unknown";
  return `${size(l.free)} free${l.total ? ` of ${size(l.total)}` : ""}` + (l.status === "readonly" ? " · Read only" : "");
}

/**
 * Where to download to. The field is the first item of its own list, which unrolls below it
 * over the rest of the sheet, with every item the same size.
 */
export function LocationSelect({ locations, value, change, room, backRef }: {
  locations: Location[]; value: string; change: (id: string) => void;
  /** Space left once the queue is done, or null when unknown. */
  room: (l: Location) => number | null;
  backRef: MutableRefObject<(() => boolean) | null>;
}) {
  const [open, setOpen] = useState(false);
  const known = useRef<Set<string> | null>(null);
  const current = locations.find(l => l.id === value);
  const pick = (id: string) => { change(id); setOpen(false); };

  useEffect(() => {
    backRef.current = () => { if (open) setOpen(false); return open; };
    return () => { backRef.current = null; };
  }, [open, backRef]);
  // A folder added from this list is the one the user wants.
  useEffect(() => {
    const added = known.current && locations.find(l => l.status === "ready" && !known.current!.has(l.id));
    if (!added) return;
    known.current = null;
    pick(added.id);
  }, [locations]);

  const item = (l: Location) => {
    const space = room(l);
    return <span className="location-text"><span className="ellipsis">{locationName(l)}</span>
      <small className="ellipsis">{l.status === "readonly" ? "Tap to allow downloads here" : l.status === "no_access" ? "Access removed" :
        l.status !== "ready" ? "Not connected" : space == null ? "Free space unknown" : `Room for ${size(space)}`}</small></span>;
  };
  return <div className="select">
    {open && <div className="select-scrim" onClick={() => setOpen(false)}/>}
    <div className={`select-box${open ? " open" : ""}`}>
      <button className="select-item" aria-expanded={open} aria-label={`Download to ${current ? locationName(current) : "a missing folder"}`} onClick={() => setOpen(!open)}>
        {current ? item(current) : <span className="location-text"><span>Missing folder</span><small>Choose another</small></span>}
        <IconChevron/>
      </button>
      <div className="select-more" inert={!open}><div>
        {locations.filter(l => l !== current).map(l => <button key={l.id} className="select-item" disabled={l.status === "disconnected" || l.status === "no_access"}
          onClick={() => l.status === "readonly" ? post({ action: "grantFolder", folder: l.id }) : pick(l.id)}>{item(l)}</button>)}
        <button className="select-item add" onClick={() => { known.current = new Set(locations.map(l => l.id)); post({ action: "addFolder" }); }}><IconPlus/> Add another folder</button>
      </div></div>
    </div>
  </div>;
}

export function StorageLocation({ l, isDefault, busy, forget }: { l: Location; isDefault: boolean; busy: boolean; forget?: () => void }) {
  const [open, setOpen] = useState(false);
  const usable = l.status === "ready";
  const room = roomIn(l);
  return <li className="location">
    <div className="folder-row">
      <button className="location-text location-open" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span>{locationName(l)}{isDefault && <em>Default</em>}</span>
        <small>{stateOf(l)}</small>
      </button>
      {forget && <button className="icon-btn danger" aria-label={`Forget ${l.name}`} onClick={forget}><IconTrash/></button>}
    </div>
    {l.free != null && !!l.total && <div className="capacity"><div style={{ width: `${100 * (1 - l.free / l.total)}%` }}/></div>}
    {open && <div className="storage">
      <p>{size(l.used)} of {l.id === "app" ? "downloads" : "videos"} here{room == null ? "" : ` · Room for ${size(room)} more`}</p>
      {l.id === "app" && <p>Private to this app. File managers can’t see it, and uninstalling removes it.</p>}
      {l.status === "readonly" && <button className="btn primary" onClick={() => post({ action: "grantFolder", folder: l.id })}>Allow downloads here</button>}
      {usable && l.id !== "app" && <>
        <button className="btn" disabled={busy} onClick={() => post({ action: "syncProgress", folder: l.id })}>Sync progress</button>
        <p>Exchange progress and categories with this folder. The latest change wins. Sync before unplugging. Your paired PC doesn’t need this.</p>
      </>}
      {usable && !isDefault && <button className="btn" onClick={() => post({ action: "destination", id: l.id })}>Download here by default</button>}
      {usable && <Limits key={`${l.budget}/${l.reserve}`} l={l} busy={busy}/>}
    </div>}
  </li>;
}

function Limits({ l, busy }: { l: Location; busy: boolean }) {
  const [budget, setBudget] = useState(String(l.budget / GIB));
  const [reserve, setReserve] = useState(String(l.reserve / GIB));
  const next = { budget: Math.round(+budget * GIB), reserve: Math.round(+reserve * GIB) };
  const changed = next.budget !== l.budget || next.reserve !== l.reserve;
  return <form className="limits" onSubmit={e => { e.preventDefault(); post({ action: "storage", id: l.id, ...next }); }}>
    <label>Budget (GiB) <input required type="number" step="any" min="0" max="100000" value={budget} onChange={e => setBudget(e.target.value)}/></label>
    <label>Minimum free space (GiB) <input required type="number" step="any" min="0" max="100000" value={reserve} onChange={e => setReserve(e.target.value)}/></label>
    <p>A budget of 0 is unlimited. Limits stop new downloads and never delete files. Folders on the same drive share the minimum.</p>
    {changed && <button className="btn" disabled={busy}>{busy ? "Pause downloads to save" : "Save limits"}</button>}
  </form>;
}
