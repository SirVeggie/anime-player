import { PosterArt } from "../../src/components/PosterArt";
import { initials, seriesHue } from "./format";

export interface Details {
  /** Identifies the series. Shown when there is no displayTitle. */
  series: string;
  /** The AniList title, when the PC is set to show those. */
  displayTitle?: string;
  /** When the PC last got an episode. */
  added?: number;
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
