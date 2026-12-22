import { invoke } from "@tauri-apps/api/core";
import type {
  AnilistAuthState,
  AnilistLocalProgressApplyResult,
  AnilistMediaStatus,
  AnilistProgressSyncResult,
  AnilistSearchResult,
  AnimeSearchEntry,
  Category,
  DeleteAnimeFilesSummary,
  ClearAnimeLocalDataSummary,
  Episode,
  ExportPick,
  ExportPlan,
  ExportSettings,
  ExportStatus,
  PhonePairing,
  PhoneState,
  LibraryState,
  LibraryOperationRecord,
  LibraryOpsSnapshot,
  LocalDataCleanupSummary,
  LocalDataStats,
  MpvTrack,
  TrackPref,
  MpvPlaybackEndState,
  MpvVideoGeometry,
  AnimeOpEdAnalysisSummary,
  ManualOpEdTemplate,
  PrepareManualOpEdRematchResult,
  EnqueueJobResult,
  EnqueueOpEdChromaAnimeJob,
  EnqueueOpEdChromaEpisodeJob,
  EnqueueOpEdDetectJob,
  EnqueueEpisodePageScrubSprites,
  EnqueueScrubSpriteJob,
  JobPriority,
  JobsSnapshot,
  ScrubSpriteReady,
  ProgressOverrideSummary,
  RegexRule,
  RegexRuleInput,
  RenameAnimeSummary,
  RenameFileRequest,
  RenameFilesSummary,
  RootFolder,
  ScanSummary,
  UpdateStatus,
  VideoFile,
} from "./types";

export function getLibraryState(): Promise<LibraryState> {
  return invoke("get_library_state");
}

export function getAnimeSearchIndex(): Promise<AnimeSearchEntry[]> {
  return invoke("get_anime_search_index");
}

export function setPreferAnilistDisplayTitle(enabled: boolean): Promise<LibraryState> {
  return invoke("set_prefer_anilist_display_title", { enabled });
}

export function setHideAnilistFeatures(enabled: boolean): Promise<LibraryState> {
  return invoke("set_hide_anilist_features", { enabled });
}

export function setSkipOpEd(enabled: boolean): Promise<LibraryState> {
  return invoke("set_skip_op_ed", { enabled });
}

export function setAutoOpEdDetect(enabled: boolean): Promise<LibraryState> {
  return invoke("set_auto_op_ed_detect", { enabled });
}

export function setDontSkipFirstEpisodeOpEd(enabled: boolean): Promise<LibraryState> {
  return invoke("set_dont_skip_first_episode_op_ed", { enabled });
}

export function setCleanUnusedScrubSprites(enabled: boolean): Promise<LibraryState> {
  return invoke("set_clean_unused_scrub_sprites", { enabled });
}

export function setAutomaticFileDiscovery(enabled: boolean): Promise<LibraryState> {
  return invoke("set_automatic_file_discovery", { enabled });
}

export function setLaunchAtStartup(enabled: boolean): Promise<LibraryState> {
  return invoke("set_launch_at_startup", { enabled });
}

export function setCloseIntoTray(enabled: boolean): Promise<LibraryState> {
  return invoke("set_close_into_tray", { enabled });
}

export function setCheckForUpdates(enabled: boolean): Promise<LibraryState> {
  return invoke("set_check_for_updates", { enabled });
}

export function setSkippedUpdateVersion(version: string | null): Promise<LibraryState> {
  return invoke("set_skipped_update_version", { version });
}

export function updaterGetStatus(): Promise<UpdateStatus> {
  return invoke("updater_get_status");
}

export function updaterCheck(): Promise<UpdateStatus> {
  return invoke("updater_check");
}

export function updaterStartDownload(): Promise<UpdateStatus> {
  return invoke("updater_start_download");
}

export function updaterApplyAndRestart(): Promise<void> {
  return invoke("updater_apply_and_restart");
}

export function confirmQuit(): Promise<void> {
  return invoke("confirm_quit");
}

export function hideToTray(): Promise<void> {
  return invoke("hide_to_tray");
}

export function addRootFolder(path: string): Promise<RootFolder> {
  return invoke("add_root_folder", { path });
}

export function removeRootFolder(id: number): Promise<void> {
  return invoke("remove_root_folder", { id });
}

