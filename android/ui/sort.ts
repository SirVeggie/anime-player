/** Library order and the Continue watching row. Pure, so android/select.test.mjs can cover it. */

/** Same choices as the desktop grid, see src/animeGridSort.ts. */
export const SORTS = [
  ["title", "Alphabetical"],
  ["recent", "Most recent"],
  ["watched", "Last watched"],
  ["episodes", "Total episodes"],
  ["remaining", "Remaining episodes"],
  ["progress", "Watch progress"],
] as const;
export type Sort = typeof SORTS[number][0];

export interface Sortable {
  title: string;
  episodes: unknown[];
  watched: number;
  /** When it last played, and when the PC last got an episode. 0 if unknown. */
  updated: number;
  added: number;
}

const byTitle = (a: Sortable, b: Sortable) => a.title.localeCompare(b.title, undefined, { sensitivity: "base" });
const left = (s: Sortable) => s.episodes.length - s.watched;

const order: Record<Sort, (a: Sortable, b: Sortable) => number> = {
  title: byTitle,
  recent: (a, b) => b.added - a.added,
  watched: (a, b) => b.updated - a.updated,
  episodes: (a, b) => b.episodes.length - a.episodes.length,
  remaining: (a, b) => left(b) - left(a),
  // Finished series go last.
  progress: (a, b) => +!left(a) - +!left(b) || b.watched / b.episodes.length - a.watched / a.episodes.length,
};

export function sortSeries<T extends Sortable>(list: T[], sort: Sort): T[] {
  return [...list].sort((a, b) => order[sort](a, b) || byTitle(a, b));
}

/** The matching episode each series played last, most recent series first. */
export function latestOfEach<E extends { updated: number }, S extends { episodes: E[] }>(list: S[], matches: (ep: E) => boolean) {
  return list.flatMap(series => {
    const found = series.episodes.filter(matches);
    return found.length ? [{ series, ep: found.reduce((a, b) => b.updated > a.updated ? b : a) }] : [];
  }).sort((a, b) => b.ep.updated - a.ep.updated);
}
