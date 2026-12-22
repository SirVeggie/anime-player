import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { connect, post, type Episode, type Folder, type NativeEvent } from "./bridge";
import { formatRemaining, groupSeries, isInProgress, isWatched, progressOf, seriesHue, type Series } from "./format";
import { IconBack, IconCheck, IconFolder, IconPlay, IconPlus, IconRefresh, IconTrash } from "./Icons";
import { Poster, CategoryBar, sections } from "./Collection";
import { PcLibrary, DownloadStatus, size } from "./PcLibrary";
import { SeriesSettings, removeLocal, type SeriesMenu, type LocalFiles } from "./SeriesSettings";
import type { Analysis, Removal, Transfer } from "./bridge";
import { Player, type PlayerSession } from "./Player";

interface Library {
  loaded: boolean;
  categories?: string[];
  folders: Folder[];
  episodes: Episode[];
  scanning: boolean;
  scanError?: string;
  autoSkip?: boolean;
}

export function App() {
  const [library, setLibrary] = useState<Library>({ loaded: false, folders: [], episodes: [], scanning: false });
  const [seriesName, setSeriesName] = useState<string | null>(null);
  const [foldersOpen, setFoldersOpen] = useState(false);
  const [confirmForget, setConfirmForget] = useState<Folder | null>(null);
  const [session, setSession] = useState<PlayerSession | null>(null);
  const [toast, setToast] = useState<string | null>(null);

  const [category, setCategory] = useState("");
  const [editing, setEditing] = useState(false);
  const [removeId, setRemove] = useState<string | null>(null);
  const remove = removeId ? library.episodes.find(ep => ep.id === removeId) : undefined;
  const downloaded = remove?.id.startsWith("pc-");
  const [menu, setMenu] = useState<SeriesMenu | null>(null);
  const [review, setReview] = useState<Removal>();
  const [analysis, setAnalysis] = useState<Analysis>();
  const pending = useRef<{ id: string; files: LocalFiles } | null>(null);
  const [busy, setBusy] = useState(false);
  const closeMenu = () => { if (!pending.current) { setMenu(null); setReview(undefined); } };
  const [pc, setPc] = useState(false);
  const [remoteSeries, setRemoteSeries] = useState<string | null>(null);
  const [transfer, setTransfer] = useState<Transfer>({ type: "transfer", message: "", free: 0 });
  const refreshPc = () => {
    setTransfer(t => ({ ...t, loading: true, message: "" }));
    post({ action: "pc" });
  };
  // Back handling reads the latest UI state without re-installing the bridge.
  const state = useRef({ seriesName, foldersOpen, confirmForget, session, pc, remoteSeries, editing, remove, menu });
  state.current = { seriesName, foldersOpen, confirmForget, session, pc, remoteSeries, editing, remove, menu };
  const playerBack = useRef<(() => boolean) | null>(null);

  const closePlayer = useCallback(() => {
    post({ action: "close" });
    setSession(null);
  }, []);

  const handle = useCallback((event: NativeEvent) => {
    switch (event.type) {
      case "removal": {
        const request = pending.current;
        if (!request) { setReview(event); break; }
        if (event.id !== request.id) break;
        pending.current = null;
        setBusy(false);
        closeMenu();
        if (event.moved && event.moved === event.count) {
          removeLocal(request.files);
          setToast("PC videos moved to Trash. Removing local files.");
        } else {
          setToast(event.message ?? `Moved ${event.moved} of ${event.count} PC videos. Local files kept.`);
        }
        post({action:"pc"});
        break;
      }
      case "analysis":
        setAnalysis(event);
        if (event.state === "done") {
          setToast("OP/ED detection finished. Refreshing markers.");
          post({action:"pc"});
        }
        break;
      case "transfer":
        setTransfer(t => ({ ...event, categories: event.categories ?? t.categories, series: event.series ?? t.series, catalog: event.catalog ?? t.catalog, saved: event.saved ?? t.saved }));
        break;
      case "library":
        setLibrary({ loaded: true, categories: event.categories, folders: event.folders, episodes: event.episodes, scanning: event.scanning, scanError: event.scanError, autoSkip: event.autoSkip });
        break;
      case "player":
        setSession((s) => s?.id === event.id ? { ...s, state: event, receivedAt: performance.now() } : s);
        break;
      case "closed":
        setSession(null);
        break;
      case "error":
        if (state.current.session) setSession((s) => (s ? { ...s, error: event.message } : s));
        else setToast(event.message);
        break;
      case "back": {
        const s = state.current;
        if (s.session) {
          if (!playerBack.current?.()) closePlayer();
        } else if (s.remove) setRemove(null);
        else if (s.menu) closeMenu();
        else if (s.editing) setEditing(false);
        else if (s.confirmForget) setConfirmForget(null);
        else if (s.foldersOpen) setFoldersOpen(false);
        else if (s.remoteSeries) setRemoteSeries(null);
        else if (s.pc) setPc(false);
        else if (s.seriesName) setSeriesName(null);
        else post({ action: "exit" });
        break;
      }
    }
  }, [closePlayer]);

  useEffect(() => connect(handle), [handle]);

  useEffect(() => {
    if (analysis?.state !== "running") return;
    const timer = window.setTimeout(() => post({action:"analysis", id:analysis.id, start:false}), 4000);
    return () => clearTimeout(timer);
  }, [analysis]);

  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), 4500);
    return () => clearTimeout(t);
  }, [toast]);

  useEffect(() => {
    document.documentElement.classList.toggle("playing", session !== null);
  }, [session]);

  const setAutoSkip = useCallback((enabled: boolean) => {
    setLibrary(l => ({ ...l, autoSkip: enabled }));
    post({ action: "autoSkip", enabled });
  }, []);

  const play = useCallback((ep: Episode) => {
    setSession({ id: ep.id, state: null, error: null, receivedAt: performance.now() });
    post({ action: "play", id: ep.id });
  }, []);

  const series = useMemo(() => groupSeries(library.episodes).sort((a, b) => b.updated - a.updated || a.name.localeCompare(b.name)), [library.episodes]);
  const current = seriesName ? series.find((s) => s.name === seriesName) ?? null : null;

  useEffect(() => {
    if (seriesName && !current) { setSeriesName(null); closeMenu(); }
    if (removeId && !remove) setRemove(null);
  }, [seriesName, current, removeId, remove]);

  if (session) {
    const ep = library.episodes.find((e) => e.id === session.id) ?? null;
    const list = ep ? series.find((s) => s.name === ep.series)?.episodes ?? [] : [];
    const idx = ep ? list.findIndex((e) => e.id === ep.id) : -1;
    const next = idx >= 0 && idx + 1 < list.length ? list[idx + 1] : null;
    return (
      <Player
        key={session.id}
        session={session}
        episode={ep}
        autoSkip={!!library.autoSkip}
        setAutoSkip={setAutoSkip}
        onPrevious={idx > 0 ? () => play(list[idx - 1]) : undefined}
        onClose={closePlayer}
        onNext={next ? () => play(next) : undefined}
        backRef={playerBack}
      />
    );
  }

  return (
    <div className="app">
      {pc ? (
        <PcLibrary episodes={library.episodes} transfer={transfer} series={remoteSeries} select={setRemoteSeries}
          refresh={refreshPc} close={() => setPc(false)}
          download={ids => {
            setTransfer(t => {
              const queued = [...new Set([...(t.queued ?? []), ...ids])];
              return {...t, queued, active:t.active ?? queued[0], number:t.active ? t.number : 1,
                total:queued.length + (t.active ? (t.number ?? 1)-1 : 0), bytes:t.active ? t.bytes : t.saved?.find(f=>f.id===queued[0])?.bytes ?? 0, message:""};
            });
            post({ action: "download", ids });
          }} />
      ) : current ? (
        <SeriesView settings={() => setMenu("settings")} transfer={transfer} remove={setRemove} edit={() => setEditing(true)} series={current} onBack={() => setSeriesName(null)} onPlay={play} />
      ) : (
        <LibraryView
          category={category} changeCategory={setCategory}
          library={library}
          series={series}
          onOpenSeries={setSeriesName}
          onPlay={play}
          transfer={transfer}
          onPc={() => {
            setPc(true);
            if (!transfer.active && !transfer.loading && !transfer.queued?.length) refreshPc();
          }}
          onFolders={() => setFoldersOpen(true)}
        />
      )}

      {remove && <div className="dialog-backdrop" onClick={() => setRemove(null)}>
        <div className="dialog" role="alertdialog" onClick={e => e.stopPropagation()}>
          <h3>{downloaded ? "Remove download?" : "Delete original video?"}</h3>
          <p className="delete-file">{remove.filePath ?? remove.name ?? remove.title}</p>
          {downloaded ? <p>Only the downloaded copy on this device will be removed. Your PC file and watch progress will stay intact.</p> : <>
            <p><strong>This may be your only copy.</strong> Deleting the original file from its folder affects every app that uses it. You can’t undo this here.</p>
            {!remove.writable && <p>Select the same folder in Android to allow changes. You’ll confirm deletion separately.</p>}
          </>}
          <div className="dialog-actions">
            <button className="btn" onClick={() => setRemove(null)}>Cancel</button>
            {!downloaded && !remove.writable ?
              <button className="btn primary" onClick={() => post({action:"grantFolder", id:remove.id})}>Grant access</button> :
              <button className="btn danger" onClick={() => {
                if (downloaded) post({action:"removeDownload", ids:[remove.id.slice(3)]});
                else post({action:"deleteOriginal", id:remove.id});
                setRemove(null);
              }}>{downloaded ? "Remove" : "Delete file"}</button>}
          </div>
        </div>
      </div>}

      {menu && current && <Sheet title={menu === "settings" ? "Series settings" : menu === "device" ? "Remove from device?" : "Delete series?"} onClose={closeMenu}>
        <SeriesSettings autoSkip={!!library.autoSkip} setAutoSkip={setAutoSkip} series={current} transfer={transfer} menu={menu} change={setMenu}
          analysis={analysis} review={review} busy={busy} refresh={refreshPc}
          detect={id => {
            setAnalysis({type:"analysis",id,state:"waiting",message:"Contacting PC…"});
            post({action:"analysis",id,start:true});
          }}
          check={id => { setReview(undefined); post({action:"removal",id}); }}
          confirm={(files,remote) => {
            if (!remote) { removeLocal(files); closeMenu(); return; }
            if (!remote.token || pending.current) return;
            pending.current = {id:remote.id, files};
            setBusy(true);
            post({action:"removal",id:remote.id,token:remote.token});
          }}/>
      </Sheet>}

      {editing && current && <Sheet title="Category on this device" onClose={() => setEditing(false)}>
        <CategoryPicker series={current} categories={library.categories ?? []} save={value => {
          post({action: "assignCategory", series: current.name, category: value});
          setCategory("");
          setEditing(false);
        }} />
      </Sheet>}

      {foldersOpen && (
        <Sheet title="Folders" onClose={() => setFoldersOpen(false)}>
          {library.folders.length === 0 ? (
            <p className="sheet-empty">No folders yet. Add one that holds your anime.</p>
          ) : (
            <ul className="folder-list">
              {library.folders.map((f) => (
                <li key={f.id} className="folder-row">
                  <span className="folder-icon"><IconFolder /></span>
                  <span className="folder-name">{f.name}</span>
                  <button className="icon-btn danger" aria-label={`Forget ${f.name}`} onClick={() => setConfirmForget(f)}>
                    <IconTrash />
                  </button>
                </li>
              ))}
            </ul>
          )}
          <div className="sheet-actions">
            <button className="btn" disabled={library.scanning || library.folders.length === 0} onClick={() => post({ action: "scan" })}>
              <IconRefresh /> {library.scanning ? "Scanning…" : "Rescan"}
            </button>
            <button className="btn primary" onClick={() => post({ action: "addFolder" })}>
              <IconPlus /> Add folder
            </button>
          </div>
          <StorageSettings transfer={transfer} />
          <button className="btn" style={{marginTop: 16, width: "100%"}} onClick={() => post({ action: "update" })}>Check for updates</button>
        </Sheet>
      )}

      {confirmForget && (
        <div className="dialog-backdrop" onClick={() => setConfirmForget(null)}>
          <div className="dialog" role="alertdialog" onClick={(e) => e.stopPropagation()}>
            <h3>Forget “{confirmForget.name}”?</h3>
            <p>Its episodes leave the library. Files on the device are not touched.</p>
            <div className="dialog-actions">
              <button className="btn" onClick={() => setConfirmForget(null)}>Cancel</button>
              <button
                className="btn danger"
                onClick={() => {
                  post({ action: "forget", id: confirmForget.id });
                  setConfirmForget(null);
                }}
              >
                Forget
              </button>
            </div>
          </div>
        </div>
      )}

      {toast && (
        <div className="toast" role="status" onClick={() => setToast(null)}>
          {toast}
        </div>
      )}
    </div>
  );
}

