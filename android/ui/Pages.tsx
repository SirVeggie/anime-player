import { useEffect, useRef, useState, type MutableRefObject } from "react";
import { type DrivePartial, post, type Streaming, type SyncEvent, type Folder, type LinkEvent, type RemoteFile, type StorageEvent, type Transfer } from "./bridge";
import { Poster } from "./Collection";
import { naturalCompare, size } from "./format";
import { IconChevron, IconPlus, IconRefresh, IconTrash, IconLibrary, IconStorage, IconSettings } from "./Icons";
import { locationName, roomIn, Sheet, StorageLocation } from "./Storage";
import { PcSection } from "./Pairing";
import { Notices } from "./Notices";

export type Tab = "library" | "data" | "settings";

export function Nav({ tab, change, busy, update }: { tab: Tab; change: (t: Tab) => void; busy: boolean; update: boolean }) {
  const items = [["library", "Library", <IconLibrary/>], ["data", "Data & Storage", <IconStorage/>], ["settings", "Settings", <IconSettings/>]] as const;
  return <nav className="nav" aria-label="Main">
    {items.map(([id, label, icon]) => <button key={id} aria-current={tab === id ? "page" : undefined} aria-label={label} onClick={() => change(id)}>
      <span className="nav-icon">{icon}{id === "data" && busy && <i className="dot"/>}{id === "settings" && update && <i className="dot still"/>}</span><small>{label}</small>
    </button>)}
  </nav>;
}

/** What to show for each series name. */
type Titles = Map<string, string>;

export function DownloadStatus({ t, titles, open }: { t: Transfer; titles: Titles; open?: () => void }) {
  const item = t.catalog?.find(f => f.id === t.active) ?? t.saved?.find(f => f.id === t.active);
  if (!item) return null;
  const bytes = t.bytes ?? 0;
  const content = <>
    <strong className="ellipsis">{t.moving ? "Moving" : "Downloading"} {t.number}/{t.total} · {titles.get(item.series) ?? item.series}</strong>
    <progress value={bytes} max={item.size}/>
    <small>{t.message || `${size(bytes)} of ${size(item.size)} · Keep app open`}</small>
  </>;
  return <div className="pc-status">
    {open ? <button className="status-open" onClick={open}>{content}</button> : <div>{content}</div>}
    <button className="btn" onClick={() => post({ action: "stopDownloads" })}>{t.moving ? "Stop" : "Pause"}</button>
  </div>;
}

/** Downloads in app storage by series, largest first. */
function savedSeries(files: NonNullable<Transfer["saved"]>) {
  const groups = new Map<string, typeof files>();
  for (const f of files) groups.set(f.series, [...groups.get(f.series) ?? [], f]);
  return [...groups].map(([name, list]) => ({
    name, bytes: list.reduce((sum, f) => sum + f.bytes, 0),
    files: list.sort((a, b) => (a.number ?? Infinity) - (b.number ?? Infinity) || naturalCompare(a.name, b.name)),
  })).sort((a, b) => b.bytes - a.bytes);
}