export function rescanLibrary(): Promise<ScanSummary> {
  return invoke("rescan_library");
}

export function getLocalDataStats(): Promise<LocalDataStats> {
  return invoke("get_local_data_stats");
}

export function cleanLocalData(): Promise<LocalDataCleanupSummary> {
  return invoke("clean_local_data");
}

export function libraryOpsGetSnapshot(): Promise<LibraryOpsSnapshot> {
  return invoke("library_ops_get_snapshot");
}

export function libraryOpsRequestDeleteAnime(animeId: number): Promise<LibraryOperationRecord> {
  return invoke("library_ops_request_delete_anime", { animeId });
}

export function libraryOpsRequestDeleteEpisode(episodeId: number): Promise<LibraryOperationRecord> {
  return invoke("library_ops_request_delete_episode", { episodeId });
}

export function libraryOpsRequestCleanLocalData(): Promise<LibraryOperationRecord> {
  return invoke("library_ops_request_clean_local_data");
}

export function libraryOpsRequestRescan(): Promise<LibraryOperationRecord> {
  return invoke("library_ops_request_rescan");
}

export function libraryOpsRequestLocalDataStatsRefresh(): Promise<LibraryOperationRecord> {
  return invoke("library_ops_request_local_data_stats_refresh");
}

export function createCategory(name: string): Promise<Category> {
  return invoke("create_category", { name });
}

export function deleteCategory(id: number): Promise<void> {
  return invoke("delete_category", { id });
}

export function setDefaultCategory(id: number): Promise<Category> {
  return invoke("set_default_category", { id });
}

export function reorderCategories(categoryIds: number[]): Promise<void> {
  return invoke("reorder_categories", { categoryIds });
}

export function moveAnimeToCategory(animeId: number, categoryId: number): Promise<void> {
  return invoke("move_anime_to_category", { animeId, categoryId });
}

export function createRegexRule(input: RegexRuleInput): Promise<RegexRule> {
  return invoke("create_regex_rule", { input });
}

export function updateRegexRule(id: number, input: RegexRuleInput): Promise<RegexRule> {
  return invoke("update_regex_rule", { id, input });
}

export function deleteRegexRule(id: number): Promise<void> {
  return invoke("delete_regex_rule", { id });
}

export function resetRegexRulesToDefaults(): Promise<RegexRule[]> {
  return invoke("reset_regex_rules_to_defaults");
}

export function listEpisodes(animeId: number): Promise<Episode[]> {
  return invoke("list_episodes", { animeId });
}

export function listRootVideoFiles(): Promise<VideoFile[]> {
  return invoke("list_root_video_files");
}

export function deleteAnimeFiles(animeId: number): Promise<DeleteAnimeFilesSummary> {
  return invoke("delete_anime_files", { animeId });
}

export function deleteEpisodeFiles(episodeId: number): Promise<DeleteAnimeFilesSummary> {
  return invoke("delete_episode_files", { episodeId });
}

export function clearAnimeLocalData(animeId: number): Promise<ClearAnimeLocalDataSummary> {
  return invoke("clear_anime_local_data", { animeId });
}

export function validateFileRenames(renames: RenameFileRequest[]): Promise<void> {
  return invoke("validate_file_renames", { renames });
}

export function renameFiles(renames: RenameFileRequest[]): Promise<RenameFilesSummary> {
  return invoke("rename_files", { renames });
}

export function renameAnime(animeId: number, newTitle: string): Promise<RenameAnimeSummary> {
  return invoke("rename_anime", { animeId, newTitle });
}

export function openAnimeEpisodeFolder(animeId: number): Promise<void> {
  return invoke("open_anime_episode_folder", { animeId });
}

export function openEpisodeFolder(episodeId: number): Promise<void> {
  return invoke("open_episode_folder", { episodeId });
}

/** Which enabled detection rule matches this anime's files (same logic as rescan; not persisted). */
export function getMatchingDetectionRuleName(animeId: number): Promise<string | null> {
  return invoke("get_matching_detection_rule_name", { animeId });
}

export function setAnimeTrackerOffset(animeId: number, trackerOffset: number): Promise<void> {
  return invoke("set_anime_tracker_offset", { animeId, trackerOffset });
}

