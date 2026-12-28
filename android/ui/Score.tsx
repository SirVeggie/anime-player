import { useEffect, useState } from "react";
import { post, type ScoreEvent } from "./bridge";

export const roundScore = (score: number) => String(Math.round(score * 10) / 10);

/** Shows and changes the score on AniList. The PC asks with its own login, so nothing here works without it. */
export function ScoreSheet({ id, title, pc, answer, close }: {
  id: string; title: string; pc: string; answer?: ScoreEvent; close: () => void;
}) {
  const [busy, setBusy] = useState<"look" | "save" | null>("look");
  /** What AniList has. Undefined until it is known. */
  const [known, setKnown] = useState<number | null>();
  const [draft, setDraft] = useState("");
  const look = () => { setBusy("look"); post({ action: "score", id }); };
  useEffect(look, [id]);
  useEffect(() => {
    if (answer?.id !== id) return;
    setBusy(null);
    if (answer.state !== "ready") return;
    setKnown(answer.score ?? null);
    setDraft(answer.score ? roundScore(answer.score) : "");
  }, [answer, id]);

  const last = answer?.id === id && !busy ? answer : undefined;
  if (busy === "look") return <div className="score-sheet"><p role="status">Asking {pc}…</p></div>;
  if (last?.state === "signedOut" || last?.state === "unlinked" || known === undefined) return <div className="score-sheet">
    <p role="alert">{last?.state === "signedOut" ? `${pc} isn’t logged in to AniList. Log in under Settings in Kinokoi on the PC, then try again.` :
      last?.state === "unlinked" ? "This series isn’t linked to AniList. Open it in Kinokoi on the PC, choose Link AniList, then try again." :
      last?.message ?? "Couldn’t get the score."}</p>
    <div className="sheet-actions">
      <button className="btn" onClick={close}>Close</button>
      <button className="btn primary" onClick={look}>Try again</button>
    </div>
  </div>;

  const score = draft.trim() ? Number(draft.replace(",", ".")) : 0;
  const valid = score >= 0 && score <= 100;
  const changed = valid && score !== Number(roundScore(known ?? 0));
  const step = (by: number) => setDraft(String(Math.min(100, Math.max(1, Math.round((valid ? score : 0) + by)))));
  return <form className="score-sheet" onSubmit={e => {
    e.preventDefault();
    if (!changed || busy) return;
    setBusy("save");
    post({ action: "score", id, score });
  }}>
    <strong>{title}</strong>
    <p>{known ? `Your score is ${roundScore(known)}.` : "You haven’t scored this yet."}</p>
    <div className="score-stepper">
      <button type="button" className="btn" aria-label="Lower score" disabled={!!busy || score <= 1} onClick={() => step(-1)}>−</button>
      <input inputMode="decimal" aria-label="Score from 1 to 100" placeholder="–" maxLength={5} value={draft} disabled={!!busy}
        onChange={e => setDraft(e.target.value)} />
      <button type="button" className="btn" aria-label="Raise score" disabled={!!busy || score >= 100} onClick={() => step(1)}>+</button>
    </div>
    {!valid ? <p role="alert" className="warning">Enter a score from 1 to 100.</p> :
      last?.state === "failed" ? <p role="alert" className="warning">Not confirmed. {last.message}</p> :
      last?.saving && !changed ? <p role="status" className="score-saved">{known ? `Saved. AniList now has ${roundScore(known)}.` : "Removed. AniList has no score now."}</p> :
      <p>Leave it empty to have no score.</p>}
    <div className="sheet-actions">
      <button type="button" className="btn" onClick={close}>Close</button>
      <button className="btn primary" disabled={!changed || !!busy}>{busy ? "Saving…" : score || !known ? "Save score" : "Remove score"}</button>
    </div>
  </form>;
}
