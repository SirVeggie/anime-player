import { useEffect, useState, type MutableRefObject } from "react";
import { post, type LinkEvent, type SyncEvent, type Transfer } from "./bridge";
import { IconRefresh } from "./Icons";

type Back = MutableRefObject<(() => boolean) | null>;

/** Asks before anything is sent to the PC in the link. */
export function PairDialog({ offer: o }: { offer: NonNullable<LinkEvent["offer"]> }) {
  const close = () => post({ action: "dismissPair", id: o.id });
  return <div className="dialog-backdrop">
    <div className="dialog" role="alertdialog" aria-label="Pair with PC">
      <h3>Pair with “{o.name}”?</h3>
      <p>Kinokoi will show this PC’s library and download from it. Continue only if you made this link on your own PC.</p>
      {o.replaces && <p>It replaces “{o.replaces}”. Downloads and progress stay on this device.</p>}
      {o.error && <p role="alert" className="warning">{o.error}</p>}
      <div className="dialog-actions">
        <button className="btn" onClick={close}>{o.expired ? "Close" : "Cancel"}</button>
        {!o.expired && <button className="btn primary" disabled={o.busy} onClick={() => post({ action: "pair", id: o.id })}>
          {o.busy ? "Pairing…" : o.error ? "Try again" : "Pair"}</button>}
      </div>
    </div>
  </div>;
}

export function PcSection({ sync, link, transfer: t, refresh, backRef }: { sync?: SyncEvent; link: LinkEvent; transfer: Transfer; refresh: () => void; backRef: Back }) {
  const [asking, setAsking] = useState(false);
  useEffect(() => {
    backRef.current = () => { if (asking) setAsking(false); return asking; };
    return () => { backRef.current = null; };
  }, [asking, backRef]);
  const connected = t.online === true;
  const add = <>
    <button className="btn" onClick={() => post({ action: "pasteLink" })}>Paste link</button>
    <button className="btn primary" onClick={() => post({ action: "scanLink" })}>Scan QR code</button>
  </>;
  if (link.state === "none") return <section>
    <h2 className="section-title">PC</h2>
    <p>Pair with Kinokoi on your PC to browse its library and download episodes.</p>
    <p className="sheet-note">On the PC, open Settings, Device access and choose Pair a device. Then scan the code, or copy the link here and paste it.</p>
    <div className="sheet-actions">{add}</div>
  </section>;
  const paired = link.state === "paired";
  const way = link.route === "relay" ? "Connected through the relay" : link.route === "lan" ? "Connected on this network" : "Connected";
  const library = t.catalog?.length ? `${t.series?.length ?? 0} series${connected ? "" : " from the last visit"}` : "";
  return <section>
    <h2 className="section-title">PC</h2>
    <div className="folder-row pc-link">
      <span className="location-text"><span><i className={paired && connected ? "light on" : "light"}/>{link.name}</span>
        <small>{[!paired ? "Not paired any more" : t.loading ? "Connecting…" : connected ? way : "Not connected", library].filter(Boolean).join(" · ")}</small></span>
      {paired && <button className="icon-btn" aria-label="Refresh PC library" disabled={!!t.active || !!t.loading} onClick={refresh}><IconRefresh/></button>}
    </div>
    {paired && <p className="sheet-note">{sync?.state === "old" ? "Update Kinokoi on the PC to sync progress and categories." :
      `Progress and categories sync by themselves.${sync ? ` Last synced ${new Date(sync.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}.` : ""}`}</p>}
    {!paired && <p className="sheet-note">{link.state === "removed" ? `${link.name} removed this device.` : "Kinokoi can’t read the saved pairing any more."} To
      pair again, open Settings, Device access on the PC and choose Pair a device. Scan the code, or copy the link here and paste it.</p>}
    <div className="sheet-actions">
      <button className="btn" onClick={() => setAsking(true)}>{paired ? "Unpair" : "Forget PC"}</button>
      {paired && <button className="btn" onClick={() => post({ action: "scanLink" })}>Scan new code</button>}
    </div>
    {!paired && <div className="sheet-actions">{add}</div>}
    {asking && <div className="dialog-backdrop" onClick={() => setAsking(false)}>
      <div className="dialog" role="alertdialog" onClick={e => e.stopPropagation()}>
        <h3>{paired ? "Unpair from" : "Forget"} “{link.name}”?</h3>
        <p>Episodes that are only on the PC leave the library. Downloads and progress stay on this device.</p>
        {paired && <p>To remove this device from the PC’s list as well, open Settings, Device access there.</p>}
        <div className="dialog-actions">
          <button className="btn" onClick={() => setAsking(false)}>Cancel</button>
          <button className="btn danger" onClick={() => { post({ action: "unpair" }); setAsking(false); }}>{paired ? "Unpair" : "Forget"}</button>
        </div>
      </div>
    </div>}
  </section>;
}
