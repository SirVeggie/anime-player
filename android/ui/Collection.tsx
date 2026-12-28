import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { PosterArt } from "../../src/components/PosterArt";
import { initials, seriesHue } from "./format";

export interface Details {
  /** Identifies the series. Shown when there is no displayTitle. */
  series: string;
  /** The AniList title, when the PC is set to show those. */
  displayTitle?: string;
  /** When the PC last got an episode. */
  added?: number;
  /** The AniList ID, when linked on the PC. */
  anilist?: number;
  category?: string;
  poster?: string;
  offset?: number;
}

export function Poster({ name, poster, art, small, pc }: {
  name: string; poster?: string; art?: string; small?: boolean; pc?: boolean;
}) {
  const local = art && "./cover/" + art;
  const src = poster ? (pc ? "./pc-poster/" : "./poster/") + poster : local;
  return (
    <div className={`poster${small ? " small" : ""}`} style={{ "--hue": seriesHue(name) } as React.CSSProperties}>
      <span>{initials(name)}</span>
      {src && <PosterArt src={src} fallback={local} />}
    </div>
  );
}

export function sections<T>(items: T[], order: string[], category: (item: T) => string | undefined) {
  const groups = new Map<string, T[]>(order.map(name => [name, []]));
  for (const item of items) {
    const name = category(item) || "Uncategorised";
    if (!groups.has(name)) groups.set(name, []);
    groups.get(name)!.push(item);
  }
  return [...groups].filter(([, list]) => list.length);
}

export function CategoryBar<T>({ groups, value, change }: {
  groups: [string, T[]][]; value: string; change: (v: string) => void;
}) {
  if (groups.length < 2) return null;
  return <nav className="categories" aria-label="Categories">
    {["", ...groups.map(([name]) => name)].map(name => (
      <button key={name} aria-pressed={name === value} onClick={e => {
        change(name);
        e.currentTarget.scrollIntoView({ block: "nearest", inline: "nearest" });
      }}>{name || "All"}</button>
    ))}
  </nav>;
}

/** The grid under its category bar. On a short screen the bar slides away while scrolling down. */
export function Browse({ page, bar, children }: { page: string; bar: ReactNode; children: ReactNode }) {
  const [away, setAway] = useState(false);
  const from = useRef(0);
  // Another page starts at its top.
  useLayoutEffect(() => { from.current = 0; setAway(false); }, [page]);
  return <div className={`browse${bar ? " has-bar" : ""}${away ? " bar-away" : ""}`}>
    {bar}
    <main key={page} className="scroll" onScroll={e => {
      // Scrolling the row of episodes inside doesn't count.
      if (e.target !== e.currentTarget) return;
      const top = e.currentTarget.scrollTop;
      if (top < 48) { from.current = top; setAway(false); }
      else if (Math.abs(top - from.current) >= 12) { setAway(top > from.current); from.current = top; }
    }}>{children}</main>
  </div>;
}
