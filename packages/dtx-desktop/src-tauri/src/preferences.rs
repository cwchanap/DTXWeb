use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

use serde::{Deserialize, Serialize};

use crate::error::{DesktopError, Result};
use crate::native_persistence::{
    app_data_file, lock_unpoisoned, read_json_or_default, read_json_or_default_for_write,
    resolve_dirs, write_json_atomic,
};

/// Serializes read-modify-write cycles on `preferences.json`. Both
/// `write_preferences` (UI layout saves) and the link-map writers do RMW on
/// the same file; without a lock, two concurrent calls can silently clobber
/// each other's updates (atomic rename prevents corruption but not lost
/// updates). The guard is held across the full RMW so the read, merge, and
/// write happen as one critical section.
///
/// `OnceLock` avoids a new dependency (available since Rust 1.70). Poisoned-
/// mutex recovery matches `DtxmaniaDbState` in `scores.rs`: a panic while
/// holding the lock is non-fatal — the next caller takes the inner value and
/// proceeds, since a stale preferences file is recoverable (defaults fallback)
/// and not worth poisoning the whole app over.
fn preferences_write_lock() -> &'static OnceLock<Mutex<()>> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    &LOCK
}

const MIN_DETAIL_WIDTH: f64 = 320.0;
const MAX_DETAIL_WIDTH: f64 = 640.0;

fn default_detail_pane_width() -> f64 {
    420.0
}

fn default_detail_pane_visible() -> bool {
    true
}

/// UI preferences persisted to `<data_dir>/dtxweb/preferences.json`, where
/// `data_dir` is the platform-appropriate per-user data directory
/// (`~/Library/Application Support` on macOS, `%APPDATA%` on Windows,
/// `$XDG_DATA_HOME`/`~/.local/share` on Linux). Pre-Tauri builds used
/// `~/.dtxweb/preferences.json` (a home-dir dotfile); that path is kept as a
/// read fallback so existing users' preferences migrate on the first write.
/// Every field has a serde default so older/partial files load cleanly as the
/// schema grows.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Preferences {
    #[serde(default = "default_detail_pane_width")]
    pub detail_pane_width: f64,
    #[serde(default = "default_detail_pane_visible")]
    pub detail_pane_visible: bool,
    /// DTXMania-song → cloud-simfile-id mappings for the Scores view (spec §5.3).
    /// Keyed by `"{songs.db absolute path}\\u{001f}{Songs.Id}"`, matching
    /// `songKey` in Scores.svelte — `Songs.Id` is only unique within one
    /// database file, so the path scopes links when the user switches DBs.
    /// Legacy unscoped keys (bare songId / title+artist) are orphaned and
    /// pruned on the next load. Empty by default so older preferences files
    /// without this field load cleanly.
    #[serde(default)]
    pub score_links: HashMap<String, String>,
    /// Workspace song folder → cloud-simfile-id mappings for manual
    /// (R2-only) catalog links, keyed by
    /// `"{userId}\u{1f}{canonicalRoot}\u{1f}{posixRelativePath}"`. The owner
    /// and root are derived natively from `AuthState`/`WorkspaceRootState`;
    /// the renderer-supplied expected owner/root on writes are compared
    /// against that derived scope only, never used as identity. Empty by
    /// default so older preferences files load cleanly.
    #[serde(default)]
    pub song_links: HashMap<String, String>,
}

impl Default for Preferences {
    fn default() -> Self {
        Self {
            detail_pane_width: default_detail_pane_width(),
            detail_pane_visible: default_detail_pane_visible(),
            score_links: HashMap::new(),
            song_links: HashMap::new(),
        }
    }
}

/// Layout-only command payload for the renderer's detail-pane preferences.
/// Score and workspace song links stay internal to this store and can only
/// change through their scoped commands.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LayoutPreferences {
    #[serde(default = "default_detail_pane_width")]
    pub detail_pane_width: f64,
    #[serde(default = "default_detail_pane_visible")]
    pub detail_pane_visible: bool,
}