export function setAnimeCustomThumbnailPath(animeId: number, customThumbnailPath: string | null): Promise<void> {
  return invoke("set_anime_custom_thumbnail_path", { animeId, customThumbnailPath });
}

export function overrideAnimeProgress(animeId: number, progress: number): Promise<ProgressOverrideSummary> {
  return invoke("override_anime_progress", { animeId, progress });
}

export function getFileThumbnail(path: string, size: number): Promise<string | null> {
  return invoke("get_file_thumbnail", { path, size });
}

export function getScrubSpriteIfReady(path: string): Promise<ScrubSpriteReady | null> {
  return invoke("get_scrub_sprite_if_ready_cmd", { path });
}

export function scrubSpriteIsCached(path: string): Promise<boolean> {
  return invoke("scrub_sprite_is_cached_cmd", { path });
}

export function jobsGetSnapshot(): Promise<JobsSnapshot> {
  return invoke("jobs_get_snapshot");
}

export function jobsSetMaxParallel(maxParallel: number): Promise<void> {
  return invoke("jobs_set_max_parallel", { maxParallel });
}

export function jobsSetTypeMaxParallel(
  resourceType: string,
  maxParallel: number,
): Promise<void> {
  return invoke("jobs_set_type_max_parallel", { resourceType, maxParallel });
}

export function jobsCancel(jobId: string): Promise<void> {
  return invoke("jobs_cancel", { jobId });
}

export function jobsCancelAll(): Promise<void> {
  return invoke("jobs_cancel_all");
}

export function jobsEnqueueScrubSprite(request: EnqueueScrubSpriteJob): Promise<EnqueueJobResult> {
  return invoke("jobs_enqueue_scrub_sprite", { request });
}

export function jobsEnqueueEpisodePageScrubSprites(
  request: EnqueueEpisodePageScrubSprites,
): Promise<void> {
  return invoke("jobs_enqueue_episode_page_scrub_sprites", { request });
}

export function jobsEnqueueEpisodePageOpEd(request: EnqueueOpEdDetectJob): Promise<void> {
  return invoke("jobs_enqueue_episode_page_op_ed", { request });
}

export function jobsEnqueueOpEdDetect(request: EnqueueOpEdDetectJob): Promise<EnqueueJobResult> {
  return invoke("jobs_enqueue_op_ed_detect", { request });
}

export function jobsEnqueueOpEdChromaForAnime(
  request: EnqueueOpEdChromaAnimeJob,
): Promise<EnqueueJobResult> {
  return invoke("jobs_enqueue_op_ed_chroma_for_anime", { request });
}

export function jobsEnqueueOpEdChromaForEpisode(
  request: EnqueueOpEdChromaEpisodeJob,
): Promise<EnqueueJobResult> {
  return invoke("jobs_enqueue_op_ed_chroma_for_episode", { request });
}

export function resetAnimeOpEdAnalysis(animeId: number): Promise<void> {
  return invoke("reset_anime_op_ed_analysis_cmd", { animeId });
}

export function getAnimeOpEdSummary(animeId: number): Promise<AnimeOpEdAnalysisSummary> {
  return invoke("get_anime_op_ed_summary_cmd", { animeId });
}

export function listManualOpEdTemplates(animeId: number): Promise<ManualOpEdTemplate[]> {
  return invoke("list_manual_op_ed_templates_cmd", { animeId });
}

export function countManualOpEdTemplates(animeId: number): Promise<number> {
  return invoke("count_manual_op_ed_templates_cmd", { animeId });
}

export function saveManualOpEdTemplate(request: {
  animeId: number;
  kind: string;
  episodeId: number;
  startSec: number;
  durationSec: number;
}): Promise<number> {
  return invoke("save_manual_op_ed_template_cmd", {
    animeId: request.animeId,
    kind: request.kind,
    episodeId: request.episodeId,
    startSec: request.startSec,
    durationSec: request.durationSec,
  });
}

export function updateManualOpEdTemplate(request: {
  templateId: number;
  startSec: number;
  durationSec: number;
}): Promise<void> {
  return invoke("update_manual_op_ed_template_cmd", {
    templateId: request.templateId,
    startSec: request.startSec,
    durationSec: request.durationSec,
  });
}

export function deleteManualOpEdTemplate(templateId: number): Promise<void> {
  return invoke("delete_manual_op_ed_template_cmd", { templateId });
}