function StorageSettings({ transfer: t }: { transfer: Transfer }) {
  const gib = 2 ** 30;
  const [budget, setBudget] = useState(String((t.budget ?? 0)/gib));
  const [reserve, setReserve] = useState(String((t.reserve ?? 128*2**20)/gib));
  const used = (t.saved ?? []).reduce((n,f) => n + (f.id === t.active ? 0 : f.bytes),0) + (t.bytes ?? 0);
  const changed = Math.round(+budget*gib) !== (t.budget ?? 0) || Math.round(+reserve*gib) !== (t.reserve ?? 128*2**20);
  return <form className="storage" onSubmit={e => {
    e.preventDefault();
    post({action:"storage",budget:Math.round(+budget*gib), reserve:Math.round(+reserve*gib)});
  }}>
    <h3>Download storage</h3>
    <p>{size(used)} downloaded · {size(t.free)} free</p>
    <label>Budget (GiB) <input required type="number" step="any" min="0" max="100000" value={budget} onChange={e=>setBudget(e.target.value)}/></label>
    <label>Keep free (GiB) <input required type="number" step="any" min="0" max="100000" value={reserve} onChange={e=>setReserve(e.target.value)}/></label>
    <p>Zero budget means unlimited. Limits stop new downloads without deleting files.</p>
    <button className="btn" disabled={!changed || !!t.active}>{t.active ? "Pause downloads to edit" : changed ? "Save limits" : "Saved"}</button>
  </form>;
}

