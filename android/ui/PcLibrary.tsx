import { useMemo, useState, useRef, useLayoutEffect } from "react";
import { post, type RemoteFile, type Transfer } from "./bridge";
import { Poster, sections, CategoryBar } from "./Collection";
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
  const scroll = useRef<HTMLElement>(null);
  const position = useRef(0);
  const [category, setCategory] = useState("");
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
  const info = useMemo(() => new Map(t.series?.map(details => [details.series, details])), [t.series]);
  const grouped = sections([...groups], t.categories ?? [], ([name]) => info.get(name)?.category);
  const selectedCategory = grouped.some(([name]) => name === category) ? category : "";
  const visible = grouped.filter(([name]) => !selectedCategory || selectedCategory === name)
    .map(([categoryName, entries]) => ({categoryName, entries: entries.filter(([name]) =>
      name.toLowerCase().includes(query.trim().toLowerCase()))})).filter(group => group.entries.length);
  const scroller = () => {
    const main = scroll.current;
    return main && getComputedStyle(main).overflowY === "visible" ? main.parentElement : main;
  };
  useLayoutEffect(() => {
    const container = scroller();
    if (container) container.scrollTop = !series && !local ? position.current : 0;
  }, [series, local]);
  const change = (name: string | null) => {
    if (name) position.current = scroller()?.scrollTop ?? 0;
    setChosen([]);
    setRemove(null);
    select(name);
  };
  return (
    <div className="view pc">
      <header className="topbar">
        <button className="icon-btn" aria-label="Back" onClick={() => series ? change(null) : close()}><IconBack /></button>
        <h1 className="ellipsis">{series ?? "Downloads"}</h1>
        <button className="icon-btn" aria-label="Refresh PC" disabled={busy} onClick={refresh}><IconRefresh /></button>
      </header>
      {!series && <div className="pc-tabs">
        <button aria-pressed={!local} onClick={() => { setLocal(false); setRemove(null); }}>From PC</button>
        <button aria-pressed={local} onClick={() => { position.current = scroller()?.scrollTop ?? 0; setLocal(true); }}>On device · {saved.size}</button>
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
      {!series && !local && <CategoryBar groups={grouped} value={selectedCategory} change={value => { setCategory(value); scroller()?.scrollTo(0, 0); }}/>}
      <main ref={scroll} className="scroll" key={series ?? (local ? "device" : "pc-" + selectedCategory + query)}>
        {!series && !local ? (
          <>
            {visible.map(({categoryName, entries}) => <section key={categoryName} className="section">
              <h2 className="section-title">{categoryName} <span className="count">{entries.length}</span></h2>
              <div className="series-grid">
                {entries.map(([name, files]) => {
                  const count = files.filter(file => saved.get(file.id)?.complete).length;
                  return <button key={name} className="series-card" onClick={() => change(name)}>
                    <Poster name={name} poster={info.get(name)?.poster} pc />
                    {count > 0 && <span className="pc-badge"><IconCheck/>{count} saved</span>}
                    <div className="series-meta">
                      <span className="series-name">{name}</span>
                      <small>{files.length} {files.length === 1 ? "episode" : "episodes"} · {size(files.reduce((n,f) => n + f.size, 0))}</small>
                    </div>
                  </button>;
                })}
              </div>
            </section>)}
            {!visible.length && !busy && <p className="sheet-empty">{query ? "No matching series" : t.catalog ? "No available videos" : "Refresh to reconnect to your PC."}</p>}
          </>
        ) : <>
          {series && <div className="pc-hero">
            <Poster name={series} poster={info.get(series)?.poster} pc />
            <div><small>{info.get(series)?.category}</small><h2>{series}</h2></div>
          </div>}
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
                {local && <Poster name={item.series} poster={info.get(item.series)?.poster} small />}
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
