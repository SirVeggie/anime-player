import { post, type Analysis, type Removal, type Transfer } from "./bridge";
import { isRemoteOnly } from "./unify";
import { isAvailable, type Series } from "./format";
import { IconTrash } from "./Icons";

export type SeriesMenu = "settings" | "device" | "both";
export type LocalFiles = { originals: string[]; downloads: string[] };

export function removeLocal(files: LocalFiles) {
  if (files.originals.length) post({ action: "deleteOriginals", ids: files.originals });
  if (files.downloads.length) post({ action: "removeDownload", ids: files.downloads });
}

export function SeriesSettings({ series, transfer, menu, change, analysis, detect, refresh, review, check, confirm, busy, autoSkip, setAutoSkip }: {
  series: Series; transfer: Transfer; menu: SeriesMenu; change: (m: SeriesMenu) => void;
  analysis?: Analysis; detect: (id: string) => void; refresh: () => void;
  review?: Removal; check: (id: string) => void; confirm: (targets: LocalFiles, remote?: Removal) => void; busy: boolean;
  autoSkip: boolean; setAutoSkip: (on: boolean) => void;
}) {
  // Removal covers every copy, not only the one shown.
  const all = series.episodes.flatMap(ep => ep.copies ?? [ep]).filter(ep => !isRemoteOnly(ep));
  const episodes = all.filter(isAvailable);
  const away = all.length - episodes.length;
  const originals = episodes.filter(ep => !ep.id.startsWith("pc-"));
  const grant = originals.find(ep => !ep.writable);
  const downloads = new Set(episodes.filter(ep => ep.id.startsWith("pc-")).map(ep => ep.id.slice(3)));
  for (const f of transfer.saved ?? []) if (f.series === series.name) downloads.add(f.id);
  const targets = { originals: originals.map(ep => ep.id), downloads: [...downloads] };
  const titles = new Set(series.episodes.map(ep => ep.pcSeries).filter(Boolean));
  const links = series.episodes.filter(ep => ep.pcId && (!transfer.catalog || transfer.catalog.some(f => f.id === ep.pcId)));
  const id = titles.size > 1 ? undefined : (links.find(ep => ep.id.startsWith("pc-")) ?? links[0])?.pcId;
  const waiting = !!transfer.active || !!transfer.loading || !!transfer.queued?.length;
  const job = analysis?.id === id ? analysis : undefined;
  const running = analysis?.state === "waiting" || analysis?.state === "running";
  const marked = series.episodes.filter(ep => ep.segments?.length).length;
  const both = menu === "both";
  if (menu !== "settings") return <div className="series-settings">
    <strong>{series.name}</strong>
    <p>{[downloads.size && `${downloads.size} download${downloads.size === 1 ? "" : "s"} (including partial files)`,
      originals.length && `${originals.length} original video${originals.length === 1 ? "" : "s"}`].filter(Boolean).join(" and ")} will be removed from this device.</p>
    {away > 0 && <p>{away} file{away === 1 ? "" : "s"} on a disconnected drive will stay.</p>}
    {!!originals.length && <details>
      <summary>Review original files ({originals.length})</summary>
      {originals.map(ep => <p key={ep.id}>{ep.filePath ?? ep.name}</p>)}
    </details>}
    {!!originals.length && <strong className="warning">These may be your only copies. Deleting originals affects other apps and cannot be undone here.</strong>}
    {!both ? <p>The PC library will stay intact.</p> :
      review?.message ? <p className="warning">{review.message}</p> :
      review?.token ? <p className="warning">Also move all {review.count} indexed videos for “{review.title}” on the PC to Trash, including episodes you haven’t downloaded.</p> :
      <p>Checking PC files…</p>}
    {grant && <p>Allow changes to the folder containing {grant.filePath ?? grant.name}. You’ll confirm separately.</p>}
    <div className="sheet-actions">
      <button className="btn" disabled={busy} onClick={() => change("settings")}>Cancel</button>
      {grant ? <button className="btn primary" onClick={() => post({action:"grantFolder",id:grant.id})}>Grant access</button> :
        <button className="btn danger" disabled={waiting || busy || (both && (!review?.token || review.id !== id))}
          onClick={() => confirm(targets, both ? review : undefined)}>
          {busy ? "Working…" : both ? "Delete on both" : "Remove files"}
        </button>}
    </div>
  </div>;
  return <div className="series-settings">
    <strong>Openings &amp; endings</strong>
    <label>Auto-skip in every series<input type="checkbox" role="switch" checked={autoSkip}
      onChange={e => setAutoSkip(e.target.checked)}/></label>
    <p>{marked} of {series.episodes.length} episodes have OP/ED markers.</p>
    {job && <p role="status">{job.message}</p>}
    {id && titles.size === 1 && !titles.has(series.name) && <p>Matched PC series · {[...titles][0]}</p>}
    {titles.size > 1 ? <p>Multiple PC series match these files. Remote actions are unavailable.</p> : !id && <p>Refresh the PC library to match this series by filename. Detection needs at least two episodes on the PC.</p>}
    <button className="btn primary" disabled={!id || waiting || running} onClick={() => id && detect(id)}>Auto-detect on PC</button>
    <button className="btn" disabled={waiting || running} onClick={refresh}>{transfer.loading ? "Refreshing…" : "Refresh from PC"}</button>
    {transfer.message && <p>{transfer.message}</p>}
    <hr/>
    {waiting && <p>Finish or clear pending transfers before managing this series.</p>}
    <button className="btn" disabled={waiting || (!originals.length && !downloads.size)} onClick={() => change("device")}>Remove from device</button>
    <button className="btn danger" disabled={waiting || !id || running} onClick={() => {
      if (id) { change("both"); check(id); }
    }}><IconTrash/> Delete series</button>
    <p>Delete series affects this device and the PC.</p>
  </div>;
}