function CategoryPicker({ series, categories, save }: { series: Series; categories: string[]; save: (v: string) => void }) {
  const [name, setName] = useState("");
  const current = series.next;
  return <>
    <form className="category-new" onSubmit={e => { e.preventDefault(); if (name.trim()) save(name.trim()); }}>
      <input maxLength={60} placeholder="New category" value={name} onChange={e => setName(e.target.value)}/>
      <button className="btn primary" disabled={!name.trim()}>Add</button>
    </form>
    {["", ...new Set([...categories, "Uncategorised"])].map(value =>
      <button className="track-row" key={value} onClick={() => save(value)}>
        <span className="track-check">{(current.customCategory ? value === current.category : !value) && <IconCheck />}</span>
        {value || "Automatic · Follow PC"}
      </button>)}
  </>;
}

function LibraryView(props: {
  category: string;
  changeCategory: (v: string) => void;
  library: Library;
  series: Series[];
  onOpenSeries: (name: string) => void;
  onPlay: (ep: Episode) => void;
  onPc: () => void;
  transfer: Transfer;
  onFolders: () => void;
}) {
  const { library, series } = props;
  const groups = sections(series, library.categories ?? [], s => s.next.category);
  const selected = groups.some(([name]) => name === props.category) ? props.category : "";
  const continueList = useMemo(
    () => library.episodes.filter(ep => (!selected || ep.category === selected) && isInProgress(ep)).sort((a, b) => b.updated - a.updated).slice(0, 12),
    [library.episodes, selected],
  );

  let body;
  if (!library.loaded) {
    body = <div className="center-state"><div className="spinner" /></div>;
  } else if (library.folders.length === 0 && !library.episodes.length) {
    body = (
      <div className="center-state empty">
        <div className="empty-art"><IconFolder /></div>
        <h2>Your library is empty</h2>
        <p>Pick a folder with your anime. Episodes are grouped by name and resume where you left off.</p>
        <button className="btn primary large" onClick={() => post({ action: "addFolder" })}>
          <IconPlus /> Add folder
        </button>
      </div>
    );
  } else if (series.length === 0) {
    body = (
      <div className="center-state empty">
        {library.scanning ? (
          <>
            <div className="spinner" />
            <h2>Scanning folders…</h2>
            <p>Looking for video files.</p>
          </>
        ) : (
          <>
            <div className="empty-art"><IconFolder /></div>
            <h2>{library.scanError ? "Scan failed" : "No videos found"}</h2>
            <p>{library.scanError ?? "No supported video files were found in the selected folders."}</p>
            <div className="row-actions">
              <button className="btn" onClick={() => post({ action: "scan" })}><IconRefresh /> Rescan</button>
              <button className="btn primary" onClick={props.onFolders}><IconFolder /> Folders</button>
            </div>
          </>
        )}
      </div>
    );
  } else {
    body = (
      <>
        {library.scanError && <p role="alert">{library.scanError}</p>}
        {continueList.length > 0 && (
          <section className="section">
            <h2 className="section-title">Continue watching</h2>
            <div className="continue-row">
              {continueList.map((ep) => (
                <button key={ep.id} className="continue-card" onClick={() => props.onPlay(ep)}>
                  <Poster name={ep.series} art={ep.art} poster={ep.poster} small />
                  <div className="continue-info">
                    <span className="continue-series">{ep.series}</span>
                    <span className="continue-title">{ep.title}</span>
                    <span className="muted small">{formatRemaining(ep)}</span>
                  </div>
                  <Progress value={progressOf(ep)} />
                </button>
              ))}
            </div>
          </section>
        )}
        {groups.filter(([name]) => !selected || name === selected).map(([name, list]) => (
        <section className="section" key={name}>
          <h2 className="section-title">
            {name} <span className="count">{list.length}</span>
          </h2>
          <div className="series-grid">
            {list.map((s) => (
              <button key={s.name} className="series-card" onClick={() => props.onOpenSeries(s.name)}>
                <Poster name={s.name} art={s.next.art} poster={s.next.poster} />
                <div className="series-meta">
                  <span className="series-name">{s.name}</span>
                  <span className="muted small">
                    {s.watched === s.episodes.length ? "Watched" : `${s.watched}/${s.episodes.length} watched`}
                  </span>
                </div>
                <Progress value={s.episodes.length ? s.watched / s.episodes.length : 0} />
              </button>
            ))}
          </div>
        </section>))}
      </>
    );
  }

  return (
    <div className="view">
      <header className="topbar">
        <span className="library-koi" aria-hidden="true" />
        <h1>Library</h1>
        {library.scanning && library.loaded && <span className="scan-pill"><span className="dot" /> Scanning</span>}
        <div className="topbar-actions">
          <button className="btn pc-open" onClick={props.onPc} aria-label="PC downloads">
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
              <rect x="2" y="3" width="20" height="14" rx="2"/><path d="M12 17v4M7 21h10"/>
            </svg>{props.transfer.active ? "↓" : "PC"}
          </button>
          {library.folders.length > 0 && (
            <button className="icon-btn" aria-label="Rescan" disabled={library.scanning} onClick={() => post({ action: "scan" })}>
              <IconRefresh />
            </button>
          )}
          <button className="icon-btn" aria-label="Folders" onClick={props.onFolders}>
            <IconFolder />
          </button>
        </div>
      </header>
      <DownloadStatus t={props.transfer} open={props.onPc}/>
      {!props.transfer.active && !!props.transfer.queued?.length && <button className="btn queue-link" onClick={props.onPc}>Downloads stopped · {props.transfer.queued.length} pending · Review</button>}
      <CategoryBar groups={groups} value={selected} change={props.changeCategory} />
      <main key={selected} className="scroll">{body}</main>
    </div>
  );
}