export function DataPage({ sync, titles, link, backRef, transfer: t, storage, folders, scanning, refresh, resume, forget }: {
  sync?: SyncEvent; titles: Titles; link: LinkEvent; backRef: MutableRefObject<(() => boolean) | null>; transfer: Transfer; storage: StorageEvent; folders: Folder[]; scanning: boolean;
  refresh: () => void; resume: (ids: string[], location?: string) => void; forget: (f: Folder) => void;
}) {
  const [remove, setRemove] = useState<{ title: string; ids: string[]; drive?: DrivePartial } | null>(null);
  const [move, setMove] = useState<{ title: string; files: RemoteFile[] }>();
  const [target, setTarget] = useState("");
  const drives = storage.locations.filter(l => l.removable && l.status === "ready");
  const scroll = useRef<HTMLElement>(null);
  const pcBack = useRef<(() => boolean) | null>(null);
  useEffect(() => {
    backRef.current = () => {
      if (move) { setMove(undefined); return true; }
      return pcBack.current?.() ?? false;
    };
    return () => { backRef.current = null; };
  }, [backRef, move]);
  const moveButton = (title: string, files: RemoteFile[]) => <button className="btn" disabled={!!t.active}
    aria-label={`Move ${title} to drive`} onClick={() => {
      setTarget(drives.length === 1 ? drives[0].id : "");
      setMove({ title, files });
    }}>Move</button>;
  const [open, setOpen] = useState("");
  const saved = savedSeries(t.saved ?? []);
  const files = new Map(t.catalog?.map(f => [f.id, f]));
  const queue = (t.queued ?? []).filter(id => id !== t.active);
  const offset = new Map(t.series?.map(s => [s.series, s.offset ?? 0]));
  const episode = (f: RemoteFile) => f.number == null ? f.name : `Episode ${f.number - (offset.get(f.series) ?? 0)}`;
  const label = (f: RemoteFile) => f.number == null ? f.name : `${title(f.series)} · ${episode(f)}`;
  const title = (name: string) => titles.get(name) ?? name;
  const posters = new Map(t.series?.map(s => [s.series, s.poster]));
  const place = (id: string) => storage.locations.find(l => l.id === (t.targets?.[id] ?? "app"))?.name;
  const connected = t.online === true;
  // What is queued shows above, and resumes with the queue.
  const waiting = new Set(t.queued);
  const unfinished = [
    ...(t.saved ?? []).filter(f => !f.complete).map(f => ({ key: f.id, id: files.has(f.id) ? f.id : undefined, name: label(f), bytes: f.bytes, size: f.size, location: "app", drive: undefined })),
    ...(storage.partials ?? []).map(p => ({ key: p.location + p.doc, id: p.item?.id, name: p.item ? label(p.item) : p.folder, bytes: p.bytes, size: p.item?.size, location: p.location, drive: p })),
  ].filter(u => !u.id || !waiting.has(u.id));
  const resumable = unfinished.filter(u => u.id);
  return <div className="view">
    <header className="topbar"><h1>Data &amp; Storage</h1></header>
    <main ref={scroll} className="scroll page">
      <section>
        <h2 className="section-title">Transfers</h2>
        <DownloadStatus t={t} titles={titles}/>
        {!t.active && <p className="muted">{t.message || (queue.length ? `${queue.length} waiting` : "Nothing downloading")}</p>}
        {!!queue.length && <>
          <ul className="queue">{queue.slice(0, 20).map(id => <li key={id} className="ellipsis">{files.has(id) ? label(files.get(id)!) : "Episode"}
            <small className="muted"> to {place(id)}</small></li>)}{queue.length > 20 && <li className="muted">and {queue.length - 20} more</li>}</ul>
          <div className="sheet-actions">
            {!t.active && <button className="btn primary" onClick={() => resume(queue)}>Resume</button>}
            <button className="btn" onClick={() => post({ action: "clearQueue" })}>Clear queue</button>
          </div>
        </>}
        {!!unfinished.length && <>
          <h3 className="queue-title">Unfinished downloads</h3>
          <ul className="queue">{unfinished.map(u => <li key={u.key} className="saved-row">
            <span className="location-text"><span>{u.name}</span>
              <small>{u.size ? `${size(u.bytes)} of ${size(u.size)}` : size(u.bytes)} · {storage.locations.find(l => l.id === u.location)?.name}{!u.id && !!t.catalog?.length && " · No longer on the PC"}</small></span>
            {u.id && <button className="btn" onClick={() => resume([u.id!], u.location)}>Resume</button>}
            <button className="icon-btn" disabled={!!t.active} aria-label={`Delete unfinished ${u.name}`}
              onClick={() => setRemove({ title: u.name, ids: [u.key], drive: u.drive })}><IconTrash/></button>
          </li>)}</ul>
          {resumable.length > 1 && <div className="sheet-actions"><button className="btn primary" onClick={() => {
            for (const at of new Set(resumable.map(u => u.location))) resume(resumable.filter(u => u.location === at).map(u => u.id!), at);
          }}>Resume all</button></div>}
        </>}
      </section>
      <PcSection sync={sync} link={link} transfer={t} refresh={refresh} backRef={pcBack}/>
      <section>
        <h2 className="section-title">Storage</h2>
        <ul className="folder-list">
          {storage.locations.map(l => {
            const folder = folders.find(f => f.id === l.id);
            return <StorageLocation key={l.id} l={l} isDefault={l.id === storage.destination} busy={!!t.active}
              forget={folder && (() => forget(folder))}/>;
          })}
        </ul>
        <p className="sheet-note">Add a folder on this device, an SD card or a USB drive. It plays from there and can receive downloads.</p>
        <div className="sheet-actions">
          <button className="btn" disabled={scanning || !folders.length} onClick={() => post({ action: "scan" })}><IconRefresh/> {scanning ? "Scanning…" : "Rescan"}</button>
          <button className="btn primary" onClick={() => post({ action: "addFolder" })}><IconPlus/> Add folder</button>
        </div>
      </section>
      {!!t.saved?.length && <section>
        <h2 className="section-title">In app storage <span className="count">{size(saved.reduce((sum, s) => sum + s.bytes, 0))}</span></h2>
        <ul className="saved">{saved.map(s => {
          const complete = s.files.filter(f => f.complete);
          const partial = s.files.length - complete.length;
          const expanded = open === s.name;
          return <li key={s.name}>
            <div className="saved-row">
              <button className="saved-open" aria-expanded={expanded} onClick={() => setOpen(expanded ? "" : s.name)}>
                <Poster name={title(s.name)} poster={posters.get(s.name)} pc={connected} small/>
                <span className="location-text"><span>{title(s.name)}</span>
                  <small>{s.files.length} episode{s.files.length === 1 ? "" : "s"} · {size(s.bytes)}{partial > 0 && ` · ${partial} unfinished`}</small></span>
                <IconChevron/>
              </button>
              {!!complete.length && moveButton(title(s.name), complete)}
              <button className="icon-btn" disabled={!!t.active} aria-label={`Remove all of ${title(s.name)}`}
                onClick={() => setRemove({ title: s.files.length === 1 ? label(s.files[0]) : `All ${s.files.length} episodes of ${title(s.name)}`, ids: s.files.map(f => f.id) })}><IconTrash/></button>
            </div>
            <div className="saved-files" inert={!expanded}><ul>{s.files.map(f => <li key={f.id} className="saved-row">
              <span className="location-text"><span className="ellipsis">{episode(f)}</span>
                <small>{f.complete ? size(f.size) : `${size(f.bytes)} of ${size(f.size)} downloaded`}</small></span>
              {f.complete && s.files.length > 1 && moveButton(label(f), [f])}
              <button className="icon-btn" disabled={!!t.active} aria-label={"Remove " + f.name} onClick={() => setRemove({ title: label(f), ids: [f.id] })}><IconTrash/></button>
            </li>)}</ul></div>
          </li>;
        })}</ul>
      </section>}
    </main>
    {move && <Sheet title="Move to drive" onClose={() => setMove(undefined)}>
      <p>{move.title} · {move.files.length} complete {move.files.length === 1 ? "episode" : "episodes"} · {size(move.files.reduce((sum, f) => sum + f.size, 0))}</p>
      {drives.length ? <>
        <p className="sheet-note">Each episode leaves app storage once its copy is verified. Keep the drive connected until the move finishes.</p>
        {drives.map(l => {
          const room = roomIn(l);
          return <label className="select-item" key={l.id}>
            <span className="location-text"><span>{locationName(l)}</span>
              <small>{l.volume} · {room == null ? "Free space unknown" : `Room for ${size(room)}`}</small></span>
            <input type="radio" name="drive" checked={target === l.id} onChange={() => setTarget(l.id)}/>
          </label>;
        })}
      </> : <p className="sheet-note">Connect a USB drive or SD card and add a writable folder under Storage first.</p>}
      <div className="sheet-actions">
        <button className="btn" onClick={() => setMove(undefined)}>Cancel</button>
        <button className="btn primary" disabled={!!t.active || !drives.some(l => l.id === target)} onClick={() => {
          post({ action: "moveDownloads", ids: move.files.map(f => f.id), location: target });
          setMove(undefined);
          scroll.current?.scrollTo(0, 0);
        }}>Move to drive</button>
      </div>
    </Sheet>}
    {remove && <div className="dialog-backdrop" onClick={() => setRemove(null)}>
      <div className="dialog" role="alertdialog" onClick={e => e.stopPropagation()}>
        <h3>Remove from this device?</h3><p>{remove.title}</p><p>{remove.drive && !remove.drive.item ? "This part can’t be resumed any more. Watch progress will stay." : "The PC copy and watch progress will stay."}</p>
        <div className="dialog-actions">
          <button className="btn" onClick={() => setRemove(null)}>Cancel</button>
          <button className="btn danger" onClick={() => {
            if (remove.drive) post({ action: "removePartial", location: remove.drive.location, doc: remove.drive.doc });
            else post({ action: "removeDownload", ids: remove.ids });
            setRemove(null);
          }}>Remove</button>
        </div>
      </div>
    </div>}
  </div>;
}

