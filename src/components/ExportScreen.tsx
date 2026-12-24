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
import { errorMessage, formatDurationMs, formatSize } from "../utils";
import { GRID_SORT_OPTIONS, gridSortLabel, readStoredGridSort, sortAnimeForGrid } from "../animeGridSort";
import { AnimeCardGrid } from "./AnimeGrid";
import { CustomDropdown } from "./CustomDropdown";
import { FolderOpenIcon } from "./Icons";
import { ProgressSync } from "./ProgressSync";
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
  const [sort, setSort] = useState(readStoredGridSort);
  const [selectedOnly, setSelectedOnly] = useState(false);
  const [plan, setPlan] = useState<ExportPlan | null>(null);
  const [planError, setPlanError] = useState<string | null>(null);
  const [planning, setPlanning] = useState(false);
  const [starting, setStarting] = useState(false);
  const toolsRef = useRef<HTMLDivElement>(null);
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
    setPlan(null);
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

  const sorted = useMemo(
    () => sortAnimeForGrid(filterAnimeByText(anime, query, searchIndex), sort, preferAnilistDisplayTitle),
    [anime, preferAnilistDisplayTitle, query, searchIndex, sort],
  );
  const visible = useMemo(
    () => selectedOnly ? sorted.filter((item) => picks.has(item.id)) : sorted,
    [picks, selectedOnly, sorted],
  );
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
    if (chosen.length === 1) setSelectedOnly(false);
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
    <div className="export-screen">
      <ViewHeader
        title="Export"
        subtitle="Copy series to a USB drive or SD card for Kinokoi on Android."
        onBack={onBack}
        action={anime.length > 0 && (
          <>
            <GridTextFilter value={query} onChange={setQuery} />
            <CustomDropdown label={`Sort: ${gridSortLabel(sort)}`} options={[...GRID_SORT_OPTIONS]} value={sort} onChange={setSort} />
          </>
        )}
      />

      {status && status.state !== "idle" ? (
        <ExportProgress
          status={status}
          busy={starting}
          onCancel={() => void exportCancel().catch((e) => onError(errorMessage(e)))}
          onRetry={() => void act(exportRetry)}
        />
      ) : null}

      <section className="panel export-destination" aria-label="Destination">
        <FolderOpenIcon />
        <div className="export-folder">
          <strong className="export-path" title={destination?.path}>{destination?.path ?? "Destination"}</strong>
          {destination?.problem ? <p className="error export-problem">{destination.problem}</p> : null}
          {!destination && loaded ? <p className="muted">Choose a folder on your drive. Each series gets its own subfolder.</p> : null}
          {destination && destination.total > 0 ? (
            <div className="export-capacity">
              <div className="job-progress-track" aria-hidden>
                <div className="job-progress-fill" style={{ width: `${100 - destination.free / destination.total * 100}%` }} />
              </div>
              <span className="muted">{size(destination.free)} free of {size(destination.total)}</span>
            </div>
          ) : null}
        </div>
        <button type="button" onClick={() => void chooseFolder()}>
          {destination ? "Change folder" : "Choose folder"}
        </button>
        <ProgressSync destination={destination} />
      </section>

      <div ref={toolsRef} className="panel-heading export-tools">
        <h2>Series <span className="muted">{visible.length === anime.length ? anime.length : `${visible.length} of ${anime.length}`}</span></h2>
        <CustomCheckbox
          checked={skipWatched}
          onChange={changeSkipWatched}
          label="Skip watched episodes"
          tooltip="In Remaining mode, skip later episodes you have already watched"
        />
        <CustomCheckbox
          checked={selectedOnly}
          disabled={!chosen.length}
          onChange={setSelectedOnly}
          label={`Selected only (${chosen.length})`}
        />
      </div>
      {visible.length === 0 ? (
        <div className="empty empty--wide">
          <h2>{anime.length ? "No titles match this filter" : "The library is empty"}</h2>
          {anime.length > 0 && (
            <button type="button" onClick={() => { setQuery(""); setSelectedOnly(false); }}>Show all</button>
          )}
        </div>
      ) : (
        <AnimeCardGrid
          anime={visible}
          preferAnilistDisplayTitle={preferAnilistDisplayTitle}
          onOpenAnime={(item) => toggle(item.id, !picks.has(item.id))}
          selection={{
            isSelected: (item) => picks.has(item.id),
            renderControls: (item, title) => {
              const mode = picks.get(item.id);
              if (!mode) return null;
              const series = plans.get(item.id);
              return (
                <div className="export-options">
                  <div className="export-mode" role="group" aria-label={`Episodes of ${title}`}>
                    <button type="button" aria-pressed={mode === "remaining"} onClick={() => pickForExport(item.id, "remaining")}>
                      Remaining
                    </button>
                    <button type="button" aria-pressed={mode === "all"} onClick={() => pickForExport(item.id, "all")}>
                      All
                    </button>
                  </div>
                  {series && (
                    <div className="export-details">
                      <SeriesDetails plan={series} />
                      {series.problems.map((problem, index) => <div key={index} className="stat-warning">{problem}</div>)}
                    </div>
                  )}
                </div>
              );
            },
          }}
        />
      )}

      {chosen.length > 0 ? (
        <section className="export-summary" aria-live="polite">
          <div>
            <Summary destination={destination} plan={planning ? null : plan} error={planError} running={running} />
          </div>
          <div className="export-actions">
            <button type="button" aria-pressed={selectedOnly} onClick={() => {
              setSelectedOnly(!selectedOnly);
              setQuery("");
              toolsRef.current?.scrollIntoView({ block: "nearest" });
            }}>
              {selectedOnly ? "Show all" : `Review selected (${chosen.length})`}
            </button>
            <button
              type="button"
              className="export-start"
              disabled={!canStart}
              onClick={() => destination && void act(() => exportStart(destination.path, chosen, skipWatched))}
            >
              {planning ? "Checking…" : plan && plan.copy === 0 && plan.present > 0 ? "Refresh details" : "Start export"}
            </button>
          </div>
        </section>
      ) : null}
    </div>
  );
}

function SeriesDetails({ plan }: { plan: ExportSeriesPlan }) {
  return (
    <>
      <strong>{plan.copy > 0 ? `${countEpisodes(plan.copy)} · ${size(plan.bytes)}` : "Nothing to copy"}</strong>
      {plan.from && <div>From {plan.from}</div>}
      {plan.present > 0 && <div>{plan.present} already on drive</div>}
    </>
  );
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
