import { useCallback, useEffect, useRef, useState, type MutableRefObject } from "react";
import { post, type Episode, type Segment, type PlayerEvent, type Streaming, type Track } from "./bridge";
import { SkipOpEdIcon } from "../../src/components/Icons";
import { formatTime } from "./format";
import { IconInfo, IconAudio, IconBack, IconCheck, IconClose, IconFast, IconNext, IconPause, IconPlay, IconSubtitles } from "./Icons";

export interface PlayerSession {
  stream?: string;
  id: string;
  /** Started with Download & play, which goes on for the episodes that follow. */
  save?: boolean;
  /** Set once picked in the player. */
  quality?: Streaming["quality"];
  state: PlayerEvent | null;
  error: string | null;
  /** performance.now() when state arrived, for interpolating position. */
  receivedAt: number;
}

const HIDE_AFTER_MS = 3500;
const DOUBLE_TAP_MS = 280;
/** Holding a finger still this long near a side edge plays or rewinds fast, until it lifts. */
const HOLD_MS = 400;
const HOLD_EDGE = 0.25;
/** Speeds of a hold. It starts at 2×, and sliding up or down steps through the rest. */
const HOLD_RATES = [0.5, 1, 1.5, 2, 3, 4, 8];
const HOLD_START = HOLD_RATES.indexOf(2);
/** Slide per step, as a part of the screen's shorter side. Half the ladder fits: 8× needs a start near the bottom. */
const HOLD_STEP = 0.27;
/** Steps from the middle of a speed before it changes. Over a half, so a still finger can't flicker between two. */
const HOLD_SWITCH = 0.6;
/** A slide starting this close (px) to a screen edge is meant for the phone: back, home or notifications. */
const SYSTEM_EDGE = 40;
const SKIP_PROMPT_MS = 5000;