impl From<Preferences> for LayoutPreferences {
    fn from(prefs: Preferences) -> Self {
        Self {
            detail_pane_width: prefs.detail_pane_width,
            detail_pane_visible: prefs.detail_pane_visible,
        }
    }
}

/// Composite key scoping a song link to one owner + one trusted workspace
/// root + one root-relative POSIX song path. The unit-separator delimiter
/// cannot appear in user ids, canonical paths, or POSIX relative paths
/// produced by `relative_posix_path_within_workspace`.
fn song_link_key(user_id: &str, root: &Path, relative_posix: &str) -> String {
    format!(
        "{user_id}\u{1f}{}\u{1f}{relative_posix}",
        root.to_string_lossy()
    )
}

fn clamp_width(width: f64) -> f64 {
    width.clamp(MIN_DETAIL_WIDTH, MAX_DETAIL_WIDTH)
}

/// New platform-appropriate preferences path: `<data_dir>/dtxweb/preferences.json`.
/// `data_dir` is expected to come from `dirs::data_dir()` (or a temp dir in tests).
fn preferences_path(data_dir: &Path) -> PathBuf {
    app_data_file(data_dir, "preferences.json")
}

/// Legacy pre-Tauri path: `~/.dtxweb/preferences.json`. Kept as a read
/// fallback so existing desktop users' preferences survive the path
/// migration. Writes always go to the new path; after a successful write,
/// the legacy file is best-effort removed so the migration is one-way.
fn legacy_preferences_path(home: &Path) -> PathBuf {
    home.join(".dtxweb").join("preferences.json")
}

/// Resolves the read path: tries the new `<data_dir>/dtxweb/...` path first,
/// then falls back to the legacy `~/.dtxweb/...` path. Returns `None` when
/// neither exists (first-run or fresh install). Pure function for testability
/// — the Tauri commands pass `dirs::data_dir()` / `dirs::home_dir()`.
fn resolve_read_path_from(data_dir: Option<&Path>, home: Option<&Path>) -> Option<PathBuf> {
    if let Some(dir) = data_dir {
        let new_path = preferences_path(dir);
        if new_path.exists() {
            return Some(new_path);
        }
    }
    if let Some(home) = home {
        let legacy = legacy_preferences_path(home);
        if legacy.exists() {
            return Some(legacy);
        }
    }
    None
}

/// Fallible counterpart of `resolve_read_path_from` for durable
/// read-modify-write paths. `Path::exists()` collapses EVERY error into
/// "absent", so a present-but-unreachable preferences file (permission
/// denied on a parent, a non-directory path component, …) would look
/// missing: the RMW would then read defaults and persist them over the
/// real file's links. Only a genuine `NotFound` falls through to the
/// next candidate; every other error propagates so the mutation fails
/// instead of silently dropping state. Tolerant read-only callers keep
/// using `resolve_read_path_from`.
fn resolve_read_path_for_write_from(
    data_dir: Option<&Path>,
    home: Option<&Path>,
) -> Result<Option<PathBuf>> {
    for candidate in [
        data_dir.map(preferences_path),
        home.map(legacy_preferences_path),
    ]
    .into_iter()
    .flatten()
    {
        match candidate.try_exists() {
            Ok(true) => return Ok(Some(candidate)),
            // Genuine absence: keep looking (new path → legacy path).
            Ok(false) => {}
            Err(error) => {
                return Err(DesktopError::Message(format!(
                    "Could not inspect preferences file {}: {error}",
                    candidate.display()
                )));
            }
        }
    }
    Ok(None)
}

/// Resolves the write path: `<data_dir>/dtxweb/...` when `data_dir` is
/// available, else falls back to the legacy `~/.dtxweb/...` path so a
/// missing data dir (rare, but possible in headless/sandboxed envs) doesn't
/// prevent writes entirely.
fn resolve_write_path_from(data_dir: Option<&Path>, home: Option<&Path>) -> Result<PathBuf> {
    if let Some(dir) = data_dir {
        return Ok(preferences_path(dir));
    }
    match home {
        Some(home) => Ok(legacy_preferences_path(home)),
        None => Err(DesktopError::Message(
            "Could not resolve data or home directory".to_string(),
        )),
    }
}

