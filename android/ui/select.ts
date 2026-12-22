/** Which episodes "Download remaining" starts from and includes. */
export interface Choice {
  id: string;
  watched: boolean;
  /** Resume position in seconds, 0 when not started. */
  position: number;
  /** When it last played on this device, 0 if never. */
  updated: number;
}

/** The current episode in playback order. Earlier gaps are ignored, since they are usually just unmarked. */
export function currentIndex(list: Choice[]): number {
  let recent = -1;
  list.forEach((e, i) => { if (e.updated > 0 && (recent < 0 || e.updated > list[recent].updated)) recent = i; });
  if (recent >= 0) {
    if (!list[recent].watched) return recent;
    // Matches the series page's Play button.
    const next = list.findIndex((e, i) => i > recent && !e.watched);
    return next >= 0 ? next : recent + 1 < list.length ? recent + 1 : 0;
  }
  const started = list.findIndex(e => !e.watched && e.position > 0);
  if (started >= 0) return started;
  const seen = list.reduce((last, e, i) => e.watched ? i : last, -1);
  // A finished series starts over.
  return seen + 1 < list.length ? seen + 1 : 0;
}

/** From the current episode on, whatever its own watched mark says. Skipping applies only to later ones. */
export function remaining<T extends Choice>(list: T[], skipWatched: boolean): T[] {
  const from = currentIndex(list);
  return list.filter((e, i) => i === from || (i > from && !(skipWatched && e.watched)));
}