export function Player(props: {
  session: PlayerSession;
  episode: Episode | null;
  series: string;
  /** Seconds of one double tap. */
  skip: number;
  autoSkip: boolean;
  setAutoSkip: (enabled: boolean) => void;
  /** Only for streams. */
  setQuality?: (quality: Streaming["quality"], start: number | undefined, paused: boolean) => void;
  onPrevious?: () => void;
  onClose: () => void;
  onNext?: () => void;
  /** The video ended. */
  onEnd: () => void;
  /** Whether the controls show, kept from one episode to the next. */
  controls: MutableRefObject<boolean>;
  backRef: MutableRefObject<(() => boolean) | null>;
}) {
  const { session, episode, autoSkip } = props;
  const st = session.state;
  const loading = !st && !session.error;
  const paused = st?.paused ?? true;
  const duration = st?.duration ?? episode?.duration ?? 0;

  const [visible, setVisible] = useState(props.controls.current);
  props.controls.current = visible;
  const [menu, setMenu] = useState<"audio" | "sub" | "info" | "quality" | null>(null);
  const [scrub, setScrub] = useState<number | null>(null);
  /** A swipe on the video shows only the seek bar and the time. */
  const [swiping, setSwiping] = useState(false);
  const [pendingSeek, setPendingSeek] = useState<{ to: number; at: number } | null>(null);
  const [flash, setFlash] = useState<{ side: "left" | "right"; total: number; key: number } | null>(null);
  const [hold, setHold] = useState<"forward" | "back" | null>(null);
  const [holdRate, setHoldRate] = useState(HOLD_RATES[HOLD_START]);
  const [, setTick] = useState(0);

  // Live position: interpolate between native updates while playing.
  const rate = hold === "forward" ? holdRate : 1;
  let position = st ? st.position + (st.paused ? 0 : rate * (performance.now() - session.receivedAt) / 1000) : episode?.position ?? 0;
  if (pendingSeek) position = pendingSeek.to + (paused ? 0 : rate * (performance.now() - pendingSeek.at) / 1000);
  if (duration > 0) position = Math.min(position, duration);
  const quality = st?.quality ?? session.quality;
  const shown = scrub ?? position;

  useEffect(() => {
    if (paused || !st) return;
    const t = setInterval(() => setTick((n) => n + 1), 250);
    return () => clearInterval(t);
  }, [paused, st]);

  // Drop the optimistic seek once native reports a position near it.
  useEffect(() => {
    if (!pendingSeek || !st) return;
    if (Math.abs(st.position - pendingSeek.to) < 2 || performance.now() - pendingSeek.at > 2500) setPendingSeek(null);
  }, [st, pendingSeek]);

  // Auto-hide.
  const hideTimer = useRef<number | undefined>(undefined);
  const hideSoon = useCallback(() => {
    window.clearTimeout(hideTimer.current);
    hideTimer.current = window.setTimeout(() => setVisible(false), HIDE_AFTER_MS);
  }, []);
  // Loading and ending pass by themselves, so they don't bring up the controls.
  const needed = !!session.error || menu !== null || (scrub !== null && !swiping);
  // A paused video brings them up and leaves them, but a tap can hide them.
  const keepVisible = needed || (!!st && paused && !st.ended);
  const poke = useCallback(() => {
    setVisible(true);
    if (!keepVisible) hideSoon();
  }, [hideSoon, keepVisible]);
  useEffect(() => {
    if (keepVisible) {
      window.clearTimeout(hideTimer.current);
      setVisible(true);
    } else hideSoon();
    return () => window.clearTimeout(hideTimer.current);
  }, [keepVisible, hideSoon]);

  useEffect(() => {
    props.backRef.current = () => {
      if (menu) {
        setMenu(null);
        return true;
      }
      return false;
    };
    return () => {
      props.backRef.current = null;
    };
  }, [menu, props.backRef]);

  const seekTo = useCallback(
    (seconds: number) => {
      const to = Math.max(0, duration > 0 ? Math.min(seconds, duration - 1) : seconds);
      setPendingSeek({ to, at: performance.now() });
      post({ action: "seek", seconds: to });
    },
    [duration],
  );

  const segments = (episode?.segments ?? []).filter(s =>
    s.start >= 0 && s.end > s.start && s.end <= duration + 1);
  const active = segments.find(s => position >= s.start && position < s.end - 1);
  const skipped = useRef(new Set<string>());
  useEffect(() => {
    if (!active || !autoSkip || paused || pendingSeek || scrub !== null ||
        skipped.current.has(active.kind) || session.error || !st || st.ended) return;
    skipped.current.add(active.kind);
    seekTo(active.end);
  }, [active, autoSkip, paused, pendingSeek, scrub, session.error, st, seekTo]);

  // The skip button announces itself, then stays with the other controls.
  const [prompt, setPrompt] = useState(false);
  const segment = autoSkip || !st ? undefined : active?.kind;
  useEffect(() => {
    if (!segment) return;
    setPrompt(true);
    const timer = setTimeout(() => setPrompt(false), SKIP_PROMPT_MS);
    return () => { clearTimeout(timer); setPrompt(false); };
  }, [segment]);

  const toggle = () => {
    post({ action: "toggle" });
    poke();
  };

  // Tap surface: single tap toggles controls; double tap on a side skips.
  const lastTap = useRef<{ t: number; side: string | null; chain?: boolean } | null>(null);
  const tapTimer = useRef<number | undefined>(undefined);
  const onSurfaceTap = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.target !== e.currentTarget) return;
    const now = performance.now();
    const w = e.currentTarget.clientWidth;
    const side = e.clientX < w * 0.4 ? "left" : e.clientX > w * 0.6 ? "right" : null;
    const prev = lastTap.current;
    if (side && prev && prev.side === side && now - prev.t < DOUBLE_TAP_MS) {
      window.clearTimeout(tapTimer.current);
      lastTap.current = { t: now, side, chain: true }; // each further tap adds to it
      const total = prev.chain && flash?.side === side ? flash.total : 0;
      seekTo(position + (side === "left" ? -props.skip : props.skip));
      setFlash({ side, total: total + props.skip, key: now });
      return;
    }
    lastTap.current = { t: now, side };
    window.clearTimeout(tapTimer.current);
    tapTimer.current = window.setTimeout(() => {
      if (visible && !needed) setVisible(false);
      else poke();
    }, side ? DOUBLE_TAP_MS : 0);
  };

  useEffect(() => {
    if (!flash) return;
    const t = setTimeout(() => setFlash(null), 600);
    return () => clearTimeout(t);
  }, [flash]);

  const tracks = st?.tracks ?? [];
  const audio = tracks.filter((t) => t.type === "audio");
  const subs = tracks.filter((t) => t.type === "sub");
  const advanced = useRef(false);
  useEffect(() => {
    if (st?.ended && !advanced.current && scrub === null && !pendingSeek && !session.error && (!document.hidden || st.background)) {
      advanced.current = true;
      props.onEnd();
    }
  }, [st, props.onEnd, scrub, pendingSeek, session.error]);

  const lastPreview = useRef(-Infinity);
  const original = useRef<number | null>(null);
  const preview = (seconds: number | null, exact?: boolean) => {
    setScrub(seconds);
    if (seconds === null) {
      if (original.current !== null) seekTo(original.current);
      original.current = null;
      return;
    }
    original.current ??= position;
    const now = performance.now();
    if (now - lastPreview.current >= 85) {
      lastPreview.current = now;
      post({ action: "preview", seconds, exact });
    }
  };
  const commit = (seconds: number) => {
    original.current = null;
    setScrub(null);
    seekTo(seconds);
  };
  const gesture = useRef<{
    id: number; x: number; y: number; from: number; target: number; edge: boolean; speed: number; axis?: "x" | "y" | "hold" | "ignored";
  } | null>(null);
  // Doubles as the wait before a hold and as its rewind clock.
  const holdTimer = useRef<number | undefined>(undefined);
  const holdBegin = (side: "forward" | "back") => {
    const g = gesture.current;
    if (!g || g.axis) return;
    g.axis = "hold";
    g.target = position;
    window.clearTimeout(tapTimer.current);
    lastTap.current = null;
    setFlash(null);
    setHold(side);
    setHoldRate(HOLD_RATES[g.speed]);
    setSwiping(true);
    if (side === "forward") return post({ action: "fast", speed: HOLD_RATES[g.speed] });
    let last = performance.now();
    const step = () => {
      const now = performance.now();
      g.target = Math.max(0, g.target - HOLD_RATES[g.speed] * (now - last) / 1000);
      last = now;
      preview(g.target, true);
    };
    step();
    holdTimer.current = window.setInterval(step, 100);
  };
  /** Up is faster, `slide` being how far up the finger is from where it went down. */
  const holdSlide = (slide: number, screen: number) => {
    const g = gesture.current!;
    const at = HOLD_START + slide / (screen * HOLD_STEP);
    if (Math.abs(at - g.speed) < HOLD_SWITCH) return;
    const speed = Math.max(0, Math.min(HOLD_RATES.length - 1, Math.round(at)));
    if (speed === g.speed) return;
    g.speed = speed;
    setHoldRate(HOLD_RATES[speed]);
    if (hold === "forward") post({ action: "fast", speed: HOLD_RATES[speed] });
  };
  const holdLatest = useRef(holdBegin);
  holdLatest.current = holdBegin;
  const holdEnd = (target: number) => {
    window.clearInterval(holdTimer.current);
    setHold(null);
    if (hold === "forward") post({ action: "fast" });
    else if (hold) commit(target);
  };
  useEffect(() => () => {
    window.clearTimeout(tapTimer.current);
    window.clearTimeout(holdTimer.current);
  }, []);

  return (
    <div className={`player${swiping ? " swiping" : visible ? " controls-on" : ""}`}>
      <div className="player-surface"
        onPointerDown={(e) => {
          if (!st) return poke();
          if (!e.isPrimary || original.current !== null) return;
          e.currentTarget.setPointerCapture(e.pointerId);
          const { clientWidth: w, clientHeight: h } = e.currentTarget;
          const edge = Math.min(e.clientX, w - e.clientX, e.clientY, h - e.clientY) < SYSTEM_EDGE;
          gesture.current = { id: e.pointerId, x: e.clientX, y: e.clientY, from: position, target: position, edge, speed: HOLD_START };
          window.clearTimeout(holdTimer.current);
          const x = e.clientX / w;
          const side = x > 1 - HOLD_EDGE ? "forward" : x < HOLD_EDGE ? "back" : null;
          if (!side || session.error || duration <= 0 || (side === "forward" && st.ended)) return;
          holdTimer.current = window.setTimeout(() => holdLatest.current(side), HOLD_MS);
        }}
        onContextMenu={(e) => e.preventDefault()}
        onPointerMove={(e) => {
          const g = gesture.current;
          if (!g || g.id !== e.pointerId) return;
          const dx = e.clientX - g.x, dy = g.y - e.clientY;
          if (g.axis === "hold") return holdSlide(dy, Math.min(e.currentTarget.clientWidth, e.currentTarget.clientHeight));
          const begin = !g.axis;
          if (begin) {
            if (Math.max(Math.abs(dx), Math.abs(dy)) < 12) return;
            g.axis = g.edge ? "ignored" : Math.abs(dx) >= Math.abs(dy) ? "x" : "y";
            window.clearTimeout(tapTimer.current);
            window.clearTimeout(holdTimer.current);
            lastTap.current = null;
          }
          if (g.axis === "x" && duration > 0) {
            if (begin) setSwiping(true);
            g.target = Math.max(0, Math.min(duration, g.from + dx / e.currentTarget.clientWidth * 90));
            preview(g.target);
          } else if (g.axis === "y") {
            post({ action: "volume", begin, delta: dy / e.currentTarget.clientHeight });
          }
        }}
        onPointerUp={(e) => {
          const g = gesture.current;
          if (!g || g.id !== e.pointerId) return;
          gesture.current = null;
          setSwiping(false);
          window.clearTimeout(holdTimer.current);
          if (g.axis === "hold") holdEnd(g.target);
          else if (g.axis === "x") commit(g.target);
          else if (!g.axis) onSurfaceTap(e);
        }}
        onPointerCancel={(e) => {
          if (gesture.current?.id !== e.pointerId) return;
          window.clearTimeout(holdTimer.current);
          if (gesture.current.axis === "hold") holdEnd(gesture.current.target);
          else if (gesture.current.axis === "x") preview(null);
          setSwiping(false);
          gesture.current = null;
        }}
      />

      {active && segment && !menu && !session.error && scrub === null &&
        <button className={`btn segment-skip${prompt || visible ? " on" : ""}`} onClick={() => seekTo(active.end)}>
          Skip {active.kind === "op" ? "opening" : "ending"} <IconNext/>
        </button>}

      {flash && (
        <div key={flash.key} className={`skip-flash ${flash.side}`}>
          {flash.side === "left" ? "−" : "+"}{flash.total}s
        </div>
      )}

      {/* Close stays reachable whatever the state. */}
      <div className="player-top" onPointerDown={poke}>
        <button className="icon-btn on-video" aria-label="Close player" onClick={props.onClose}>
          <IconBack />
        </button>
        <div className="player-title">
          <span className="player-series ellipsis">{props.series}</span>
          <span className="player-ep ellipsis">{episode?.title ?? "Loading…"}</span>
        </div>
        {st && (
          <div className="player-top-actions">
            {props.setQuality && !session.error && <button className="icon-btn on-video fit-mode quality"
              aria-label={`Streaming quality: ${quality ? quality + "p" : "Original"}`}
              onClick={() => setMenu("quality")}>{quality ? quality + "p" : "Orig."}</button>}
            <button className="icon-btn on-video fit-mode" aria-label={st.fill ? "Fit video" : "Fill screen"}
              onClick={() => post({ action: "fit" })}>{st.fill ? "Fit" : "Fill"}</button>
            <button className={`icon-btn on-video auto-skip${autoSkip ? " on" : ""}`} aria-label="Auto-skip openings and endings"
              aria-pressed={autoSkip} onClick={() => props.setAutoSkip(!autoSkip)}><SkipOpEdIcon enabled={autoSkip} /></button>
            <button className="icon-btn on-video" aria-label="Playback info" onClick={() => setMenu("info")}>
              <IconInfo />
            </button>
            <button className="icon-btn on-video" aria-label="Audio tracks" disabled={audio.length === 0} onClick={() => setMenu("audio")}>
              <IconAudio />
            </button>
            <button className="icon-btn on-video" aria-label="Subtitles" onClick={() => setMenu("sub")}>
              <IconSubtitles />
            </button>
          </div>
        )}
      </div>

      {loading && (
        <div className="player-center player-loading">
          <div className="spinner large" />
        </div>
      )}

      {session.error && (
        <div className="player-center">
          <div className="player-error">
            <h3>Playback failed</h3>
            <p>{session.error}</p>
            {props.setQuality && <button className="btn" onClick={() => setMenu("quality")}>Change quality</button>}
            <button className="btn primary" onClick={props.onClose}>
              <IconClose /> Close
            </button>
          </div>
        </div>
      )}

      {hold ? <div className={`hold-badge ${hold}`}>
        {hold === "back" && <IconFast />}{holdRate}× · {formatTime(shown)}
        {hold === "forward" && <IconFast />}
      </div> : scrub !== null && <div className="scrub-clock">{formatTime(scrub)}</div>}
      {st && !session.error && scrub === null && !hold && (
        <div className="player-center transport" onPointerDown={poke}>
          <button className="round-btn previous" aria-label="Previous episode" disabled={!props.onPrevious} onClick={props.onPrevious}>
            <IconNext />
          </button>
          <button className="round-btn big" aria-label={paused ? "Play" : "Pause"} onClick={toggle}>
            {paused ? <IconPlay size={34} /> : <IconPause size={34} />}
          </button>
          <button className="round-btn" aria-label="Next episode" disabled={!props.onNext} onClick={props.onNext}>
            <IconNext />
          </button>
        </div>
      )}

      {st && !session.error && (
        <div className="player-bottom" onPointerDown={poke}>
          <div className="skip-row">
            {[-85, -28, -5, 5, 28, 85].map((delta) => (
              <button key={delta} aria-label={`${delta < 0 ? "Back" : "Forward"} ${Math.abs(delta)} seconds`}
                onClick={() => seekTo(position + delta)}>
                {delta < 0 ? "−" : "+"}{Math.abs(delta)}s
              </button>
            ))}
          </div>
          <div className="time-row">
            <span>{formatTime(shown)}</span>
            <span className="muted">−{formatTime(Math.max(0, duration - shown))}</span>
          </div>
          <SeekBar
            segments={segments}
            loaded={st.loaded}
            position={shown}
            duration={duration}
            onScrub={preview}
            onCommit={commit}
          />
        </div>
      )}

      {menu === "info" && (
        <div className="sheet-backdrop player-sheet" onClick={() => setMenu(null)}>
          <div className="sheet" role="dialog" aria-label="Playback info" onClick={(e) => e.stopPropagation()}>
            <div className="stats-heading">
              <h3>Playback info</h3>
              <button className="icon-btn" aria-label="Close info" onClick={() => setMenu(null)}><IconClose /></button>
            </div>
            {st?.stats && <dl className="stats">
              <dt>Video</dt><dd>{st.stats.codec} · {st.stats.resolution}</dd>
              <dt>Decoder</dt><dd>{st.stats.decoder === "no" ? "Software" : st.stats.decoder}</dd>
              <dt>Dropped in decoder</dt><dd>{st.stats.decoderDropped ?? "—"}</dd>
              <dt>Dropped in output</dt><dd>{st.stats.dropped ?? "—"}</dd>
              <dt>A/V offset</dt><dd>{st.stats.sync == null ? "—" : st.stats.sync + " ms"}</dd>
            </dl>}
          </div>
        </div>
      )}
      {menu === "quality" && props.setQuality && (
        <TrackMenu
          title="Streaming quality"
          note="720p and 480p use the first audio and text subtitle tracks. Applies to all streams."
          tracks={([0, 720, 480] as const).map(id => ({ type: "audio", id, title: id ? id + "p" : "Original", selected: id === quality }))}
          allowOff={false}
          onPick={(id) => {
            setMenu(null);
            // After an error, picking the same one tries again.
            if (id === quality && !session.error) return;
            props.setQuality!(id as Streaming["quality"], st ? (session.error ? st.position : position) : episode?.start, !!st && paused && !session.error);
          }}
          onClose={() => setMenu(null)}
        />
      )}
      {(menu === "audio" || menu === "sub") && (
        <TrackMenu
          title={menu === "audio" ? "Audio" : "Subtitles"}
          tracks={menu === "audio" ? audio : subs}
          allowOff={menu === "sub"}
          onPick={(id) => {
            post({ action: "track", type: menu, id });
            setMenu(null);
          }}
          onClose={() => setMenu(null)}
        />
      )}
    </div>
  );
}