/// Best-effort cleanup of the legacy `~/.dtxweb/preferences.json` after a
/// successful write to the new path. Failure is silent — the read path
/// checks the new path first, so a lingering legacy file is harmless (just
/// dead data). Only removes the file, not the `~/.dtxweb/` directory (the
/// user may have other files there from pre-Tauri builds).
fn try_remove_legacy(home: Option<&Path>) {
    if let Some(home) = home {
        let legacy = legacy_preferences_path(home);
        if legacy.exists() {
            let _ = fs::remove_file(&legacy);
        }
    }
}

/// Returns defaults if the file is missing or unparseable; clamps width.
/// A missing file is silent (first-run). A present-but-corrupt file logs a
/// warning to stderr so the user can investigate data loss (all UI prefs +
/// score links reset to defaults) rather than silently swallowing it.
fn read_preferences_from(path: &Path) -> Preferences {
    let mut prefs: Preferences = read_json_or_default(path, "preferences");
    prefs.detail_pane_width = clamp_width(prefs.detail_pane_width);
    prefs
}

/// Counterpart of `read_preferences_from` for durable read-modify-write
/// paths: a missing file still means defaults (first run), a malformed
/// file is quarantined aside as `*.corrupt-<ts>` so mutations continue
/// with defaults, and an unreadable file is an error so the mutation fails
/// instead of persisting defaults over state it could not see. Read-only
/// commands keep the tolerant `read_preferences_from_dirs` behavior.
fn read_preferences_for_write_from(path: &Path) -> Result<Preferences> {
    let mut prefs: Preferences = read_json_or_default_for_write(path, "preferences")?;
    prefs.detail_pane_width = clamp_width(prefs.detail_pane_width);
    Ok(prefs)
}

/// Creates the parent directory if absent, then writes pretty JSON atomically.
///
/// Writes to a sibling temp file and renames it into place, so a crash mid-write
/// cannot leave `preferences.json` truncated/corrupt. (The read path already
/// falls back to defaults on a parse error, but losing the user's prefs on a
/// crash is still worth avoiding.)
fn write_preferences_to(path: &Path, prefs: &Preferences) -> Result<()> {
    // Mirror read_preferences_from and clamp on write so the on-disk invariant
    // (MIN_DETAIL_WIDTH..=MAX_DETAIL_WIDTH) holds regardless of the caller.
    let mut sanitized = prefs.clone();
    sanitized.detail_pane_width = clamp_width(sanitized.detail_pane_width);
    write_json_atomic(path, &sanitized)
}

#[tauri::command]
pub fn read_preferences() -> LayoutPreferences {
    let (data_dir, home) = resolve_dirs();
    read_preferences_from_dirs(data_dir.as_deref(), home.as_deref()).into()
}

#[tauri::command]
pub fn write_preferences(prefs: LayoutPreferences) -> Result<()> {
    let (data_dir, home) = resolve_dirs();
    let path = resolve_write_path_from(data_dir.as_deref(), home.as_deref())?;
    // Hold the write lock across the full read-modify-write so concurrent
    // link writers can't interleave. The layout payload cannot carry link
    // maps; always re-read and preserve the on-disk maps inside this lock.
    // Read through the full resolution path so a legacy file is migrated
    // with its links intact on the first write.
    let _guard = lock_unpoisoned(preferences_write_lock());
    let existing = read_preferences_for_write_from_dirs(data_dir.as_deref(), home.as_deref())?;
    let merged = Preferences {
        detail_pane_width: prefs.detail_pane_width,
        detail_pane_visible: prefs.detail_pane_visible,
        score_links: existing.score_links,
        song_links: existing.song_links,
    };
    write_preferences_to(&path, &merged)?;
    // Migration: if the write went to the new path, best-effort remove the
    // legacy ~/.dtxweb/preferences.json so the next read doesn't see a stale
    // copy. Silent on failure — a lingering legacy file is harmless.
    if data_dir.is_some() {
        try_remove_legacy(home.as_deref());
    }
    Ok(())
}

