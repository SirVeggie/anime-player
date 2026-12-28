import type { Details } from "../ui/Collection";
import type { Sort } from "../ui/sort";
import type { DrivePartial, Episode, LinkEvent, Location, NativeAction, NativeEvent, PlayerEvent, RemoteFile, Transfer } from "../ui/bridge";

const screen = new URLSearchParams(location.search).get("screen") || "home";
const send = (event: NativeEvent) => window.receive?.(event);
const demo = (text: string) => send({ type: "error", message: "Preview · " + text });
const categories = ["Ongoing", "Favourite", "Completed", "Movies", "Archive"];
const seed = ["Kusuriya no Hitorigoto", "Sousou no Frieren", "City Lights", "The Crossing", "River Road", "After Hours", "North Shore", "Summer Rain", "Four Seasons", "The Last Station", "Night Walk", "Clear Skies", "Eastbound", "Beyond the Bay", "The Lighthouse", "Orbital", "Field Notes", "Intervals"];
type Sample = { series: string; poster?: string; wide?: boolean };

async function start() {
  if (screen === "wide") {
    const art = new URLSearchParams(location.search).get("art");
    if (art === "landscape" || art === "backdrop") {
      document.documentElement.dataset.art = art;
      await import("./wide");
    }
  }
  const samples: Sample[] = await fetch("/examples").then(r => r.json());
  const covers = samples.filter(s => !s.wide);
  const frames = samples.filter(s => s.wide);
  const series: Details[] = seed.map((name, i) => {
    const wide = i >= 12 && i < 16;
    const source = wide ? frames[i - 12] : covers[i > 15 ? i - 4 : i];
    return { series: source?.series ?? name, anilist: i % 5 === 4 ? undefined : 100 + i, offset:i===0 ? 48 : 0, added: 1000 + i * 7 % 18, displayTitle: i === 1 ? "Frieren: Beyond Journey’s End" : undefined, poster: source?.poster,
      category: categories[i < 6 ? 0 : i < 9 ? 1 : i < 12 ? 2 : wide ? 3 : 4] };
  });
  const catalog: RemoteFile[] = series.flatMap((s, i) =>
    Array.from({length: s.category === "Movies" ? 1 : 12}, (_, n) => {
      const number = (i === 0 ? 49 : 1) + n;
      return {id: i + "-" + n, episodeId: i + "-" + n, seriesId: String(i), duration: s.category === "Movies" ? 7200 : 1440, series: s.series, number, name: s.series + " - " + String(number).padStart(2, "0") + " (1080p).mkv",
        size: (s.category === "Movies" ? 3600 : 625 + (i*73 + n*113) % 850) * 1024 ** 2};
    }));
  const files = new Map(catalog.map(f => [f.id, f]));
  const details = new Map(series.map(s => [s.series,s]));
  const overrides = new Map<string,string>();
  // Watched on the PC, never on this device.
  for (const f of catalog) if (f.id.startsWith("4-") && +f.id.slice(2) < 7) { f.watched = true; f.played = 20 + +f.id.slice(2); }
  Object.assign(catalog.find(f => f.id === "4-7")!, {position: 640, played: 40});
  // Stands in for the native side of pairing. No link is read and nothing is contacted.
  let link: LinkEvent = screen === "unpaired" || screen === "empty" ? { type: "link", state: "none" }
    : screen === "removed" ? { type: "link", state: "removed", name: "My PC" }
    : { type: "link", state: "paired", name: "My PC", route: screen === "relay" ? "relay" : screen === "offline" ? undefined : "lan", manage: false };
  let offers = 0;
  const offer = (name: string, more = {}) => {
    link = { ...link, offer: { id: ++offers, name, busy: false, expired: false, replaces: link.state === "paired" ? link.name : undefined, ...more } };
    send(link);
  };
  let update = screen === "update" ? "0.7.0" : undefined, updateHidden = false;
  const online = !["offline", "unpaired", "removed", "empty"].includes(screen);
  const saved = new Map<string, NonNullable<Transfer["saved"]>[number]>();
  let autoSkip = false, dimAway = true, rotate = true, screenOff = false, skip = 10, sort: Sort = "watched";
  const flat = new Set<Sort>();
  const detected = new Set<string>([series[0].series]);
  const demoSegments = [{kind:"op",start:35,end:125},{kind:"ed",start:1320,end:1410}] as const;
  const scores = new Map([[series[0].series, 85]]);
  let writable = false;
  const GB = 1e9;
  const locations: Location[] = [
    {id:"app",name:"App storage",volume:"primary",status:"ready",free:42*GB,total:256*GB,used:8*GB,budget:0,reserve:1024**3},
    {id:"demo",name:"Series",volume:"SD",volumeName:"SD card",status:"ready",free:124.8*GB,total:256*GB,used:64*GB,budget:0,reserve:5*GB},
    {id:"usb",name:"Anime",volume:"USB",volumeName:"USB drive",status:screen === "unplugged" ? "disconnected" : "ready",
      ...(screen === "unplugged" ? {} : {free:782*GB,total:1000*GB}),used:180*GB,budget:0,reserve:1024**3},
  ];
  let destination = "app", skipWatched = false, smart = true;
  const usb = new Set<string>();
  const imported = new Set<string>();
  const progress = new Map<string, number>();
  const folders = screen === "empty" ? [] : [{id:"demo",name:"Series"},{id:"usb",name:"Anime"}];
  const duration = (f: RemoteFile) => details.get(f.series)?.category === "Movies" ? 7200 : 1440;
  if (screen !== "empty") {
    for (const f of catalog) {
      const [i,n] = f.id.split("-").map(Number);
      if (i === 0 && n === 4) saved.set(f.id,{...f,complete:false,bytes:Math.floor(f.size*.38)});
      if (i < 3 && n < 4) saved.set(f.id,{...f,complete:true,bytes:f.size});
      if (i >= 3 && i < 16 && i !== 4 && i !== 7 && n < 6) imported.add(f.id);
      if (i === 1 && n < 8 || i === 5) usb.add(f.id);
      if (i < 3 && n < 2 || i >= 9 && i < 12) progress.set(f.id,duration(f));
      if (i < 3 && n === 2) progress.set(f.id,[472,871,123][i]);
    }
  }
  const targets: Record<string, string> = {};
  // The USB drive repeats some episodes, so copies merge into one row.
  const episodes = (): Episode[] => [
    ...catalog.filter(f => imported.has(f.id) || saved.get(f.id)?.complete).map(f => copy(f)),
    ...catalog.filter(f => usb.has(f.id)).map(f => ({...copy(f), id:"usb-"+f.id, folder:"usb", filePath:"Anime/"+f.name,
      available:locations[2].status === "ready"}))];
  const copy = ((f: RemoteFile): Episode => {
    const info = details.get(f.series)!;
    return {...info, pcId:f.id, pcSeries:f.series, segments:detected.has(f.series) ? [...demoSegments] : [], id:imported.has(f.id) ? f.id : "pc-"+f.id, name:f.name, filePath:imported.has(f.id) ? "Series/" + f.name : undefined, writable, folder:imported.has(f.id) ? "demo" : "pc", key:f.id, available:true, number:f.number!-(info.offset ?? 0), title:"Episode " + (f.number!-(info.offset ?? 0)), duration:duration(f), position:progress.get(f.id) ?? 0,
      category:overrides.get(f.series) ?? info.category, customCategory:overrides.has(f.series),
      updated: progress.has(f.id) ? 10000 - catalog.indexOf(f) : 0 };
  });
  const library = (scanning = false) => send({ type:"library", categories, episodes:episodes(), folders, scanning, chosen:Object.fromEntries(overrides), autoSkip, dimAway, rotate, screenOff, skip, sort, flat:[...flat], version:"0.0.0" });
  let paused = false;
  const parts: DrivePartial[] = screen === "empty" ? [] : [{location:"usb",doc:"a",folder:series[1].series,bytes:310*1024**2,item:catalog.find(f => f.id === "1-9")},
    {location:"usb",doc:"b",folder:"Old Show",bytes:96*1024**2}];
  const storage = () => send({type:"storage",locations:locations.map(l => ({...l})),destination,smart,skipWatched,partials:[...parts]});
  let queue: string[] = [], total = 0, player: PlayerEvent | undefined;
  let opened = 0, quality: 0 | 480 | 720 = 0;
  const transfer = (message = "") => send({ type:"transfer", message, online, ...(link.state === "none" ? { catalog: [], series: [] } : { catalog, categories, series }),
    saved:[...saved.values()], targets:{...targets}, queued:[...queue],active:paused ? undefined : queue[0], number: total - queue.length + 1, total, bytes:written.get(queue[0]) ?? saved.get(queue[0])?.bytes ?? 0 });
  const updatePlayer = () => {
    if (!player) return;
    player.ended = player.position >= player.duration;
    if (player.ended) player.paused = true;
    if (player.quality !== undefined) {
      const at = player.position / player.duration;
      player.loaded = [[0, .08], [Math.max(.12, at - .05), Math.min(1, at + .2)]];
    }
    progress.set(player.id.replace(/^(pc|usb|remote)-/, ""), player.position < 60 ? 0 : player.position);
    send({...player});
  };
  const written = new Map<string, number>();
  setInterval(() => {
    if (player && !player.paused && Date.now() > opened) { player.position += .5; updatePlayer(); }
    const f = files.get(queue[0]);
    if (!f || paused || screen === "downloading" && frozen) return;
    const at = targets[f.id] ?? "app";
    const bytes = Math.min(f.size,(written.get(f.id) ?? saved.get(f.id)?.bytes ?? 0) + 32*1024**2);
    written.set(f.id,bytes);
    if (at === "app") saved.set(f.id,{...f,bytes,complete:bytes === f.size});
    if (bytes === f.size) {
      queue.shift(); written.delete(f.id);
      if (at === "usb") usb.add(f.id); else if (at === "demo") imported.add(f.id);
      library(); storage();
    }
    transfer(queue.length ? "" : "Saved to Library");
  },500);
  let frozen = screen === "downloading";
  function handle(m: NativeAction) {
    switch (m.action) {
      case "ready":
        if (frozen) { queue = ["0-4","0-5"]; total = 2; }
        library(); transfer(); storage(); send(link);
        if (online) send({ type: "sync", state: "ok", at: Date.now() });
        send({ type: "update", version: update, hidden: updateHidden });
        if (screen === "pair") offer("Living room PC");
        if (screen === "expired") offer("Living room PC", { expired: true, error: "This code has expired or was already used. Make a new one on the PC." });
        void navigate(); break;
      case "pasteLink": offer("Living room PC"); break;
      case "dismissPair": link = { ...link, offer: undefined }; send(link); break;
      case "pair":
        link = { ...link, offer: { ...link.offer!, busy: true, error: undefined } };
        send(link);
        setTimeout(() => { link = { type: "link", state: "paired", name: link.offer?.name, route: "lan" }; send(link); }, 1200);
        break;
      case "unpair":
        link = { type: "link", state: "none" };
        send(link);
        send({ type: "transfer", message: "", catalog: [], series: [] });
        break;
      case "hideUpdate": updateHidden = true; send({ type: "update", version: update, hidden: true }); break;
      case "pc": transfer(); break;
      case "download": {
        const added = m.ids.filter(id=>!queue.includes(id));
        for (const id of added) targets[id] = m.location;
        if (!queue.length) total = 0;
        total += added.length;
        frozen = paused = false;
        queue.push(...added);
        transfer();
        break;
      }
      case "storage": {
        const l = locations.find(l => l.id === m.id)!;
        l.budget = m.budget;
        for (const other of locations) if (other.volume === l.volume) other.reserve = m.reserve;
        storage(); break;
      }
      case "destination": destination = m.id; storage(); break;
      case "streaming": quality = m.quality; send({ ...m, type:"streaming", used:0, cached:{}, complete:[] }); break;
      case "smart": smart = m.enabled; storage(); break;
      case "recent": break;
      case "skipWatched": skipWatched = m.enabled; storage(); break;
      case "removePartial": parts.splice(parts.findIndex(p => p.doc === m.doc), 1); storage(); break;
      case "clearQueue": queue=[]; transfer(); break;
      case "stopDownloads": paused = true; frozen = false; transfer("Paused"); break;
      case "dimAway": dimAway = m.enabled; library(); break;
      case "skip": skip = m.seconds; library(); break;
      case "rotate": rotate = m.enabled; library(); break;
      case "screenOff": screenOff = m.enabled; library(); break;
      case "sort": sort = m.value; break;
      case "flat": if (m.enabled) flat.add(m.sort); else flat.delete(m.sort); break;
      case "autoSkip":
        autoSkip = m.enabled;
        library(); break;
      case "analysis":
        if (!m.start) { detected.add(files.get(m.id)!.series); library(); }
        send({type:"analysis",id:m.id,state:m.start?"running":"done",message:m.start?"Fingerprinting 2/12":"Detection finished"});
        break;
      case "score": {
        const s = details.get(files.get(m.id)!.series)!;
        const saving = m.score != null;
        const state = !online ? "failed" : screen === "signedout" ? "signedOut" : s.anilist ? "ready" : "unlinked";
        if (saving && state === "ready") scores.set(s.series, m.score!);
        setTimeout(() => send({ type: "score", id: m.id, state, saving, score: state === "ready" ? scores.get(s.series) || null : undefined,
          message: online ? undefined : "Couldn’t reach your PC. Check your connection and that Kinokoi is open on the PC." }), 500);
        break;
      }
      case "removal": {
        const title=files.get(m.id)!.series;
        const items=catalog.filter(f=>f.series===title);
        if (m.token) {
          for (const item of items) catalog.splice(catalog.indexOf(item),1);
          send({type:"removal",id:m.id,count:items.length,moved:items.length});
        } else send({type:"removal",id:m.id,title,count:items.length,token:"demo"});
        break;
      }
      case "deleteOriginals": if (writable) m.ids.forEach(id=>imported.delete(id)); library(); break;
      case "grantFolder": writable = true; library(); break;
      case "deleteOriginal": if (writable) imported.delete(m.id); library(); break;
      case "removeDownload": m.ids.forEach(id=>saved.delete(id)); queue=queue.filter(id=>!m.ids.includes(id)); transfer("Removed from this device"); library(); break;
      case "assignCategory":
        if (m.category && !categories.includes(m.category)) categories.push(m.category);
        if (m.category) overrides.set(m.series,m.category); else overrides.delete(m.series);
        library(); break;
      case "scan": library(true); setTimeout(() => library(),900); break;
      case "addFolder":
        if (!folders.length) folders.push({id:"demo",name:"Series"});
        else if (!locations.some(l => l.id === "new")) {
          folders.push({id:"new",name:"New folder"});
          locations.push({id:"new",name:"New folder",volume:"primary",status:"ready",free:42*GB,total:256*GB,used:0,budget:0,reserve:1024**3});
          storage();
        }
        catalog.slice(0,12).forEach(f => imported.add(f.id)); library(); break;
      case "forget": folders.splice(0); imported.clear(); library(); break;
      case "update": demo("Updates are disabled"); break;
      case "exit": demo("Already at Library"); break;
      case "syncProgress": demo("Sync requires a connected drive"); break;
      case "play": {
        const f = files.get(m.id.replace(/^(pc|usb|remote)-/, ""))!;
        const frame = frames[1]?.poster ?? details.get(f.series)?.poster;
        if (frame) document.documentElement.style.background = 'black url("/poster/' + frame + '") center / contain no-repeat';
        player = {type:"player",id:m.id,position:m.start ?? progress.get(f.id) ?? 0,duration:duration(f),paused:m.paused ?? screen === "player",quality:m.stream ? (m.original ? 0 : quality) : undefined,ended:false,fill:false,
          stats:{codec:"HEVC",decoder:"Preview",resolution:"1920 × 1080",dropped:"0",sync:0},
          tracks:[{id:1,type:"audio",title:"Japanese",selected:true},{id:2,type:"audio",title:"English",selected:false},
            {id:3,type:"sub",title:"English · ASS",selected:true}]};
        // Like a slow drive, so the loading state can be seen.
        opened = Date.now() + (screen === "slow" ? 3000 : 250);
        setTimeout(updatePlayer, opened - Date.now()); break;
      }
      case "close": player = undefined; document.documentElement.style.background = ""; send({type:"closed"}); library(); break;
      case "toggle": if (player) { player.paused = !player.paused; updatePlayer(); } break;
      case "fast": break;
      case "seek": case "preview": if (player) { player.position = m.seconds; updatePlayer(); } break;
      case "track": if (player) { player.tracks.forEach(t => { if (t.type === m.type) t.selected = t.id === m.id; }); updatePlayer(); } break;
      case "fit": if (player) { player.fill = !player.fill; document.documentElement.style.backgroundSize = player.fill ? "cover" : "contain"; updatePlayer(); } break;
      case "volume": break;
    }
  }
  // Exercise the real controls, including the app's normal Back stack.
  async function navigate() {
    async function click(selector: string) {
      for (let i=0; i<60; i++) {
        await new Promise(resolve => requestAnimationFrame(resolve));
        const el = document.querySelector<HTMLButtonElement>(selector);
        if (el) { el.click(); return; }
      }
      console.warn("Missing preview control", selector);
    }
    if (["series","category","episodes","score","signedout"].includes(screen)) {
      await click(".series-card");
      if (screen === "category") await click(".category-edit");
      if (screen === "score" || screen === "signedout") await click(".category-edit + .category-edit");
      if (screen === "episodes") await click(".hero-actions .btn:last-child");
    }
    if (["data","downloading","relay","unpaired","removed"].includes(screen)) await click('[aria-label="Data & Storage"]');
    if (["settings", "notices"].includes(screen)) await click('[aria-label="Settings"]');
    if (screen === "notices") await click(".row-actions .btn:last-child");
    if (screen === "player") await click(".continue-card");
    if (screen === "wide") {
      const wait = () => {
        const buttons = [...document.querySelectorAll<HTMLButtonElement>(".categories button")];
        const movies = buttons.find(b => b.textContent === "Movies");
        if (movies) movies.click(); else requestAnimationFrame(wait);
      };
      requestAnimationFrame(wait);
    }
  }
  window.Native = {post: value => handle(JSON.parse(value))};
  window.addEventListener("keydown", e => { if (e.key === "Escape") send({type:"back"}); });
  await import("../ui/main");
}
void start();