function SeekBar(props: { segments: Segment[]; loaded?: [number, number][]; position: number; duration: number; onScrub: (s: number | null) => void; onCommit: (s: number) => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const dragging = useRef(false);
  const last = useRef(0);
  const at = (clientX: number) => {
    const r = ref.current!.getBoundingClientRect();
    return Math.min(1, Math.max(0, (clientX - r.left) / r.width)) * props.duration;
  };
  const pct = props.duration > 0 ? (props.position / props.duration) * 100 : 0;
  return (
    <div
      ref={ref}
      className="seekbar"
      role="slider"
      aria-valuemin={0}
      aria-valuemax={props.duration}
      aria-valuenow={Math.round(props.position)}
      onPointerDown={(e) => {
        if (!e.isPrimary || props.duration <= 0) return;
        e.currentTarget.setPointerCapture(e.pointerId);
        dragging.current = true;
        last.current = at(e.clientX);
        props.onScrub(last.current);
      }}
      onPointerMove={(e) => {
        if (!e.isPrimary || !dragging.current) return;
        last.current = at(e.clientX);
        props.onScrub(last.current);
      }}
      onPointerUp={(e) => {
        if (!e.isPrimary || !dragging.current) return;
        dragging.current = false;
        props.onCommit(last.current);
      }}
      onPointerCancel={(e) => {
        if (!e.isPrimary || !dragging.current) return;
        dragging.current = false;
        props.onScrub(null);
      }}
    >
      <div className="seek-track">
        {props.loaded?.map(([from, to], i) => <span key={i} className="seek-loaded" style={{ left: `${100 * from}%`, width: `${100 * (to - from)}%` }} />)}
        <div className="seek-fill" style={{ width: `${pct}%` }} />
        {props.duration > 0 && props.segments.map(s => <span key={s.kind} className={"segment " + s.kind}
          style={{left: (100*s.start/props.duration)+"%",width:(100*(s.end-s.start)/props.duration)+"%"}} />)}
      </div>
      <div className="seek-thumb" style={{ left: `${pct}%` }} />
    </div>
  );
}

function TrackMenu(props: { title: string; note?: string; tracks: Track[]; allowOff: boolean; onPick: (id: number) => void; onClose: () => void }) {
  const noneSelected = !props.tracks.some((t) => t.selected);
  return (
    <div className="sheet-backdrop player-sheet" onClick={props.onClose}>
      <div className="sheet" role="dialog" aria-label={props.title} onClick={(e) => e.stopPropagation()}>
        <div className="sheet-handle" />
        <h3 className="sheet-title">{props.title}</h3>
        {props.note && <p className="sheet-note">{props.note}</p>}
        <ul className="track-list">
          {props.allowOff && (
            <li>
              <button className={`track-row${noneSelected ? " selected" : ""}`} onClick={() => props.onPick(-1)}>
                <span className="track-check">{noneSelected && <IconCheck />}</span>
                Off
              </button>
            </li>
          )}
          {props.tracks.map((t) => (
            <li key={t.id}>
              <button className={`track-row${t.selected ? " selected" : ""}`} onClick={() => props.onPick(t.id)}>
                <span className="track-check">{t.selected && <IconCheck />}</span>
                {t.title || `Track ${t.id}`}
              </button>
            </li>
          ))}
          {props.tracks.length === 0 && !props.allowOff && <li className="sheet-empty">No tracks</li>}
        </ul>
      </div>
    </div>
  );
}