/// Returns the DTXMania-song → cloud-simfile-id link map from the preferences
/// store (spec §5.3). Empty when preferences are missing or the score_links
/// field is absent (serde default).
#[tauri::command]
pub fn read_score_song_links() -> HashMap<String, String> {
    let (data_dir, home) = resolve_dirs();
    read_preferences_from_dirs(data_dir.as_deref(), home.as_deref()).score_links
}

/// Updates the score_links map in the preferences store. Reads the current
/// preferences, replaces the score_links field, and writes back atomically so
/// UI prefs (detail pane width/visibility) are preserved alongside the links.
///
/// Writes directly via `write_preferences_to` instead of `write_preferences`
/// because the layout writer always preserves the on-disk link maps. This
/// command's contract is to set `score_links` to exactly `links`, including
/// the empty case.
#[tauri::command]
pub fn write_score_song_links(links: HashMap<String, String>) -> Result<()> {
    // Hold the write lock across the full read-modify-write so a concurrent
    // write_preferences call can't interleave and clobber this update (or
    // vice versa). See write_preferences for the race rationale.
    let _guard = lock_unpoisoned(preferences_write_lock());
    let (data_dir, home) = resolve_dirs();
    let path = resolve_write_path_from(data_dir.as_deref(), home.as_deref())?;
    let mut prefs = read_preferences_for_write_from_dirs(data_dir.as_deref(), home.as_deref())?;
    prefs.score_links = links;
    write_preferences_to(&path, &prefs)?;
    // Migration: best-effort remove the legacy file after writing to the new
    // path. See write_preferences for the rationale.
    if data_dir.is_some() {
        try_remove_legacy(home.as_deref());
    }
    Ok(())
}

fn read_preferences_from_dirs(data_dir: Option<&Path>, home: Option<&Path>) -> Preferences {
    match resolve_read_path_from(data_dir, home) {
        Some(path) => read_preferences_from(&path),
        None => Preferences::default(),
    }
}

/// Fallible read for durable read-modify-write paths. Resolves the same
/// new-then-legacy read path as the tolerant variant so a valid legacy
/// file still migrates with its links intact; only a file that exists but
/// cannot be parsed/read turns the mutation into an error. Path
/// resolution itself is fallible too: a present-but-unreachable file is
/// an error, never "absent" (see `resolve_read_path_for_write_from`).
fn read_preferences_for_write_from_dirs(
    data_dir: Option<&Path>,
    home: Option<&Path>,
) -> Result<Preferences> {
    match resolve_read_path_for_write_from(data_dir, home)? {
        Some(path) => read_preferences_for_write_from(&path),
        None => Ok(Preferences::default()),
    }
}

/// Scoped read of manual workspace song links for the given local song
/// paths. Each path is canonicalized inside the trusted root natively and
/// looked up by its (user, root, relative-path) key; paths that fail
/// containment are silently skipped. Returns a map keyed by the exact
/// renderer-supplied path so hydration needs no renderer substring math.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn read_workspace_song_links_impl(
    data_dir: Option<&Path>,
    home: Option<&Path>,
    user_id: &str,
    root: &Path,
    song_paths: &[String],
) -> Result<HashMap<String, String>> {
    // Same write lock as the RMW writers: a concurrent set/remove must not
    // land between the read and the caller's use of the snapshot (the lock
    // is released before the per-path canonicalize awaits below).
    let prefs = {
        let _guard = lock_unpoisoned(preferences_write_lock());
        read_preferences_from_dirs(data_dir, home)
    };
    let mut result = HashMap::new();
    for song_path in song_paths {
        let Ok(relative) = crate::api::relative_posix_path_within_workspace(song_path, root).await
        else {
            continue;
        };
        if let Some(simfile_id) = prefs
            .song_links
            .get(&song_link_key(user_id, root, &relative))
        {
            result.insert(song_path.clone(), simfile_id.clone());
        }
    }
    Ok(result)
}