export function probeVideoFps(path: string): Promise<number> {
  return invoke("probe_video_fps_cmd", { path });
}

export function probeVideoDuration(path: string): Promise<number> {
  return invoke("probe_video_duration_cmd", { path });
}

export function prepareManualOpEdRematch(
  animeId: number,
  animeTitle?: string | null,
): Promise<PrepareManualOpEdRematchResult> {
  return invoke("prepare_manual_op_ed_rematch_cmd", { animeId, animeTitle: animeTitle ?? null });
}

export function mpvSetPreviewRect(request: {
  x: number;
  y: number;
  width: number;
  height: number;
  windowWidth: number;
  windowHeight: number;
}): Promise<void> {
  return invoke("mpv_set_preview_rect", request);
}

export function mpvClearPreviewRect(windowWidth: number, sidebarPx: number): Promise<void> {
  return invoke("mpv_clear_preview_rect", { windowWidth, sidebarPx });
}

export function jobsSetJobPriority(jobId: string, priority: JobPriority): Promise<void> {
  return invoke("jobs_set_job_priority", { jobId, priority });
}

export function jobsSetScrubSpritePriorityForPaths(
  paths: string[],
  priority: JobPriority,
): Promise<void> {
  return invoke("jobs_set_scrub_sprite_priority_for_paths", { paths, priority });
}

export function jobsSetOpEdDetectPriorityForAnime(
  animeId: number,
  priority: JobPriority,
): Promise<void> {
  return invoke("jobs_set_op_ed_detect_priority_for_anime", { animeId, priority });
}

export function jobsSetOpEdChromaPriorityForAnime(
  animeId: number,
  priority: JobPriority,
): Promise<void> {
  return invoke("jobs_set_op_ed_chroma_priority_for_anime", { animeId, priority });
}

export function jobsSetOpEdChromaPriorityForEpisodes(
  episodeIds: number[],
  priority: JobPriority,
): Promise<void> {
  return invoke("jobs_set_op_ed_chroma_priority_for_episodes", { episodeIds, priority });
}

export function getMpvTracks(): Promise<MpvTrack[]> {
  return invoke("mpv_get_tracks");
}

export function selectMpvAudioTrack(trackId: number): Promise<void> {
  return invoke("mpv_select_audio_track", { trackId });
}

export function selectMpvSubtitleTrack(trackId: number | null): Promise<void> {
  return invoke("mpv_select_subtitle_track", { trackId });
}

export function addMpvSubtitleFile(path: string): Promise<void> {
  return invoke("mpv_add_subtitle_file", { path });
}

export function applySavedTrackPrefs(animeId: number, episodeId: number): Promise<TrackPref> {
  return invoke("apply_saved_track_prefs", { animeId, episodeId });
}

export function saveTrackPrefs(
  animeId: number,
  episodeId: number,
  pref: TrackPref,
): Promise<TrackPref> {
  return invoke("save_track_prefs", { animeId, episodeId, pref });
}

export function setMpvVolume(volume: number): Promise<void> {
  return invoke("mpv_set_volume", { volume });
}

export function getMpvVideoGeometry(): Promise<MpvVideoGeometry | null> {
  return invoke("mpv_get_video_geometry");
}

export function getMpvTimePos(): Promise<number> {
  return invoke("mpv_get_time_pos");
}

export function getMpvPlaybackEndState(): Promise<MpvPlaybackEndState> {
  return invoke("mpv_get_playback_end_state");
}

export function stopMpv(): Promise<void> {
  return invoke("mpv_stop");
}

let minPositionSecondsToPersistCache: number | null = null;
let minPositionSecondsToPersistPromise: Promise<number> | null = null;

/** Mirrors `MIN_POSITION_SECONDS_TO_PERSIST` in `library.rs` (cached after first call). */
export function getMinPositionSecondsToPersist(): Promise<number> {
  if (minPositionSecondsToPersistCache !== null) {
    return Promise.resolve(minPositionSecondsToPersistCache);
  }
  if (!minPositionSecondsToPersistPromise) {
    minPositionSecondsToPersistPromise = invoke<number>("get_min_position_seconds_to_persist").then(
      (value) => {
        minPositionSecondsToPersistCache = value;
        return value;
      },
    );
  }
  return minPositionSecondsToPersistPromise;
}