export function SettingsPage({ streaming, version, update, backRef, dimAway, setDimAway, rotate, setRotate, screenOff, setScreenOff, skip, setSkip, autoSkip, setAutoSkip, skipWatched, setSkipWatched, smart, setSmart }: {
  streaming: Streaming; version?: string; update?: string; backRef: MutableRefObject<(() => boolean) | null>; dimAway: boolean; setDimAway: (on: boolean) => void; rotate: boolean; setRotate: (on: boolean) => void; screenOff: boolean; setScreenOff: (on: boolean) => void; skip: number; setSkip: (seconds: number) => void; autoSkip: boolean; setAutoSkip: (on: boolean) => void; skipWatched: boolean; setSkipWatched: (on: boolean) => void; smart: boolean; setSmart: (on: boolean) => void;
}) {
  const [notices, setNotices] = useState(false);
  useEffect(() => {
    backRef.current = () => { if (notices) setNotices(false); return notices; };
    return () => { backRef.current = null; };
  }, [notices, backRef]);
  if (notices) return <Notices back={() => setNotices(false)}/>;
  return <div className="view">
    <header className="topbar"><h1>Settings</h1></header>
    <main className="scroll page">
      <section>
        <h2 className="section-title">Library</h2>
        <Check label="Dim what isn’t on this device" note="Fades PC-only series and episodes, and those on unplugged drives." on={dimAway} change={setDimAway}/>
      </section>
      <section>
        <h2 className="section-title">Playback</h2>
        <Check label="Auto-skip openings and endings" note="Also in the player. Applies to every series." on={autoSkip} change={setAutoSkip}/>
        <Check label="Force rotation" note="Turns the screen to landscape or portrait to match the video." on={rotate} change={setRotate}/>
        <Check label="Keep playing with the screen off" note="The sound goes on when you turn off the screen in the player, also through the next episodes." on={screenOff} change={setScreenOff}/>
        <SkipSetting value={skip} change={setSkip}/>
      </section>
      <StreamSettings state={streaming}/>
      <section>
        <h2 className="section-title">Downloads</h2>
        <Check label="Smart download order" note={`${smart ? "Series take turns, starting with the last watched." : "Downloads go in the order you queued them."} The series you’re watching always goes first.`} on={smart} change={setSmart}/>
        <Check label="“Remaining” skips watched episodes" note="The episode you’re on is always included." on={skipWatched} change={setSkipWatched}/>
      </section>
      <section>
        <h2 className="section-title">App</h2>
        {version && <p className="version">Kinokoi <span className="muted">{version}</span></p>}
        {update && <p className="version">Version {update} is available.</p>}
        <div className="row-actions start">
          <button className={update ? "btn primary" : "btn"} onClick={() => post({ action: "update" })}>{update ? "Update" : "Check for updates"}</button>
          <button className="btn" onClick={() => setNotices(true)}>Open source notices</button>
        </div>
      </section>
    </main>
  </div>;
}

