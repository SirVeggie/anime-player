import "./ExportScreen.css";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { filterAnimeByText } from "../animeGridFilter";
import {
  exportCancel,
  exportGetSettings,
  exportPlan,
  exportRetry,
  exportSetDestination,
  exportSetSkipWatched,
  exportStart,
} from "../api";
import { countEpisodes, exportResultMessage, pickForExport, setExportPicks, useExportPicks, useExportStatus } from "../exportClient";
import type { AnimeSearchEntry, AnimeSummary, ExportDestination, ExportPlan, ExportSeriesPlan, ExportStatus } from "../types";
import { animeDisplayTitle, animeTooltipTitle, errorMessage, formatDurationMs, formatSize } from "../utils";
import { CustomCheckbox } from "./CustomCheckbox";
import { GridTextFilter } from "./GridFilterBar";
import { ViewHeader } from "./ViewHeader";

const PLAN_DELAY_MS = 200;
const size = (bytes: number) => formatSize(bytes) || "0 B";

export function ExportScreen(props: {
  anime: AnimeSummary[];
  searchIndex: AnimeSearchEntry[];
  preferAnilistDisplayTitle: boolean;
  onBack: () => void;
  onError: (message: string) => void;
}) {
  const { anime, searchIndex, preferAnilistDisplayTitle, onBack, onError } = props;
  const status = useExportStatus();
  const running = status?.state === "running";
  const picks = useExportPicks();
  const [destination, setDestination] = useState<ExportDestination | null>(null);
  const [skipWatched, setSkipWatched] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [query, setQuery] = useState("");
  const [selectedOnly, setSelectedOnly] = useState(false);
  const [plan, setPlan] = useState<ExportPlan | null>(null);
  const [planError, setPlanError] = useState<string | null>(null);
  const [planning, setPlanning] = useState(false);
  const [starting, setStarting] = useState(false);
  const planRequest = useRef(0);

  const refresh = useCallback(async () => {
    try {
      const settings = await exportGetSettings();
      setDestination(settings.destination);
      setSkipWatched(settings.skipWatched);
    } catch (e) {
      onError(errorMessage(e));
    } finally {
      setLoaded(true);
    }
    // onError is a new function on every render of App.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // The drive may come and go while the app is in the background.
  useEffect(() => {
    void refresh();
    const onFocus = () => void refresh();
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [refresh, running]);

  const available = useMemo(() => new Set(anime.map((item) => item.id)), [anime]);
  const chosen = useMemo(
    () => [...picks].filter(([id]) => available.has(id)).map(([animeId, mode]) => ({ animeId, mode })),
    [available, picks],
  );

  useEffect(() => {
    const request = ++planRequest.current;
    setPlanError(null);
    if (!destination || destination.problem || chosen.length === 0 || running) {
      setPlan(null);
      setPlanning(false);
      return;
    }
    setPlanning(true);
    const timer = window.setTimeout(() => {
      exportPlan(destination.path, chosen, skipWatched)
        .then((next) => {
          if (request === planRequest.current) setPlan(next);
        })
        .catch((e) => {
          if (request !== planRequest.current) return;
          setPlan(null);
          setPlanError(errorMessage(e));
        })
        .finally(() => {
          if (request === planRequest.current) setPlanning(false);
        });
    }, PLAN_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [chosen, destination, running, skipWatched]);

  const rows = useMemo(() => {
    const matching = filterAnimeByText(anime, query, searchIndex).map((item) => ({
      item,
      title: animeDisplayTitle(item, preferAnilistDisplayTitle),
    }));
    return matching.sort((a, b) => a.title.localeCompare(b.title, undefined, { sensitivity: "base" }));
  }, [anime, preferAnilistDisplayTitle, query, searchIndex]);
  const visible = selectedOnly && chosen.length > 0 ? rows.filter(({ item }) => picks.has(item.id)) : rows;
  const plans = useMemo(() => new Map(plan?.series.map((series) => [series.animeId, series])), [plan]);

  const chooseFolder = async () => {
    try {
      const picked = await open({ directory: true, multiple: false, title: "Choose a folder on the drive" });
      if (typeof picked !== "string" || !picked) return;
      await exportSetDestination(picked);
      await refresh();
    } catch (e) {
      onError(errorMessage(e));
    }
  };

  const toggle = (animeId: number, selected: boolean) => {
    if (selected) {
      pickForExport(animeId);
      return;
    }
    const next = new Map(picks);
    next.delete(animeId);
    setExportPicks(next);
  };

  const changeSkipWatched = (enabled: boolean) => {
    setSkipWatched(enabled);
    exportSetSkipWatched(enabled).catch((e) => onError(errorMessage(e)));
  };

  const act = async (action: () => Promise<void>) => {
    setStarting(true);
    try {
      await action();
    } catch (e) {
      onError(errorMessage(e));
    } finally {
      setStarting(false);
    }
  };

  const canStart =
    destination != null && !running && !starting && !planning && plan != null && plan.fits && plan.copy + plan.present > 0;

  return (
    <>
      <ViewHeader
        title="Export"
        subtitle="Copy series to a USB drive or SD card and play them from there in Kinokoi for Android."
        onBack={onBack}
      />

      {status && status.state !== "idle" ? (
        <ExportProgress
          status={status}
          busy={starting}
          onCancel={() => void exportCancel().catch((e) => onError(errorMessage(e)))}
          onRetry={() => void act(exportRetry)}
        />
      ) : null}

      <section className="panel">
        <div className="panel-heading">
          <h2>Destination</h2>
          <button type="button" onClick={() => void chooseFolder()}>
            {destination ? "Change folder" : "Choose folder"}
          </button>
        </div>
        {destination ? (
          <>
            <div className="export-path" title={destination.path}>
              {destination.path}
            </div>
            {destination.total > 0 ? (
              <>
                <div className="job-progress-track export-space" aria-hidden>
                  <div
                    className="job-progress-fill"
                    style={{ width: `${100 - (destination.free / destination.total) * 100}%` }}
                  />
                </div>
                <p className="muted">
                  {size(destination.free)} free of {size(destination.total)}
                </p>
              </>
            ) : null}
            {destination.problem ? <p className="error export-problem">{destination.problem}</p> : null}
          </>
        ) : loaded ? (
          <p className="muted">Choose a folder on the drive, such as one named Anime. Each series gets its own folder in it.</p>
        ) : null}
      </section>

      <section className="panel">
        <div className="panel-heading">
          <h2>Series</h2>
          <div className="export-tools">
            <CustomCheckbox
              checked={skipWatched}
              onChange={changeSkipWatched}
              label="Skip watched episodes"
              tooltip="Remaining leaves out later episodes that you have already watched"
            />
            <CustomCheckbox
              checked={selectedOnly && chosen.length > 0}
              disabled={chosen.length === 0}
              onChange={setSelectedOnly}
              label={`Selected only (${chosen.length})`}
            />
            <GridTextFilter value={query} onChange={setQuery} />
          </div>
        </div>
        {visible.length === 0 ? (
          <p className="muted">{anime.length === 0 ? "The library is empty." : "No series match."}</p>
        ) : (
          <div className="export-list">
            {visible.map(({ item, title }) => {
              const mode = picks.get(item.id);
              return (
                <div key={item.id} className={mode ? "export-row export-row--selected" : "export-row"}>
                  <div className="export-row-main" title={animeTooltipTitle(item)}>
                    <CustomCheckbox checked={mode != null} onChange={(selected) => toggle(item.id, selected)} label={title} />
                    <p className="muted export-row-meta">
                      {mode ? describePlan(item, plans.get(item.id)) : describeSeries(item)}
                    </p>
                    {mode ? plans.get(item.id)?.problems.map((problem) => (
                      <p key={problem} className="muted stat-warning export-row-meta">{problem}</p>
                    )) : null}
                  </div>
                  {mode ? (
                    <div className="export-mode" role="group" aria-label={`Episodes of ${title}`}>
                      <button type="button" aria-pressed={mode === "remaining"} onClick={() => pickForExport(item.id, "remaining")}>
                        Remaining
                      </button>
                      <button type="button" aria-pressed={mode === "all"} onClick={() => pickForExport(item.id, "all")}>
                        All
                      </button>
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>
        )}
      </section>

      {chosen.length > 0 ? (
        <section className="export-summary" aria-live="polite">
          <div>
            <Summary destination={destination} plan={plan} error={planError} running={running} />
          </div>
          <button
            type="button"
            className="export-start"
            disabled={!canStart}
            onClick={() => destination && void act(() => exportStart(destination.path, chosen, skipWatched))}
          >
            {plan && plan.copy === 0 && plan.present > 0 ? "Refresh details" : "Start export"}
          </button>
        </section>
      ) : null}
    </>
  );
}

function describeSeries(item: AnimeSummary): string {
  const count = countEpisodes(item.episode_count);
  return item.unwatched_count > 0 ? `${count}, ${item.unwatched_count} unwatched` : `${count}, all watched`;
}

function describePlan(item: AnimeSummary, plan: ExportSeriesPlan | undefined): string {
  if (!plan) return describeSeries(item);
  const parts = [plan.copy > 0 ? `${countEpisodes(plan.copy)} to copy, ${size(plan.bytes)}` : "Nothing to copy"];
  if (plan.from) parts.push(`from ${plan.from}`);
  if (plan.present > 0) parts.push(`${plan.present} already on the drive`);
  return parts.join(" · ");
}

function Summary(props: {
  destination: ExportDestination | null;
  plan: ExportPlan | null;
  error: string | null;
  running: boolean;
}) {
  const { destination, plan, error, running } = props;
  if (running) return <strong>An export is running</strong>;
  if (!destination) return <strong>Choose a destination folder first</strong>;
  if (error || destination.problem) return <span className="error">{error ?? destination.problem}</span>;
  if (!plan) return <strong>Checking the drive…</strong>;
  const present = plan.present > 0 ? `${plan.present} already on the drive` : null;
  if (plan.copy === 0) {
    return (
      <>
        <strong>Nothing new to copy</strong>
        <p className="muted">
          {present ? `${present}. Covers and episode details can be refreshed.` : "The selected series have no episodes to export."}
        </p>
      </>
    );
  }
  return (
    <>
      <strong>
        {countEpisodes(plan.copy)} to copy{present ? `, ${present}` : ""}
      </strong>
      {plan.fits ? (
        <p className="muted">
          {size(plan.bytes)} of {size(plan.available)} available. 1 GB always stays free.
        </p>
      ) : (
        <p className="error">
          Needs {size(plan.bytes)}, but only {size(plan.available)} is available with 1 GB kept free. Select less or free some
          space.
        </p>
      )}
    </>
  );
}

function ExportProgress(props: { status: ExportStatus; busy: boolean; onCancel: () => void; onRetry: () => void }) {
  const { status, busy, onCancel, onRetry } = props;
  const running = status.state === "running";
  const left = status.totalBytes - status.bytes;
  const canRetry = !running && (status.state !== "done" || status.failures.length > 0);
  const heading = {
    idle: "",
    running: status.canceling ? "Canceling…" : "Exporting",
    done: status.failures.length > 0 ? "Finished with problems" : "Export finished",
    canceled: "Export canceled",
    failed: "Export stopped",
  }[status.state];
  return (
    <section className="panel" aria-label="Export progress">
      <div className="panel-heading">
        <h2>{heading}</h2>
        {running ? (
          <button type="button" disabled={status.canceling} onClick={onCancel}>
            Cancel
          </button>
        ) : canRetry ? (
          <button type="button" disabled={busy} onClick={onRetry}>
            Retry
          </button>
        ) : null}
      </div>
      {running ? (
        <>
          <div className="export-path" title={status.file}>
            {status.file ? `${status.series} · ${status.file}` : "Preparing…"}
          </div>
          <div
            className="job-progress-track export-space"
            role="progressbar"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={Math.round(status.totalBytes > 0 ? (status.bytes / status.totalBytes) * 100 : 0)}
          >
            <div
              className="job-progress-fill"
              style={{ width: `${status.totalBytes > 0 ? (status.bytes / status.totalBytes) * 100 : 0}%` }}
            />
          </div>
          <p className="muted">
            {[
              `${status.copied} of ${countEpisodes(status.total)} done`,
              `${size(status.bytes)} of ${size(status.totalBytes)}`,
              status.speed > 0 ? `${size(status.speed)}/s` : null,
              status.speed > 0 && left > 0 ? `${formatDurationMs((left / status.speed) * 1000)} left` : null,
            ]
              .filter(Boolean)
              .join(" · ")}
          </p>
          <p className="muted">Keep the drive connected. You can use the rest of the app meanwhile.</p>
        </>
      ) : (
        <p className={status.state === "failed" ? "error export-problem" : "export-result"}>{exportResultMessage(status)}</p>
      )}
      {status.failures.length > 0 ? (
        <ul className="export-failures">
          {status.failures.map((failure, index) => (
            <li key={index}>
              <strong>{failure.file || failure.series}</strong>
              <span className="muted">{failure.error}</span>
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}