export function saveEpisodeProgress(
  episodeId: number,
  positionSeconds: number,
  durationSeconds: number,
  watched: boolean,
): Promise<Episode> {
  return invoke("save_episode_progress", {
    episodeId,
    positionSeconds,
    durationSeconds,
    watched,
  });
}

export function getAnilistAuthState(): Promise<AnilistAuthState> {
  return invoke("get_anilist_auth_state");
}

export function setAnilistClientId(clientId: string): Promise<AnilistAuthState> {
  return invoke("set_anilist_client_id", { clientId });
}

export function getAnilistLoginUrl(): Promise<string> {
  return invoke("get_anilist_login_url");
}

export function completeAnilistLogin(callbackUrl: string): Promise<AnilistAuthState> {
  return invoke("complete_anilist_login", { callbackUrl });
}

export function logoutAnilist(): Promise<AnilistAuthState> {
  return invoke("logout_anilist");
}

export function searchAnilistAnime(query: string): Promise<AnilistSearchResult[]> {
  return invoke("search_anilist_anime", { query });
}

export function linkAnimeAnilist(animeId: number, anilistId: number): Promise<void> {
  return invoke("link_anime_anilist", { animeId, anilistId });
}

export function unlinkAnimeAnilist(animeId: number): Promise<void> {
  return invoke("unlink_anime_anilist", { animeId });
}

export function getAnilistCoverImage(animeId: number): Promise<string | null> {
  return invoke("get_anilist_cover_image", { animeId });
}

export function syncAnilistEpisodeProgress(episodeId: number): Promise<AnilistProgressSyncResult> {
  return invoke("sync_anilist_episode_progress", { episodeId });
}

export function getAnilistMediaStatus(animeId: number): Promise<AnilistMediaStatus | null> {
  return invoke("get_anilist_media_status", { animeId });
}

export function setAnilistMediaProgress(animeId: number, progress: number): Promise<AnilistMediaStatus> {
  return invoke("set_anilist_media_progress", { animeId, progress });
}

export function applyAnilistProgressToLocal(animeId: number): Promise<AnilistLocalProgressApplyResult | null> {
  return invoke("apply_anilist_progress_to_local", { animeId });
}

export function setAnilistMediaScore(animeId: number, score: number | null): Promise<AnilistMediaStatus> {
  return invoke("set_anilist_media_score", { animeId, score });
}

export function exportGetSettings(): Promise<ExportSettings> {
  return invoke("export_get_settings");
}

export function exportSetDestination(path: string): Promise<void> {
  return invoke("export_set_destination", { path });
}

export function exportSetSkipWatched(enabled: boolean): Promise<void> {
  return invoke("export_set_skip_watched", { enabled });
}

export function exportPlan(path: string, picks: ExportPick[], skipWatched: boolean): Promise<ExportPlan> {
  return invoke("export_plan", { path, picks, skipWatched });
}

export function exportStart(path: string, picks: ExportPick[], skipWatched: boolean): Promise<void> {
  return invoke("export_start", { path, picks, skipWatched });
}

export function exportRetry(): Promise<void> {
  return invoke("export_retry");
}

export function exportCancel(): Promise<void> {
  return invoke("export_cancel");
}

export function exportGetStatus(): Promise<ExportStatus> {
  return invoke("export_get_status");
}

export function phoneGetState(): Promise<PhoneState> {
  return invoke("phone_get_state");
}

export function phoneSetEnabled(enabled: boolean): Promise<PhoneState> {
  return invoke("phone_set_enabled", { enabled });
}

export function phoneCreatePairing(): Promise<PhonePairing> {
  return invoke("phone_create_pairing");
}

export function phoneSetDeviceManage(id: string, manage: boolean): Promise<PhoneState> {
  return invoke("phone_set_device_manage", { id, manage });
}

export function phoneRemoveDevice(id: string): Promise<PhoneState> {
  return invoke("phone_remove_device", { id });
}

export function phoneConnectRelay(invite: string): Promise<PhoneState> {
  return invoke("phone_connect_relay", { invite });
}

export function phoneDisconnectRelay(): Promise<PhoneState> {
  return invoke("phone_disconnect_relay");
}