export function Check({ label, note, on, change }: { label: string; note: string; on: boolean; change: (on: boolean) => void }) {
  return <label className="check-row"><span className="location-text"><span>{label}</span><small>{note}</small></span>
    <input type="checkbox" role="switch" checked={on} onChange={e => change(e.target.checked)}/></label>;
}

function SkipSetting({ value, change }: { value: number; change: (seconds: number) => void }) {
  const [text, setText] = useState(String(value));
  useEffect(() => setText(String(value)), [value]);
  return <form className="stream-limit" onSubmit={e => { e.preventDefault(); change(+text); (document.activeElement as HTMLElement | null)?.blur(); }}>
    <label className="location-text"><span>Double-tap skip (seconds)</span>
      <small>Each extra tap adds as much again.</small></label>
    <input type="number" inputMode="numeric" aria-label="Double-tap skip in seconds" min="1" max="600" required value={text} onChange={e => setText(e.target.value)}/>
    {+text !== value && <button className="btn">Save</button>}
  </form>;
}

function StreamSettings({ state }: { state: Streaming }) {
  const [limit, setLimit] = useState(String(state.limit));
  useEffect(() => setLimit(String(state.limit)), [state.limit]);
  const change = (values: Partial<Pick<Streaming, "quality" | "preload" | "limit">>) =>
    post({ action: "streaming", quality: state.quality, preload: state.preload, limit: state.limit, ...values });
  return <section className="stream-settings">
    <h2 className="section-title">Streaming</h2>
    <div className="presets" role="group" aria-label="Streaming quality">
      {([0,720,480] as const).map(q => <button key={q} className="chip" aria-pressed={q === state.quality}
        onClick={() => change({ quality: q })}>{q ? q + "p" : "Original"}</button>)}
    </div>
    <p className="muted small">{state.quality
      ? "Your PC converts video as needed. Uses the first audio and text subtitle tracks. Downloads always keep the original."
      : "Original video, audio and subtitles. Streams keep loading while paused."}</p>
    <Check label="Preload next episode" note="Save the next episode in the cache while watching, even on mobile data."
      on={state.preload} change={preload => change({ preload })}/>
    <form className="stream-limit" onSubmit={e => { e.preventDefault(); change({ limit: +limit }); }}>
      <label className="location-text"><span>Cache limit (GiB)</span>
        <small>{state.used ? size(state.used) : "0 B"} used on this device</small></label>
      <input type="number" aria-label="Cache limit in GiB" min="1" max="512" required value={limit} onChange={e => setLimit(e.target.value)}/>
      {+limit !== state.limit && <button className="btn">Save</button>}
    </form>
    <p className="muted small">Oldest cached chunks go first when space runs out. Lower qualities expire after a day or when you switch quality. Downloads stay saved.</p>
  </section>;
}