/// Refuses a song-link write when the natively derived scope no longer
/// matches the scope the renderer captured before its awaited work. The
/// expected values are comparison-only: identity always comes from
/// `AuthState`/`WorkspaceRootState`, so a delayed IPC invocation landing
/// after an account/workspace switch fails instead of writing the entry
/// under the new scope.
fn ensure_expected_song_link_scope(
    derived_user_id: &str,
    derived_root: &Path,
    expected_user_id: &str,
    expected_root: &Path,
) -> Result<()> {
    let mismatch = || {
        DesktopError::Message(
            "Song link was not saved because the account or workspace changed".to_string(),
        )
    };
    if derived_user_id != expected_user_id {
        return Err(mismatch());
    }
    let expected =
        crate::filesystem::canonicalize_path_sync(expected_root).map_err(|_| mismatch())?;
    if expected != derived_root {
        return Err(mismatch());
    }
    Ok(())
}

/// Single-entry read-modify-write under `preferences_write_lock`: sets only
/// this (user, root, relative path) entry, preserving layout, score_links,
/// and every other workspace's song_links. `expected_user_id`/
/// `expected_root` must match the derived scope or the write is refused
/// before anything is persisted.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn set_workspace_song_link_impl(
    data_dir: Option<&Path>,
    home: Option<&Path>,
    user_id: &str,
    root: &Path,
    expected_user_id: &str,
    expected_root: &Path,
    song_path: &str,
    simfile_id: &str,
) -> Result<()> {
    ensure_expected_song_link_scope(user_id, root, expected_user_id, expected_root)?;
    if simfile_id.trim().is_empty() {
        return Err(DesktopError::Message("simfileId is required".to_string()));
    }
    let relative = crate::api::relative_posix_path_within_workspace(song_path, root).await?;
    let key = song_link_key(user_id, root, &relative);
    let _guard = lock_unpoisoned(preferences_write_lock());
    let path = resolve_write_path_from(data_dir, home)?;
    let mut prefs = read_preferences_for_write_from_dirs(data_dir, home)?;
    prefs.song_links.insert(key, simfile_id.to_string());
    write_preferences_to(&path, &prefs)?;
    if data_dir.is_some() {
        try_remove_legacy(home);
    }
    Ok(())
}

/// Outcome of a conditional song-link removal, distinguishing the three
/// cases the renderer must handle differently after a server unlink:
/// `removed` (entry matched and was deleted), `absent` (no device entry —
/// the link was server-restored, so the tree must reconcile to server
/// state), and `changed` (the entry now points at a different simfile —
/// created while the unlink was in flight; it must survive).
pub(crate) const SONG_LINK_REMOVED: &str = "removed";
pub(crate) const SONG_LINK_ABSENT: &str = "absent";
pub(crate) const SONG_LINK_CHANGED: &str = "changed";
/// Conditional-set outcomes (retain path): `set` persisted this association,
/// `changed` left a newer association untouched.
pub(crate) const SONG_LINK_SET: &str = "set";
pub(crate) const SONG_LINK_SET_CHANGED: &str = "changed";

/// Strict lexical relative-path derivation for song-link removal when the
/// folder itself no longer resolves (deleted, moved, or inaccessible).
/// Only a path strictly inside `root` with clean segments qualifies; the
/// caller has already verified the expected owner/root scope natively, and
/// the derived key is used solely to locate that scope's own entry.
fn lexical_relative_posix_path(song_path: &str, root: &Path) -> Option<String> {
    let root_str = root.to_string_lossy().replace('\\', "/");
    let root_str = root_str.trim_end_matches('/');
    let path_str = song_path.replace('\\', "/");
    let path_str = path_str.trim_end_matches('/');
    let rest = path_str.strip_prefix(root_str)?.strip_prefix('/')?;
    if rest.is_empty() {
        return None;
    }
    let segments: Vec<&str> = rest.split('/').collect();
    if segments
        .iter()
        .any(|segment| segment.is_empty() || *segment == "." || *segment == "..")
    {
        return None;
    }
    Some(segments.join("/"))
}

