import { useMemo, useState } from "react";
import { post, type RemoteFile, type Transfer } from "./bridge";
import { initials, seriesHue } from "./format";
import { IconBack, IconCheck, IconRefresh, IconTrash } from "./Icons";

function size(bytes: number) {
  return bytes >= 2 ** 30 ? (bytes / 2 ** 30).toFixed(1) + " GiB" : Math.ceil(bytes / 2 ** 20) + " MiB";
}

export function PcLibrary({ transfer: t, series, select, close, refresh, download }: {
  transfer: Transfer;
  series: string | null;
  select: (series: string | null) => void;
  close: () => void;
  refresh: () => void;
  download: (ids: string[]) => void;
}) {
  const [query, setQuery] = useState("");
  const [local, setLocal] = useState(false);
  const [chosen, setChosen] = useState<string[]>([]);
  const [remove, setRemove] = useState<RemoteFile | null>(null);
  const saved = new Map(t.saved?.map(item => [item.id, item]));
  const groups = useMemo(() => {
    const map = new Map<string, RemoteFile[]>();
    for (const item of t.catalog ?? []) {
      if (!map.has(item.series)) map.set(item.series, []);
      map.get(item.series)!.push(item);
    }
    return map;
  }, [t.catalog]);
  const active = t.catalog?.find(e => e.id === t.active);
  const busy = !!t.active || !!t.loading;
  const items = local ? t.saved ?? [] : groups.get(series ?? "") ?? [];
  const available = items.filter(e => !saved.get(e.id)?.complete);
  const selected = available.filter(e => chosen.includes(e.id));
  const bytes = selected.reduce((sum, e) => sum + e.size - (saved.get(e.id)?.bytes ?? 0), 0);
  const room = bytes + 128 * 2 ** 20 <= t.free;
  const visible = [...groups].filter(([name]) => name.toLowerCase().includes(query.trim().toLowerCase()));
  const change = (name: string | null) => { setChosen([]); setRemove(null); select(name); };
  return (
    <div className="view pc">
      <header className="topbar">
        <button className="icon-btn" aria-label="Back" onClick={() => series ? change(null) : close()}><IconBack /></button>
        <h1 className="ellipsis">{series ?? "Downloads"}</h1>
        <button className="icon-btn" aria-label="Refresh PC" disabled={busy} onClick={refresh}><IconRefresh /></button>
      </header>
      {!series && <div className="pc-tabs">
        <button aria-pressed={!local} onClick={() => { setLocal(false); setRemove(null); }}>From PC</button>
        <button aria-pressed={local} onClick={() => setLocal(true)}>On device · {saved.size}</button>
      </div>}
      {active ? <div className="pc-status">
        <div>
          <strong className="ellipsis">{active.series} · {t.number}/{t.total}</strong>
          <progress value={t.bytes ?? 0} max={active.size}/>
          <small>{size(t.bytes ?? 0)} of {size(active.size)} · Keep app open</small>
        </div>
        <button className="btn" onClick={() => post({action: "stopDownloads"})}>Pause</button>
      </div> : <div className="pc-caption" role="status">{t.loading ? "Connecting to PC…" : t.message || (local ? "App storage · Removed if you uninstall" : "Original files · Tailscale")} · {size(t.free)} free</div>}
      {!series && !local && !!groups.size && <input type="search" className="pc-search" placeholder={`Search ${groups.size} series`} value={query} onChange={e => setQuery(e.target.value)}/>}
      <main className="scroll" key={series ?? String(local)}>
        {!series && !local ? (
          <div className="pc-grid">
            {visible.map(([name, files]) => <button key={name} className="pc-row" onClick={() => change(name)}>
              <span className="pc-initials" style={{ "--hue": seriesHue(name) } as React.CSSProperties}>{initials(name)}</span>
              <span><strong>{name}</strong><small>{files.length} {files.length === 1 ? "episode" : "episodes"} · {size(files.reduce((n,f) => n + f.size, 0))}</small></span>
            </button>)}
            {!visible.length && !busy && <p className="sheet-empty">{query ? "No matching series" : t.catalog ? "No available videos" : "Refresh to reconnect to your PC."}</p>}
          </div>
        ) : <>
          {local && !items.length && <p className="sheet-empty">Your PC downloads will appear here. Finished episodes also appear in Library.</p>}
          {series && <div className="pc-select"><span>{items.length} episodes</span>
            <button className="btn" disabled={busy || !available.length} onClick={() => setChosen(selected.length === available.length ? [] : available.map(e => e.id))}>
              {selected.length && selected.length === available.length ? "Clear" : "Select all"}
            </button></div>}
          {items.map(item => {
            const copy = saved.get(item.id);
            const checked = chosen.includes(item.id);
            return <div key={item.id} className="pc-item">
              <button className="pc-row" disabled={local || busy || copy?.complete}
                aria-pressed={!!copy?.complete || checked}
                onClick={() => setChosen(checked ? chosen.filter(id => id !== item.id) : [...chosen, item.id])}>
                {!local && <span className="pc-check">{(checked || copy?.complete) && <IconCheck />}</span>}
                <span><strong>{item.number != null ? "Episode " + item.number : item.series} · {size(item.size)}</strong>
                  <small>{item.name}</small>
                  {copy && <small className="pc-note">{copy.complete ? "In Library" : size(copy.bytes) + " saved · Resume from PC"}</small>}
                </span>
              </button>
              {local && <button className="icon-btn danger" disabled={busy} aria-label={"Remove " + item.name} onClick={() => setRemove(item)}><IconTrash /></button>}
            </div>;
          })}
        </>}
      </main>
      {!!selected.length && !local && !busy && <button className="btn primary large pc-download" disabled={!room}
        onClick={() => { download(selected.map(e => e.id)); setChosen([]); }}>
        {room ? "Download " + selected.length : "Not enough space"} · {size(bytes)}
      </button>}
      {remove && <div className="dialog-backdrop" onClick={() => setRemove(null)}>
        <div className="dialog" role="dialog" onClick={e => e.stopPropagation()}>
          <h3>Remove from this device?</h3><p>{remove.name}</p><p>The PC copy and watch progress will stay.</p>
          <div className="dialog-actions">
            <button className="btn" onClick={() => setRemove(null)}>Cancel</button>
            <button className="btn danger" onClick={() => { post({action: "removeDownload", id: remove.id}); setRemove(null); }}>Remove</button>
          </div>
        </div>
      </div>}
    </div>
  );
}
