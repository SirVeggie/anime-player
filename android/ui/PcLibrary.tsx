import { useMemo, useState, useRef, useLayoutEffect } from "react";
import { isWatched, formatTime } from "./format";
import { post, type Episode, type RemoteFile, type Transfer } from "./bridge";
import { Poster, sections, CategoryBar } from "./Collection";
import { IconBack, IconCheck, IconRefresh, IconTrash } from "./Icons";

export function size(bytes: number) {
  return bytes >= 2 ** 30 ? (bytes / 2 ** 30).toFixed(1) + " GiB" : Math.ceil(bytes / 2 ** 20) + " MiB";
}

export function DownloadStatus({ t, open }: { t: Transfer; open?: () => void }) {
  const item = t.catalog?.find(f => f.id === t.active);
  if (!item) return null;
  const bytes = t.bytes ?? 0;
  const content = <>
    <strong className="ellipsis">Downloading {t.number}/{t.total} · {item.series}</strong>
    <progress value={bytes} max={item.size}/>
    <small>{t.message || `${size(bytes)} of ${size(item.size)} · Keep app open`}</small>
  </>;
  return <div className="pc-status">
    {open ? <button className="status-open" onClick={open}>{content}</button> : <div>{content}</div>}
    <button className="btn" onClick={() => post({action: "stopDownloads"})}>Pause</button>
  </div>;
}

