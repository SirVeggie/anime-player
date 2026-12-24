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

/**
 * One episode per series, most recently played series first: the one to go on with after the last played.
 * That is `next`, unless everything after it is watched. Otherwise the last one left halfway.
 */
export function continueWith<E extends { updated: number }, S extends { episodes: E[]; next: E; updated: number }>(
  list: S[], matches: (ep: E) => boolean, halfway: (ep: E) => boolean, watched: (ep: E) => boolean) {
  return list.flatMap(series => {
    const { next, episodes } = series;
    // After the last episode, next starts over.
    const goesOn = episodes.indexOf(next) >= episodes.findIndex(ep => ep.updated === series.updated);
    if (series.updated > 0 && goesOn && !watched(next) && matches(next)) return [{ series, ep: next, at: series.updated }];
    const found = series.episodes.filter(ep => halfway(ep) && matches(ep));
    if (!found.length) return [];
    const ep = found.reduce((a, b) => b.updated > a.updated ? b : a);
    return [{ series, ep, at: ep.updated }];
  }).sort((a, b) => b.at - a.at);
}
