import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { connect, post, type Episode, type Folder, type NativeEvent } from "./bridge";
import { formatRemaining, groupSeries, isAvailable, isInProgress, isWatched, progressOf, seriesHue, type Series } from "./format";
import { IconBack, IconCheck, IconClock, IconClose, IconDownload, IconFolder, IconPlay, IconPlus, IconRefresh, IconSearch, IconSort, IconTrash } from "./Icons";
import { DataPage, DownloadStatus, Nav, SettingsPage, Check, type Tab } from "./Pages";
import { DownloadSheet, placeNames, targetFor } from "./DownloadSheet";
import { isRemoteOnly, streamSource, unify, withCache } from "./unify";
import { continueWith, sortSeries, SORTS, type Sort } from "./sort";
import { Browse, Poster, CategoryBar, sections } from "./Collection";
import { Sheet } from "./Storage";
import { ScoreSheet, roundScore } from "./Score";
import { SeriesSettings, pcSeries, removeLocal, type SeriesMenu, type LocalFiles } from "./SeriesSettings";
import type { ScoreEvent, Streaming, SyncEvent, Analysis, LinkEvent, Removal, StorageEvent, Transfer, UpdateEvent } from "./bridge";
import { PairDialog } from "./Pairing";
import { Player, type PlayerSession } from "./Player";

/** A phone on its side. The width keeps out an upright phone with its keyboard open. Same query as in styles.css. */
const SHORT = window.matchMedia("(orientation: landscape) and (max-height: 500px) and (min-width: 560px)");
function useShort() {
  return useSyncExternalStore(changed => {
    SHORT.addEventListener("change", changed);
    return () => SHORT.removeEventListener("change", changed);
  }, () => SHORT.matches);
}

type Source = "all" | "local" | "pc";

const canPlay = (ep: Episode, online?: boolean) => isAvailable(ep) || !!streamSource(ep, online);

interface Library {
  history?: import("./bridge").History;
  chosen?: Record<string, string>;
  loaded: boolean;
  categories?: string[];
  folders: Folder[];
  episodes: Episode[];
  scanning: boolean;
  scanError?: string;
  autoSkip?: boolean;
  dimAway?: boolean;
  rotate?: boolean;
  screenOff?: boolean;
  skip?: number;
  sort?: Sort;
  flat?: Sort[];
  version?: string;
}

/** What the PC calls an episode and its series, so downloads can favour what is playing. */
const pcNames = (ep: Episode | null, list: Episode[]) => ({ pc: ep?.remote?.id, pcSeries: (ep?.remote ?? list.find(e => e.remote)?.remote)?.series });