export function PcLibrary({ episodes, transfer: t, series, select, close, refresh, download }: {
  episodes: Episode[];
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
  const queued = new Set(t.queued);
  const localProgress = useMemo(() => {
    const byId = new Map(episodes.map(e => [e.id,e]));
    const names = new Map<string, Episode | null>();
    for (const ep of episodes) if (ep.name) names.set(ep.name, names.has(ep.name) ? null : ep);
    const counts = new Map<string,number>();
    for (const f of t.catalog ?? []) counts.set(f.name,(counts.get(f.name) ?? 0)+1);
    return (f: RemoteFile) => byId.get("pc-"+f.id) ?? (counts.get(f.name) === 1 ? names.get(f.name) : null);
  }, [episodes, t.catalog]);
  const watched = (f: RemoteFile) => {
    const ep = localProgress(f);
    return !!f.watched || !!(ep && isWatched(ep));
  };
  const positionOf = (f: RemoteFile) => localProgress(f)?.position || f.position || 0;
  const canFetch = (f: RemoteFile) => !saved.get(f.id)?.complete && !queued.has(f.id) && !localProgress(f);
  const suggested = (files: RemoteFile[]) => files.find(f => canFetch(f) && !watched(f));
  const remote = useMemo(() => new Map(t.catalog?.map(f => [f.id,f])), [t.catalog]);
  const busy = !!t.active || !!t.loading;
  const items = local ? t.saved ?? [] : groups.get(series ?? "") ?? [];
  const available = items.filter(canFetch);
  const selected = available.filter(e => chosen.includes(e.id));
  const bytes = selected.reduce((sum, e) => sum + e.size - (saved.get(e.id)?.bytes ?? 0), 0);
  const reserved = [...queued].reduce((sum,id) => sum + Math.max(0, (remote.get(id)?.size ?? 0) -
    (id === t.active ? t.bytes ?? 0 : saved.get(id)?.bytes ?? 0)), 0);
  const used = (t.saved ?? []).reduce((n,f) => n + (f.id === t.active ? 0 : f.bytes),0) + (t.bytes ?? 0);
  const overBudget = !!t.budget && used + reserved + bytes > t.budget;
  const room = !overBudget && reserved + bytes + (t.reserve ?? 128 * 2 ** 20) <= t.free;
  const info = useMemo(() => new Map(t.series?.map(details => [details.series, details])), [t.series]);
  const label = (file: RemoteFile) => file.number == null ? file.series :
    "Episode " + (file.number - (info.get(file.series)?.offset ?? 0));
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
      {t.active ? <DownloadStatus t={t}/> : <div className="pc-caption" role="status">
        {t.loading ? "Connecting to PC…" : t.message || (local ? "App storage · Removed if you uninstall" : "Original files · Tailscale")} · {size(t.free)} free
        {!!queued.size && !t.loading && <div className="sheet-actions">
          <button className="btn primary" disabled={!remote.has(t.queued![0])} onClick={() => download([...queued])}>Resume queue ({queued.size})</button>
          <button className="btn" onClick={() => post({action:"clearQueue"})}>Clear queue</button>
        </div>}
      </div>}
      {!series && !local && !!groups.size && <input type="search" className="pc-search" placeholder={`Search ${groups.size} series`} value={query} onChange={e => setQuery(e.target.value)}/>}
      {!series && !local && <CategoryBar groups={grouped} value={selectedCategory} change={value => { setCategory(value); scroller()?.scrollTo(0, 0); }}/>}
      <main ref={scroll} className="scroll" key={series ?? (local ? "device" : "pc-" + selectedCategory + query)}>
        {!series && !local ? (
          <>
            {visible.map(({categoryName, entries}) => <section key={categoryName} className="section">
              <h2 className="section-title">{categoryName} <span className="count">{entries.length}</span></h2>
              <div className="series-grid">
                {entries.map(([name, files]) => {
                  const count = files.filter(file => saved.get(file.id)?.complete || localProgress(file)).length;
                  const next = suggested(files);
                  const seen = files.filter(watched).length;
                  return <button key={name} className="series-card" onClick={() => change(name)}>
                    <Poster name={name} poster={info.get(name)?.poster} pc />
                    {count > 0 && <span className="pc-badge"><IconCheck/>{count} saved</span>}
                    <div className="series-meta">
                      <span className="series-name">{name}</span>
                      <small>{seen}/{files.length} watched · {size(files.reduce((n,f) => n + f.size, 0))}</small>
                      {next && next.number != null && <small className="pc-note">Next download · {label(next)}</small>}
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
            <div><small>{info.get(series)?.category}</small><h2>{series}</h2><small>{items.filter(watched).length}/{items.length} watched</small></div>
          </div>}
          {local && !items.length && <p className="sheet-empty">Your PC downloads will appear here. Finished episodes also appear in Library.</p>}
          {series && <div className="pc-select"><span>{items.length} episodes</span>
            <button className="btn" disabled={t.loading || !available.length} onClick={() => setChosen(selected.length === available.length ? [] : available.map(e => e.id))}>
              {selected.length && selected.length === available.length ? "Clear" : "Select all"}
            </button></div>}
          {series && suggested(items) && <button className="btn suggest" disabled={t.loading}
            onClick={() => setChosen([suggested(items)!.id])}>Select next · {label(suggested(items)!)}</button>}
          {items.map(item => {
            const copy = saved.get(item.id);
            const checked = chosen.includes(item.id);
            const file = remote.get(item.id) ?? item;
            const onDevice = !!copy?.complete || !!localProgress(file);
            const pending = queued.has(item.id);
            return <div key={item.id} className="pc-item">
              <button className="pc-row" disabled={local || t.loading || pending || onDevice}
                aria-pressed={onDevice || pending || checked}
                onClick={() => setChosen(checked ? chosen.filter(id => id !== item.id) : [...chosen, item.id])}>
                {local && <Poster name={item.series} poster={info.get(item.series)?.poster} small />}
                {!local && <span className="pc-check">{(checked || onDevice || pending) && <IconCheck />}</span>}
                <span><strong>{label(item)} · {size(item.size)}</strong>
                  <small>{item.name}</small>
                  <small className="pc-note">{watched(file) ? "Watched" : positionOf(file) >= 60 ? "Continue at " + formatTime(positionOf(file)) : "Unwatched"}
                    {onDevice ? " · In Library" : pending ? (t.active === item.id ? " · Downloading" : " · Queued") : copy ? " · " + size(copy.bytes) + " saved" : ""}
                  </small>
                </span>
              </button>
              {copy && !copy.complete && !pending && remote.has(item.id) &&
                <button className="btn" disabled={t.loading} onClick={() => download([item.id])}>{t.active ? "Queue" : "Resume"}</button>}
              {local && <button className="icon-btn danger" disabled={busy} aria-label={"Remove " + item.name} onClick={() => setRemove(item)}><IconTrash /></button>}
            </div>;
          })}
        </>}
      </main>
      {!!selected.length && !local && !t.loading && <button className="btn primary large pc-download" disabled={!room}
        onClick={() => { download(selected.map(e => e.id)); setChosen([]); }}>
        {room ? (t.active ? "Add to queue · " : queued.size ? "Resume + add " : "Download ") + selected.length : overBudget ? "Over budget" : "Not enough space"} · {size(bytes)}
      </button>}
      {remove && <div className="dialog-backdrop" onClick={() => setRemove(null)}>
        <div className="dialog" role="dialog" onClick={e => e.stopPropagation()}>
          <h3>Remove from this device?</h3><p>{remove.name}</p><p>The PC copy and watch progress will stay.</p>
          <div className="dialog-actions">
            <button className="btn" onClick={() => setRemove(null)}>Cancel</button>
            <button className="btn danger" onClick={() => { post({action: "removeDownload", ids: [remove.id]}); setRemove(null); }}>Remove</button>
          </div>
        </div>
      </div>}
    </div>
  );
}