/// Whether `song_path` sits lexically inside `root` (separator-normalized
/// prefix check), used to distinguish a genuinely outside-root path — for
/// which no song-link entry can exist — from an inside-root path that
/// merely failed to resolve.
fn lexically_within_root(song_path: &str, root: &Path) -> bool {
    let root_str = root.to_string_lossy().replace('\\', "/");
    let root_str = root_str.trim_end_matches('/');
    let path_str = song_path.replace('\\', "/");
    match path_str.strip_prefix(root_str) {
        Some(rest) => rest.starts_with('/'),
        None => false,
    }
}

/// Single-entry conditional removal under `preferences_write_lock`. When
/// `expected_simfile_id` is given, the entry is removed only if it still
/// points at that id. Idempotent: an absent entry reports `absent` without
/// writing. The initiating expected owner/root are verified against the
/// natively derived scope BEFORE anything is read or removed: a delayed
/// remove landing after an account/workspace switch must never delete the
/// new scope's entry (overlapping roots share relative path shapes).
/// When the folder was deleted, moved, or became inaccessible, the
/// canonical path cannot be resolved: the scoped entry is then located by
/// strict lexical relative-path derivation, and an inside-root path that
/// still cannot be resolved propagates an error instead of falsely
/// reporting the entry absent (which would resurrect on refresh). A path
/// lexically outside the root reports `absent`: no entry can exist for it.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn remove_workspace_song_link_impl(
    data_dir: Option<&Path>,
    home: Option<&Path>,
    user_id: &str,
    root: &Path,
    expected_user_id: &str,
    expected_root: &Path,
    song_path: &str,
    expected_simfile_id: Option<&str>,
) -> Result<String> {
    ensure_expected_song_link_scope(user_id, root, expected_user_id, expected_root)?;
    let relative = match crate::api::relative_posix_path_within_workspace(song_path, root).await {
        Ok(relative) => relative,
        Err(_) => match lexical_relative_posix_path(song_path, root) {
            Some(relative) => relative,
            // No entry can exist for a path outside this root (sets
            // reject them): absence is truthful, not a guess.
            None if !lexically_within_root(song_path, root) => {
                return Ok(SONG_LINK_ABSENT.to_string());
            }
            // Inside the root lexically but unresolvable: never claim
            // absence for an entry we could not look up.
            None => {
                return Err(DesktopError::Message(
                    "Song path could not be resolved inside the workspace; link was not removed"
                        .to_string(),
                ));
            }
        },
    };
    let key = song_link_key(user_id, root, &relative);
    let _guard = lock_unpoisoned(preferences_write_lock());
    let path = resolve_write_path_from(data_dir, home)?;
    let mut prefs = read_preferences_for_write_from_dirs(data_dir, home)?;
    match prefs.song_links.get(&key) {
        None => return Ok(SONG_LINK_ABSENT.to_string()),
        Some(current) => {
            if let Some(expected) = expected_simfile_id {
                if current != expected {
                    return Ok(SONG_LINK_CHANGED.to_string());
                }
            }
        }
    }
    prefs.song_links.remove(&key);
    write_preferences_to(&path, &prefs)?;
    if data_dir.is_some() {
        try_remove_legacy(home);
    }
    Ok(SONG_LINK_REMOVED.to_string())
}