function SeriesView({ settings, series, onBack, onPlay, edit, transfer, remove }: {
  settings: () => void; transfer: Transfer; remove: (id: string) => void; edit: () => void; series: Series; onBack: () => void; onPlay: (ep: Episode) => void }) {
  const next = series.next;
  const resume = isInProgress(next);
  return (
    <div className="view">
      <header className="topbar">
        <button className="icon-btn" aria-label="Back" onClick={onBack}><IconBack /></button>
        <h1 className="ellipsis">{series.name}</h1>
        <button className="icon-btn" aria-label="Series settings" onClick={settings}>
          <svg width="23" height="23" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
            <path d="M3 5h18M3 12h18M3 19h18"/>
          </svg>
        </button>
      </header>
      <main className="scroll">
        <div className="series-hero" style={{ "--hue": seriesHue(series.name) } as React.CSSProperties}>
          <Poster name={series.name} art={next.art} poster={next.poster} />
          <div className="hero-info">
            <button className="category-edit" onClick={edit}>{next.category || "Uncategorised"} ▾</button>
            <h2>{series.name}</h2>
            <p className="muted">
              {series.episodes.length} episode{series.episodes.length === 1 ? "" : "s"} · {series.watched} watched
            </p>
          </div>
          <button className="btn primary large" onClick={() => onPlay(next)}>
            <IconPlay /> {resume ? "Resume" : "Play"} <span className="btn-sub">{next.title}</span>
          </button>
        </div>
        <ol className="episode-list">
          {series.episodes.map((ep, i) => {
            const watched = isWatched(ep);
            const progress = progressOf(ep);
            return (
              <li key={ep.id} className={`episode-row${ep.id === next.id ? " is-next" : ""}${watched ? " watched" : ""}`}>
                <button className="episode-play" onClick={() => onPlay(ep)}>
                  <span className="ep-num">{watched ? <IconCheck /> : ep.number ?? i + 1}</span>
                  <span className="ep-body">
                    <span className="ep-title">{ep.title}</span>
                    <span className="muted small">
                      {watched ? "Watched" : isInProgress(ep) ? formatRemaining(ep) : ep.duration > 0 ? `${Math.round(ep.duration / 60)} min` : ""}
                    </span>
                  </span>
                </button>
                <button className="icon-btn danger" disabled={ep.id.startsWith("pc-") && !!transfer.active}
                  aria-label={(ep.id.startsWith("pc-") ? "Remove download " : "Delete original ") + ep.title}
                  onClick={() => remove(ep.id)}><IconTrash /></button>
                {progress > 0 && !watched && <Progress value={progress} />}
              </li>
            );
          })}
        </ol>
      </main>
    </div>
  );
}

function Progress({ value }: { value: number }) {
  return (
    <div className="progress">
      <div style={{ width: `${Math.round(value * 100)}%` }} />
    </div>
  );
}

function Sheet({ title, onClose, children }: { title: string; onClose: () => void; children: React.ReactNode }) {
  return (
    <div className="sheet-backdrop" onClick={onClose}>
      <div className="sheet" role="dialog" aria-label={title} onClick={(e) => e.stopPropagation()}>
        <div className="sheet-handle" />
        <h3 className="sheet-title">{title}</h3>
        {children}
      </div>
    </div>
  );
}