export function App() {
  const [library, setLibrary] = useState<Library>({ loaded: false, folders: [], episodes: [], scanning: false });
  const [seriesName, setSeriesName] = useState<string | null>(null);
  const [returnTo, setReturnTo] = useState<string | null>(null);
  const [tab, setTab] = useState<Tab>("library");
  const [source, setSource] = useState<Source>("all");
  const [hideAway, setHideAway] = useState(false);
  const [query, setQuery] = useState("");
  const [picking, setPicking] = useState(false);
  const [confirmForget, setConfirmForget] = useState<Folder | null>(null);
  const [session, setSession] = useState<PlayerSession | null>(null);
  const [toast, setToast] = useState<string | null>(null);

  const [category, setCategory] = useState("");
  const [sorting, setSorting] = useState(false);
  const [editing, setEditing] = useState(false);
  const [removeId, setRemove] = useState<string | null>(null);
  const [streaming, setStreaming] = useState<Streaming>({ type: "streaming", quality: 0, limit: 8, preload: false, used: 0, cached: {}, complete: [] });
  const [sync, setSync] = useState<SyncEvent>();
  const [transfer, setTransfer] = useState<Transfer>({ type: "transfer", message: "" });
  const [storage, setStorage] = useState<StorageEvent>({ type: "storage", locations: [], destination: "app", smart: true, skipWatched: false });
  const remove = removeId ? library.episodes.find(ep => ep.id === removeId) : undefined;
  const downloaded = remove?.id.startsWith("pc-");
  const [menu, setMenu] = useState<SeriesMenu | null>(null);
  const [link, setLink] = useState<LinkEvent>({ type: "link", state: "none" });
  const [update, setUpdate] = useState<UpdateEvent>({ type: "update", hidden: true });
  const [review, setReview] = useState<Removal>();
  const [analysis, setAnalysis] = useState<Analysis>();
  const [scoring, setScoring] = useState<string | null>(null);
  const [score, setScore] = useState<ScoreEvent>();
  const pending = useRef<{ id: string; files: LocalFiles } | null>(null);
  const [busy, setBusy] = useState(false);
  const closeMenu = () => { if (!pending.current) { setMenu(null); setReview(undefined); } };
  const refreshPc = () => {
    setTransfer(t => ({ ...t, loading: true, message: "" }));
    post({ action: "pc" });
  };
  // Back handling reads the latest UI state without re-installing the bridge.
  const state = useRef({ seriesName, tab, picking, confirmForget, session, sorting, editing, remove, menu, link, scoring });
  state.current = { seriesName, tab, picking, confirmForget, session, sorting, editing, remove, menu, link, scoring };
  const playerBack = useRef<(() => boolean) | null>(null);
  const pageBack = useRef<(() => boolean) | null>(null);
  const sheetBack = useRef<(() => boolean) | null>(null);

  const controls = useRef(false);
  const mediaKeys = useRef<{ next?: () => void; previous?: () => void }>({});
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
      case "score":
        setScore(event);
        // The sheet shows it otherwise.
        if (event.saving && state.current.scoring !== event.id)
          setToast(event.state !== "ready" ? "The AniList score wasn’t confirmed. Open it again to check." : event.score ? `AniList score saved: ${roundScore(event.score)}` : "AniList score removed");
        break;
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
      case "streaming": setStreaming(event); break;
      case "storage":
        setStorage(event);
        break;
      case "sync": setSync(event); break;
      case "link":
        if (event.state === "removed" && state.current.link.state === "paired") setToast(`${event.name} removed this device. Pair it again in Data & Storage.`);
        setLink(event);
        break;
      case "update":
        setUpdate(event);
        break;
      case "library":
        setLibrary({ loaded: true, history: event.history, chosen: event.chosen, categories: event.categories, folders: event.folders, episodes: event.episodes, scanning: event.scanning, scanError: event.scanError, autoSkip: event.autoSkip, dimAway: event.dimAway, rotate: event.rotate, screenOff: event.screenOff, skip: event.skip, sort: event.sort, flat: event.flat, version: event.version });
        break;
      case "player":
        // Right after a quality change, the last events of the old stream can still arrive.
        setSession((s) => s?.id === event.id && (s.quality === undefined || s.quality === event.quality) ? { ...s, state: event, receivedAt: performance.now() } : s);
        break;
      case "closed":
        // With an id, playback was cut short. Show that episode's series.
        if (event.id) {
          if (state.current.session && state.current.session.id !== event.id) break;
          setReturnTo(event.id);
          setTab("library");
          setToast(event.message ?? null);
        }
        setSession(null);
        break;
      case "syncResult": setToast(event.message); break;
      case "error":
        if (state.current.session) setSession((s) => (s ? { ...s, error: event.message } : s));
        else setToast(event.message);
        break;
      case "media": mediaKeys.current[event.key]?.(); break;
      case "back": {
        const s = state.current;
        if (s.link.offer) post({ action: "dismissPair", id: s.link.offer.id });
        else if (s.session) {
          if (!playerBack.current?.()) closePlayer();
        } else if (s.remove) setRemove(null);
        else if (s.menu) closeMenu();
        else if (s.scoring) setScoring(null);
        else if (s.sorting) setSorting(false);
        else if (s.editing) setEditing(false);
        else if (s.confirmForget) setConfirmForget(null);
        else if (s.picking) { if (!sheetBack.current?.()) setPicking(false); }
        else if (pageBack.current?.()) break;
        else if (s.tab !== "library") setTab("library");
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

  const sort = library.sort ?? "watched";
  const flat = !!library.flat?.includes(sort);
  const grouped = useMemo(() => groupSeries(unify(library.episodes, withCache(transfer.catalog ?? [], streaming), transfer.series ?? [], library.history, library.chosen)),
    [library.episodes, transfer.catalog, transfer.series, library.history, library.chosen, streaming]);
  const recent = useMemo(() => JSON.stringify([...new Set(sortSeries(grouped, "watched").filter(s => s.updated > 0)
    .flatMap(s => s.episodes.flatMap(ep => ep.remote?.series ?? [])))]), [grouped]);
  useEffect(() => post({ action: "recent", series: JSON.parse(recent) }), [recent]);
  const series = useMemo(() => sortSeries(grouped, sort), [grouped, sort]);
  const titles = useMemo(() => new Map(grouped.map(s => [s.name, s.title])), [grouped]);
  // A series can take the PC's title while its page is open.
  const current = seriesName ? series.find(s => s.name === seriesName) ??
    series.find(s => s.episodes.some(ep => ep.localSeries === seriesName)) ?? null : null;
  const categories = useMemo(() => [...new Set([...library.categories ?? [], ...transfer.categories ?? []])], [library.categories, transfer.categories]);

  const download = useCallback((ids: string[], location: string) => {
    setTransfer(t => {
      const queued = [...new Set([...(t.queued ?? []), ...ids])];
      const targets = { ...Object.fromEntries(ids.map(id => [id, location])), ...t.targets };
      return { ...t, queued, targets, active: t.active ?? queued[0], number: t.active ? t.number : 1,
        total: queued.length + (t.active ? (t.number ?? 1) - 1 : 0),
        bytes: t.active ? t.bytes : t.saved?.find(f => f.id === queued[0])?.bytes ?? 0, message: "" };
    });
    post({ action: "download", ids, location });
  }, []);

  /** Which file to load ahead, and whether it will play in original quality. */
  const ahead = useCallback((next: Episode | undefined, save?: boolean) => {
    const file = next && streaming.preload && transfer.online && !isAvailable(next) ? next.remote : undefined;
    return file && { nextStream: file.id, nextOriginal: save || file.quality === 0 || !!transfer.queued?.includes(file.id) };
  }, [streaming.preload, transfer.online, transfer.queued]);

  const play = useCallback((ep: Episode, start = ep.start, save = false) => {
    const stream = streamSource(ep, transfer.online);
    if (!isAvailable(ep) && !stream) {
      setToast(!isRemoteOnly(ep) ? "Connect the drive with this episode to play it."
        : transfer.online === false ? "This episode is only on your PC, which can’t be reached right now." : "Refresh the PC library to stream this episode.");
      return;
    }
    if (!state.current.session) controls.current = false;
    setSession({ id: ep.id, stream, save, state: null, error: null, receivedAt: performance.now() });
    const from = series.find(s => s.name === ep.series);
    const list = from?.episodes ?? [];
    const index = list.findIndex(e => e.id === ep.id);
    if (save && from && stream && transfer.online && !transfer.queued?.includes(stream)) download([stream], targetFor(from, storage));
    const original = save || ep.remote?.quality === 0 || (!!stream && transfer.queued?.includes(stream));
    post({ action: "play", id: ep.id, title: ep.title, series: from?.title, ...pcNames(ep, list), start, stream, original, ...ahead(index >= 0 ? list[index + 1] : undefined, save) });
  }, [transfer.online, transfer.queued, series, ahead, download, storage]);

  useEffect(() => {
    if (!returnTo || !library.loaded) return;
    const found = series.find(s => s.episodes.some(e => e.id === returnTo || e.copies?.some(c => c.id === returnTo)));
    if (found) setSeriesName(found.name);
    setReturnTo(null);
  }, [returnTo, library.loaded, series]);

  useEffect(() => {
    if (seriesName && !current) { setSeriesName(null); setScoring(null); closeMenu(); }
    if (removeId && !remove) setRemove(null);
  }, [seriesName, current, removeId, remove]);

  mediaKeys.current = {};
  if (session) {
    const is = (e: Episode) => e.id === session.id || (!!session.stream && e.remote?.id === session.stream) || !!e.copies?.some(c => c.id === session.id);
    const playing = series.find(s => s.episodes.some(is));
    const list = playing?.episodes ?? [];
    const idx = list.findIndex(is);
    const ep = list[idx] ?? null;
    // Never jump over an episode that isn't here.
    const next = idx >= 0 && idx + 1 < list.length && canPlay(list[idx + 1], transfer.online) ? list[idx + 1] : null;
    // The same setting as on the settings page. The stream starts again where it was.
    const setQuality = (quality: Streaming["quality"], start: number | undefined, paused: boolean) => {
      setStreaming(s => ({ ...s, quality }));
      // Picking a lower one means the connection is too slow to also download what follows.
      const save = session.save && quality === 0;
      setSession({ id: session.id, stream: session.stream, save, quality, state: null, error: null, receivedAt: performance.now() });
      post({ action: "streaming", quality, preload: streaming.preload, limit: streaming.limit });
      post({ action: "play", id: session.id, title: ep?.title, series: playing?.title, ...pcNames(ep, list), stream: session.stream, start, paused, original: quality === 0, ...ahead(list[idx + 1], save) });
    };
    const onPrevious = idx > 0 && canPlay(list[idx - 1], transfer.online) ? () => play(list[idx - 1], undefined, session.save) : undefined;
    const onNext = next ? () => play(next, undefined, session.save) : undefined;
    mediaKeys.current = { next: onNext, previous: onPrevious };
    return <>
      <Player
        key={session.id}
        session={session}
        episode={ep}
        series={playing?.title ?? ""}
        skip={library.skip ?? 10}
        autoSkip={!!library.autoSkip}
        setAutoSkip={setAutoSkip}
        setQuality={session.stream ? setQuality : undefined}
        onPrevious={onPrevious}
        onClose={closePlayer}
        onEnd={() => {
          // Whatever was watched of it before, the next episode follows from its beginning.
          if (next && (isAvailable(next) || session.stream || session.save || next.remote?.ready)) return play(next, 0, session.save);
          if (playing) setSeriesName(playing.name);
          setTab("library");
          closePlayer();
        }}
        controls={controls}
        onNext={onNext}
        backRef={playerBack}
      />
      {link.offer && <PairDialog key={link.offer.id} offer={link.offer} />}
    </>;
  }

  return (
    <div className={library.dimAway === false ? "app no-dim" : "app"}>
      <Nav tab={tab} busy={!!transfer.active} update={!!update.version} change={t => { if (t === tab && t === "library") setSeriesName(null); setTab(t); }}/>
      {tab === "data" ? (
        <DataPage sync={sync} titles={titles} link={link} backRef={pageBack} transfer={transfer} storage={storage} folders={library.folders} scanning={library.scanning}
          refresh={refreshPc} resume={(ids, location = storage.destination) => download(ids, location)} forget={setConfirmForget}/>
      ) : tab === "settings" ? (
        <SettingsPage streaming={streaming} version={library.version} update={update.version} backRef={pageBack} dimAway={library.dimAway !== false}
          skip={library.skip ?? 10} setSkip={seconds => { setLibrary(l => ({ ...l, skip: seconds })); post({ action: "skip", seconds }); }}
          rotate={library.rotate !== false} setRotate={enabled => { setLibrary(l => ({ ...l, rotate: enabled })); post({ action: "rotate", enabled }); }}
          screenOff={!!library.screenOff} setScreenOff={enabled => { setLibrary(l => ({ ...l, screenOff: enabled })); post({ action: "screenOff", enabled }); }}
          setDimAway={enabled => { setLibrary(l => ({ ...l, dimAway: enabled })); post({ action: "dimAway", enabled }); }} autoSkip={!!library.autoSkip} setAutoSkip={setAutoSkip} skipWatched={storage.skipWatched}
          smart={storage.smart} setSmart={enabled => { setStorage(s => ({ ...s, smart: enabled })); post({ action: "smart", enabled }); }}
          setSkipWatched={enabled => { setStorage(s => ({ ...s, skipWatched: enabled })); post({ action: "skipWatched", enabled }); }}/>
      ) : current ? (
        <SeriesView score={score} openScore={id => { setScore(undefined); setScoring(id); }} settings={() => setMenu("settings")} transfer={transfer} storage={storage} remove={setRemove} edit={() => setEditing(true)}
          series={current} source={source} hideAway={hideAway} showAll={() => setSource("all")}
          onBack={() => setSeriesName(null)} onPlay={play} pick={() => setPicking(true)}
          saveAndPlay={ep => play(ep, ep.start, true)}
          fetch={ep => download([ep.remote!.id], targetFor(current, storage))} />
      ) : (
        <LibraryView
          category={category} changeCategory={setCategory}
          source={source} changeSource={setSource} hideAway={hideAway} setHideAway={setHideAway}
          query={query} setQuery={setQuery} categories={categories}
          library={library}
          series={series}
          titles={titles}
          flat={flat}
          onSort={() => setSorting(true)}
          onOpenSeries={setSeriesName}
          onPlay={play}
          transfer={transfer}
          refresh={() => {
            if (library.folders.length) post({ action: "scan" });
            if (link.state === "paired" && !transfer.active && !transfer.loading) refreshPc();
          }}
          onData={() => setTab("data")}
          paired={link.state === "paired"}
          update={update.hidden ? undefined : update.version}
          onUpdate={() => setTab("settings")}
        />
      )}

      {picking && current && <DownloadSheet series={current} storage={storage} transfer={transfer} start={download} backRef={sheetBack} close={() => setPicking(false)}/>}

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
        <SeriesSettings series={current} transfer={transfer} menu={menu} change={setMenu}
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

      {scoring && current && <Sheet title="AniList score" onClose={() => setScoring(null)}>
        <ScoreSheet id={scoring} title={current.title} pc={link.name ?? "your PC"} answer={score} close={() => setScoring(null)}/>
      </Sheet>}

      {sorting && <Sheet title="Sort by" onClose={() => setSorting(false)}>
        {SORTS.map(([value, label]) => <button className="track-row" key={value} aria-pressed={value === sort} onClick={() => {
          setLibrary(l => ({ ...l, sort: value }));
          post({ action: "sort", value });
        }}><span className="track-check">{value === sort && <IconCheck />}</span>{label}</button>)}
        <div className="sort-flat"><Check label="Mix categories" note="Shows everything in one grid on the All tab. Remembered for each sorting." on={flat} change={enabled => {
          setLibrary(l => ({ ...l, flat: [...(l.flat ?? []).filter(s => s !== sort), ...(enabled ? [sort] : [])] }));
          post({ action: "flat", sort, enabled });
        }}/></div>
      </Sheet>}

      {editing && current && <Sheet title={onPc(current) ? "Category" : "Category on this device"} onClose={() => setEditing(false)}>
        <CategoryPicker series={current} shared={onPc(current)} categories={categories} save={value => {
          const names = new Set(current.episodes.flatMap(ep => ep.copies ?? [ep]).map(ep => ep.localSeries).filter(n => n != null));
          // The name on the PC, for episodes without a copy here.
          if (onPc(current)) names.add(current.name);
          for (const series of names) post({action: "assignCategory", series, category: value});
          setCategory("");
          setEditing(false);
        }} />
      </Sheet>}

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

      {link.offer && <PairDialog key={link.offer.id} offer={link.offer} />}

      {toast && (
        <div className="toast" role="status" onClick={() => setToast(null)}>
          {toast}
        </div>
      )}
    </div>
  );
}

/** Whether the paired PC has this series, so a category applies there too. */
const onPc = (s: Series) => s.episodes.some(ep => ep.remote?.episodeId);

function CategoryPicker({ series, shared, categories, save }: { series: Series; shared: boolean; categories: string[]; save: (v: string) => void }) {
  const [name, setName] = useState("");
  const current = series.next;
  return <>
    <form className="category-new" onSubmit={e => { e.preventDefault(); if (name.trim()) save(name.trim()); }}>
      <input maxLength={60} placeholder="New category" value={name} onChange={e => setName(e.target.value)}/>
      <button className="btn primary" disabled={!name.trim()}>Add</button>
    </form>
    {shared && <p className="sheet-note">Changes on your PC too.</p>}
    {(shared ? categories : ["", ...new Set([...categories, "Uncategorised"])]).map(value =>
      <button className="track-row" key={value} onClick={() => save(value)}>
        <span className="track-check">{(shared || current.customCategory ? value === current.category : !value) && <IconCheck />}</span>
        {value || "Automatic · Follow PC"}
      </button>)}
  </>;
}

/** What a source filter keeps of a series. */
function visible(ep: Episode, source: Source, hideAway: boolean): boolean {
  if (source === "pc") return !!ep.remote;
  return source === "all" || (!isRemoteOnly(ep) && (!hideAway || isAvailable(ep)));
}

type SlotState = "none" | "get" | "paused" | "waiting" | "active" | "here";

/**
 * The control at the end of an episode row. Its icons are stacked and fade into each other,
 * and one disc stays put from waiting through downloading.
 */
function EpisodeSlot({ state, value, title, get, trash }: {
  state: SlotState; value: number; title: string; get?: () => void;
  trash: { label: string; disabled: boolean; run: () => void };
}) {
  const [{ now, from }, setShown] = useState({ now: state, from: state });
  useEffect(() => {
    const show = () => setShown(s => s.now === state ? s : { now: state, from: s.now });
    // A finished file leaves the queue just before the library lists it. Keep the full disc until then.
    if (now !== "active" || state !== "get") return show();
    const timer = setTimeout(show, 1200);
    return () => clearTimeout(timer);
  }, [state, now]);
  const finished = now === "here" && from === "active";
  const last = useRef(0);
  if (state === "active") last.current = Math.min(1, Math.max(0, value));
  const fill = finished ? 1 : now === "active" ? last.current : 0;
  const layer = (on: boolean) => `slot-layer${on ? " on" : ""}`;
  return <span className={`slot${finished ? " finished" : ""}`} {...(now === "active" && {
    role: "progressbar", "aria-label": "Downloading " + title, "aria-valuemin": 0, "aria-valuemax": 100, "aria-valuenow": Math.floor(100 * fill) })}>
    {get && <>
      <span className={layer(now === "get")} inert={now !== "get"}>
        <button className="icon-btn get" aria-label={"Download " + title} onClick={get}><IconDownload /></button></span>
      <span className={layer(now === "paused")} aria-hidden><IconClock /></span>
      <span className={`disc ${layer(now === "waiting" || now === "active")}`} aria-hidden>
        <svg viewBox="0 0 24 24">
          <circle className="disc-base" cx="12" cy="12" r="10" />
          {/* A stroke as wide as its radius draws a solid wedge. WebView measures so small a circle a
              couple of percent short, so the dash hides fully before the start and ends past the full turn. */}
          <circle className="disc-fill" cx="12" cy="12" r="5" pathLength="100" strokeDasharray="104 200" strokeDashoffset={104.5 - 104 * fill} />
          <g className={now === "waiting" ? "disc-arc on" : "disc-arc"}><circle cx="12" cy="12" r="8.75" pathLength="100" /></g>
        </svg></span>
    </>}
    <span className={layer(now === "here")} inert={now !== "here"}>
      <button className="icon-btn quiet" disabled={trash.disabled} aria-label={trash.label} onClick={trash.run}><IconTrash /></button></span>
  </span>;
}

function availability(s: Series): string {
  if (!s.local) return "PC only";
  if (!s.playable) return "Drive not connected";
  return s.playable === s.episodes.length ? "" : `${s.playable} of ${s.episodes.length} local`;
}

function LibraryView(props: {
  category: string;
  changeCategory: (v: string) => void;
  categories: string[];
  source: Source;
  changeSource: (s: Source) => void;
  hideAway: boolean;
  setHideAway: (on: boolean) => void;
  query: string;
  setQuery: (q: string) => void;
  library: Library;
  series: Series[];
  titles: Map<string, string>;
  /** Mix the categories on the All tab. */
  flat: boolean;
  onSort: () => void;
  onOpenSeries: (name: string) => void;
  onPlay: (ep: Episode) => void;
  transfer: Transfer;
  refresh: () => void;
  onData: () => void;
  paired: boolean;
  /** A newer version to mention, until the user closes the notice. */
  update?: string;
  onUpdate: () => void;
}) {
  const { library, source, hideAway, transfer } = props;
  const [searching, setSearching] = useState(!!props.query);
  const words = props.query.trim().toLowerCase();
  const series = useMemo(() => props.series.filter(s => s.episodes.some(ep => visible(ep, source, hideAway)) &&
    (!words || s.title.toLowerCase().includes(words) || s.name.toLowerCase().includes(words) || s.episodes.some(ep => ep.localSeries?.toLowerCase().includes(words)))),
    [props.series, source, hideAway, words]);
  const groups = sections(series, props.categories, s => s.next.category);
  const selected = groups.some(([name]) => name === props.category) ? props.category : "";
  const continueList = useMemo(() => words ? [] : continueWith(series, (ep: Episode) =>
    (!selected || ep.category === selected) && visible(ep, source, hideAway), isInProgress, isWatched).slice(0, 12), [series, selected, source, hideAway, words]);
  const online = !!transfer.online;
  const short = useShort();

  let body;
  if (!library.loaded) {
    body = <div className="center-state"><div className="spinner" /></div>;
  } else if (!props.series.length) {
    body = (
      <div className="center-state empty">
        <div className="empty-art"><IconFolder /></div>
        {library.scanning || transfer.loading ? <><div className="spinner" /><h2>Looking for videos…</h2></> : <>
          <h2>{library.scanError ? "Scan failed" : "Your library is empty"}</h2>
          <p>{library.scanError ?? "Add a folder on this device, an SD card or a USB drive, or pair with Kinokoi on your PC."}</p>
          {transfer.online === false && transfer.message && <p>{transfer.message}</p>}
          <div className="row-actions">
            {props.paired ? <button className="btn" onClick={props.refresh}><IconRefresh /> Connect to PC</button> :
              <button className="btn" onClick={props.onData}>Pair a PC</button>}
            <button className="btn primary" onClick={() => post({ action: "addFolder" })}><IconPlus /> Add folder</button>
          </div>
        </>}
      </div>
    );
  } else if (!series.length) {
    body = <div className="center-state empty">
      <h2>{words ? "No matches" : source === "local" ? "Nothing local" : "Nothing from the PC yet"}</h2>
      <p>{words ? "Try another title or filter." : source === "local" ? "Download something, or connect a drive with videos." : props.paired ? "Start Kinokoi on the PC, then refresh." : "Pair with Kinokoi on your PC in Data & Storage."}</p>
    </div>;
  } else {
    body = (
      <>
        {library.scanError && <p role="alert">{library.scanError}</p>}
        {continueList.length > 0 && (
          <section className="section">
            <h2 className="section-title">Continue watching</h2>
            <div className="continue-row">
              {continueList.map(({ series: s, ep }) => (
                <button key={ep.id} className={`continue-card${canPlay(ep, online) ? "" : " unavailable"}`}
                  onClick={() => canPlay(ep, online) ? props.onPlay(ep) : props.onOpenSeries(s.name)}>
                  <Poster name={s.title} art={ep.art} poster={ep.poster} pc={online} small />
                  <div className="continue-info">
                    <span className="continue-series">{s.title}</span>
                    <span className="continue-title">{ep.title}</span>
                    <span className="muted small">{isInProgress(ep) ? formatRemaining(ep) : "Up next"}{isAvailable(ep) ? "" : ep.remote?.ready ? " · Cached" : isRemoteOnly(ep) ? " · PC only" : " · Drive not connected"}</span>
                  </div>
                  <Progress value={progressOf(ep)} />
                </button>
              ))}
            </div>
          </section>
        )}
        {(props.flat && !selected ? [["All series", series] as const] : groups.filter(([name]) => !selected || name === selected)).map(([name, list]) => (
        <section className="section" key={name}>
          <h2 className="section-title">
            {name} <span className="count">{list.length}</span>
          </h2>
          <div className="series-grid">
            {list.map((s) => (
              <button key={s.name} className={`series-card${s.playable || s.episodes.some(e => canPlay(e, online)) ? "" : " unavailable"}`} onClick={() => props.onOpenSeries(s.name)}>
                <Poster name={s.title} art={s.episodes.find(ep => ep.art)?.art} poster={s.next.poster} pc={online} />
                <div className="series-meta">
                  <span className="series-name">{s.title}</span>
                  <span className="muted small">
                    {[s.watched === s.episodes.length ? "Watched" : `${s.watched}/${s.episodes.length} watched`, availability(s)].filter(Boolean).join(" · ")}
                  </span>
                </div>
                <Progress value={s.watched / s.episodes.length} />
              </button>
            ))}
          </div>
        </section>))}
      </>
    );
  }

  const sources = <div className="sources">
    <div className="segmented" role="group" aria-label="Show">
      {([["all", "All"], ["local", "Local"], ["pc", "PC"]] as const).map(([id, label]) =>
        <button key={id} aria-pressed={source === id} onClick={() => props.changeSource(id)}>{label}</button>)}
    </div>
    {source === "local" && <button className="chip" aria-pressed={hideAway} onClick={() => props.setHideAway(!hideAway)}>Hide unavailable</button>}
  </div>;

  return (
    <div className="view">
      <header className="topbar library-bar">
        <span className="library-koi" aria-hidden="true" />
        {searching ? <input type="search" className="search" autoFocus placeholder="Search series" value={props.query}
          onChange={e => props.setQuery(e.target.value)} onBlur={() => { if (!props.query) setSearching(false); }}/> : <h1>Library</h1>}
        {short && sources}
        {library.scanning && library.loaded && <span className="scan-pill"><span className="dot" /> Scanning</span>}
        <div className="topbar-actions">
          <button className="icon-btn" aria-label={searching ? "Clear search" : "Search"} aria-pressed={searching}
            onClick={() => { props.setQuery(""); setSearching(!searching); }}><IconSearch /></button>
          <button className="icon-btn" aria-label="Sort" onClick={props.onSort}><IconSort /></button>
          <button className="icon-btn" aria-label="Refresh" disabled={library.scanning || !!transfer.loading} onClick={props.refresh}>
            <IconRefresh />
          </button>
        </div>
      </header>
      {props.update && <div className="notice">
        <button className="notice-open" onClick={props.onUpdate}>Kinokoi {props.update} is available</button>
        <button className="icon-btn" aria-label="Close" onClick={() => post({ action: "hideUpdate" })}><IconClose /></button>
      </div>}
      {!short && <DownloadStatus t={transfer} titles={props.titles} open={props.onData}/>}
      {!transfer.active && !!transfer.queued?.length && <button className="btn queue-link" onClick={props.onData}>Downloads stopped · {transfer.queued.length} pending · Review</button>}
      {!short && sources}
      <Browse page={selected + source} bar={groups.length > 1 && <CategoryBar groups={groups} value={selected} change={props.changeCategory} />}>{body}</Browse>
    </div>
  );
}

function SeriesView({ score, openScore, settings, series, source, hideAway, showAll, onBack, onPlay, edit, transfer, storage, remove, pick, fetch, saveAndPlay }: {
  score?: ScoreEvent; openScore: (id: string) => void;
  saveAndPlay: (ep: Episode) => void;
  settings: () => void; transfer: Transfer; storage: StorageEvent; remove: (id: string) => void; edit: () => void; series: Series;
  source: Source; hideAway: boolean; showAll: () => void; onBack: () => void; onPlay: (ep: Episode) => void; pick: () => void; fetch: (ep: Episode) => void;
}) {
  const next = series.next;
  const resume = isInProgress(next);
  const rows = series.episodes.filter(ep => visible(ep, source, hideAway));
  const queued = new Set(transfer.queued);
  const keys = new Set<string>();
  const partial = new Map(transfer.saved?.filter(f => !f.complete).map(f => [f.id, f]));
  const here = availability(series);
  const { id: pcId } = pcSeries(series, transfer);
  // The native side opens AniList links in the browser.
  const site = series.anilist && { href: `https://anilist.co/anime/${series.anilist}`, target: "_blank", rel: "noreferrer" };
  const cover = <Poster name={series.title} art={series.episodes.find(ep => ep.art)?.art} poster={next.poster} pc={!!transfer.online} />;
  const stream = streamSource(next, transfer.online);
  const saving = !!stream && queued.has(stream);
  const fetchable = !canPlay(next, transfer.online) && !!next.remote && !queued.has(next.remote.id);
  return (
    <div className="view">
      <header className="topbar">
        <button className="icon-btn" aria-label="Back" onClick={onBack}><IconBack /></button>
        <h1 className="ellipsis">{series.title}</h1>
        <button className="icon-btn" aria-label="Series settings" onClick={settings}>
          <svg width="23" height="23" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
            <path d="M3 5h18M3 12h18M3 19h18"/>
          </svg>
        </button>
      </header>
      <main className="scroll">
        <div className="series-hero" style={{ "--hue": seriesHue(series.title) } as React.CSSProperties}>
          {site ? <a className="hero-cover" aria-label={`Open ${series.title} on AniList`} {...site}>{cover}</a> : cover}
          <div className="hero-info">
            <div className="hero-chips">
            {series.local || onPc(series) ? <button className="category-edit" onClick={edit}>{next.category || "Uncategorised"} ▾</button> :
              <span className="muted">{next.category || "Uncategorised"}</span>}
            {pcId && <button className="category-edit" onClick={() => openScore(pcId)}>{score?.id === pcId && score.state === "ready" && score.score ? `Score ${roundScore(score.score)}` : "Score"} ▾</button>}
            </div>
            <h2>{site ? <a {...site}>{series.title}</a> : series.title}</h2>
            <p className="muted">
              {[`${series.episodes.length} episode${series.episodes.length === 1 ? "" : "s"}`, `${series.watched} watched`, here].filter(Boolean).join(" · ")}
            </p>
          </div>
          <div className="hero-actions">
            {fetchable ? <button className="btn primary large" onClick={() => fetch(next)}><IconDownload /> Get <span className="btn-sub">{next.title}</span></button> :
              <button className="btn primary large" disabled={!canPlay(next, transfer.online)} onClick={() => onPlay(next)}>
                <IconPlay /> {stream && !saving && !next.remote?.ready ? (resume ? "Resume stream" : "Stream") : resume ? "Resume" : "Play"} <span className="btn-sub">{next.title}</span>
              </button>}
            {stream && !saving && !next.remote?.ready && <button className="btn large" onClick={() => saveAndPlay(next)}><IconDownload /> Download &amp; play</button>}
            {series.episodes.some(ep => ep.remote) && <button className="btn large" onClick={pick}><IconDownload /> Download…</button>}
          </div>
        </div>
        {rows.length < series.episodes.length && <button className="btn filter-note" onClick={showAll}>
          {rows.length} of {series.episodes.length} shown · {source === "pc" ? "PC" : hideAway ? "Playable" : "Local"} only · Show all</button>}
        <ol className="episode-list" style={{ "--rows": Math.ceil(rows.length / 2) } as React.CSSProperties}>
          {rows.map(ep => {
            const watched = isWatched(ep);
            const progress = progressOf(ep);
            const here = isAvailable(ep);
            const file = ep.remote;
            const active = !!file && transfer.active === file.id;
            const waiting = !!file && queued.has(file.id);
            const part = file && partial.get(file.id);
            const status = watched ? "Watched" : isInProgress(ep) ? formatRemaining(ep) : ep.duration > 1 ? `${Math.round(ep.duration / 60)} min` : "";
            const cache = file?.cached ? (file.cached === file.size ? "Cached" : `${Math.floor(file.cached * 100 / file.size)}% cached`) : "";
            const low = file?.reduced ? `${file.quality}p · ${file.ready ? "Cached" : "Partly cached"}` : "";
            const where = active ? "Downloading" : waiting ? "Queued" : here ? placeNames(ep, storage.locations) :
              low || cache || (streamSource(ep, transfer.online) ? (file?.quality ? "Stream · " + file.quality + "p" : "Stream from PC") : isRemoteOnly(ep) ? (part ? `${Math.floor(100 * part.bytes / part.size)}% downloaded` : "PC only") : "Drive not connected");
            // The row outlives the download, which gives the episode a new id.
            const key = file && !keys.has(file.id) ? file.id : ep.id;
            keys.add(key);
            return (
              <li key={key} className={`episode-row${ep.id === next.id ? " is-next" : ""}${watched ? " watched" : ""}${canPlay(ep, transfer.online) ? "" : " unavailable"}`}>
                <button className="episode-play" onClick={() => onPlay(ep)}>
                  <span className="ep-body">
                    <span className="ep-title">{ep.title}</span>
                    <span className="muted small">{[status, where].filter(Boolean).join(" · ")}</span>
                  </span>
                </button>
                <EpisodeSlot state={active ? "active" : waiting ? (transfer.active ? "waiting" : "paused") : here ? "here" : file ? "get" : "none"}
                  value={active ? (transfer.bytes ?? 0) / file!.size : 0} title={ep.title} get={file && (() => fetch(ep))}
                  trash={{ label: (ep.id.startsWith("pc-") ? "Remove download " : "Delete original ") + ep.title,
                    disabled: ep.id.startsWith("pc-") && !!transfer.active, run: () => remove(ep.id) }} />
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