/// Conditional single-entry set for the R2-retain path: writes `simfile_id`
/// only when this key is absent or already points at that id. A newer
/// association created while the unlink was in flight (different id) is
/// preserved and reported `changed` instead of being overwritten.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn set_workspace_song_link_if_current_impl(
    data_dir: Option<&Path>,
    home: Option<&Path>,
    user_id: &str,
    root: &Path,
    expected_user_id: &str,
    expected_root: &Path,
    song_path: &str,
    simfile_id: &str,
) -> Result<String> {
    ensure_expected_song_link_scope(user_id, root, expected_user_id, expected_root)?;
    if simfile_id.trim().is_empty() {
        return Err(DesktopError::Message("simfileId is required".to_string()));
    }
    let relative = crate::api::relative_posix_path_within_workspace(song_path, root).await?;
    let key = song_link_key(user_id, root, &relative);
    let _guard = lock_unpoisoned(preferences_write_lock());
    let path = resolve_write_path_from(data_dir, home)?;
    let mut prefs = read_preferences_for_write_from_dirs(data_dir, home)?;
    if prefs
        .song_links
        .get(&key)
        .is_some_and(|current| current != simfile_id)
    {
        return Ok(SONG_LINK_SET_CHANGED.to_string());
    }
    prefs.song_links.insert(key, simfile_id.to_string());
    write_preferences_to(&path, &prefs)?;
    if data_dir.is_some() {
        try_remove_legacy(home);
    }
    Ok(SONG_LINK_SET.to_string())
}

/// Conditional single-entry set keyed on the association captured before
/// the server write: writes `simfile_id` only when the current entry still
/// equals that captured prior (absent when the prior is `None`). A newer
/// association — or an explicit unlink that removed the captured entry
/// while the confirmation was in flight — is preserved and reported
/// `changed` instead of being silently overwritten or recreated.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn set_workspace_song_link_if_value_impl(
    data_dir: Option<&Path>,
    home: Option<&Path>,
    user_id: &str,
    root: &Path,
    expected_user_id: &str,
    expected_root: &Path,
    song_path: &str,
    simfile_id: &str,
    expected_current_simfile_id: Option<&str>,
) -> Result<String> {
    ensure_expected_song_link_scope(user_id, root, expected_user_id, expected_root)?;
    if simfile_id.trim().is_empty() {
        return Err(DesktopError::Message("simfileId is required".to_string()));
    }
    let relative = crate::api::relative_posix_path_within_workspace(song_path, root).await?;
    let key = song_link_key(user_id, root, &relative);
    let _guard = lock_unpoisoned(preferences_write_lock());
    let path = resolve_write_path_from(data_dir, home)?;
    let mut prefs = read_preferences_for_write_from_dirs(data_dir, home)?;
    let still_current = match (expected_current_simfile_id, prefs.song_links.get(&key)) {
        (None, None) => true,
        (Some(expected), Some(current)) => expected == current,
        _ => false,
    };
    if !still_current {
        return Ok(SONG_LINK_SET_CHANGED.to_string());
    }
    prefs.song_links.insert(key, simfile_id.to_string());
    write_preferences_to(&path, &prefs)?;
    if data_dir.is_some() {
        try_remove_legacy(home);
    }
    Ok(SONG_LINK_SET.to_string())
}

#[tauri::command]
pub async fn read_workspace_song_links(
    song_paths: Vec<String>,
    auth: tauri::State<'_, crate::auth::AuthState>,
    workspace: tauri::State<'_, crate::workspace::WorkspaceRootState>,
) -> Result<HashMap<String, String>> {
    // Opportunistic hydration while signed out (or without a root) yields an
    // empty map rather than an error: the renderer calls this on every tree
    // load, including before session restore settles.
    let (Some(user_id), Some(root)) = (auth.current_user_id().await, workspace.current_optional())
    else {
        return Ok(HashMap::new());
    };
    let (data_dir, home) = resolve_dirs();
    read_workspace_song_links_impl(
        data_dir.as_deref(),
        home.as_deref(),
        &user_id,
        &root,
        &song_paths,
    )
    .await
}

#[tauri::command]
pub async fn set_workspace_song_link(
    song_path: String,
    simfile_id: String,
    expected_owner_id: String,
    expected_workspace_root: String,
    auth: tauri::State<'_, crate::auth::AuthState>,
    workspace: tauri::State<'_, crate::workspace::WorkspaceRootState>,
) -> Result<()> {
    let user_id = auth
        .current_user_id()
        .await
        .filter(|user_id| !user_id.is_empty())
        .ok_or_else(|| DesktopError::Message("No authenticated session".to_string()))?;
    let root = workspace.current()?;
    let (data_dir, home) = resolve_dirs();
    set_workspace_song_link_impl(
        data_dir.as_deref(),
        home.as_deref(),
        &user_id,
        &root,
        &expected_owner_id,
        Path::new(&expected_workspace_root),
        &song_path,
        &simfile_id,
    )
    .await
}

#[tauri::command]
pub async fn remove_workspace_song_link(
    song_path: String,
    expected_simfile_id: Option<String>,
    expected_owner_id: String,
    expected_workspace_root: String,
    auth: tauri::State<'_, crate::auth::AuthState>,
    workspace: tauri::State<'_, crate::workspace::WorkspaceRootState>,
) -> Result<String> {
    let user_id = auth
        .current_user_id()
        .await
        .filter(|user_id| !user_id.is_empty())
        .ok_or_else(|| DesktopError::Message("No authenticated session".to_string()))?;
    let root = workspace.current()?;
    let (data_dir, home) = resolve_dirs();
    remove_workspace_song_link_impl(
        data_dir.as_deref(),
        home.as_deref(),
        &user_id,
        &root,
        &expected_owner_id,
        Path::new(&expected_workspace_root),
        &song_path,
        expected_simfile_id.as_deref(),
    )
    .await
}

/// Conditional scoped set used by the unlink-with-retain flow: never
/// overwrites a different (newer) association; see
/// `set_workspace_song_link_if_current_impl`.
#[tauri::command]
pub async fn set_workspace_song_link_if_current(
    song_path: String,
    simfile_id: String,
    expected_owner_id: String,
    expected_workspace_root: String,
    auth: tauri::State<'_, crate::auth::AuthState>,
    workspace: tauri::State<'_, crate::workspace::WorkspaceRootState>,
) -> Result<String> {
    let user_id = auth
        .current_user_id()
        .await
        .filter(|user_id| !user_id.is_empty())
        .ok_or_else(|| DesktopError::Message("No authenticated session".to_string()))?;
    let root = workspace.current()?;
    let (data_dir, home) = resolve_dirs();
    set_workspace_song_link_if_current_impl(
        data_dir.as_deref(),
        home.as_deref(),
        &user_id,
        &root,
        &expected_owner_id,
        Path::new(&expected_workspace_root),
        &song_path,
        &simfile_id,
    )
    .await
}

/// Conditional scoped set used by backup-link confirmation: writes only
/// when the device association still equals the one captured before the
/// server write; see `set_workspace_song_link_if_value_impl`.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn set_workspace_song_link_if_value(
    song_path: String,
    simfile_id: String,
    expected_current_simfile_id: Option<String>,
    expected_owner_id: String,
    expected_workspace_root: String,
    auth: tauri::State<'_, crate::auth::AuthState>,
    workspace: tauri::State<'_, crate::workspace::WorkspaceRootState>,
) -> Result<String> {
    let user_id = auth
        .current_user_id()
        .await
        .filter(|user_id| !user_id.is_empty())
        .ok_or_else(|| DesktopError::Message("No authenticated session".to_string()))?;
    let root = workspace.current()?;
    let (data_dir, home) = resolve_dirs();
    set_workspace_song_link_if_value_impl(
        data_dir.as_deref(),
        home.as_deref(),
        &user_id,
        &root,
        &expected_owner_id,
        Path::new(&expected_workspace_root),
        &song_path,
        &simfile_id,
        expected_current_simfile_id.as_deref(),
    )
    .await
}

#[cfg(test)]
#[path = "tests/preferences_tests.rs"]
mod tests;
