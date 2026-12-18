use super::*;
use std::collections::HashMap;
use std::fs;
use std::sync::Arc;
use std::sync::Barrier;
use std::sync::Mutex;
use tempfile::TempDir;

/// Singleton mutex serializing tests that mutate the process-global `HOME`
/// env var. Without this, parallel test runs race: one test's `set_var` is
/// visible to another test's `dirs::home_dir()` call, producing flaky failures.
fn home_env_lock() -> &'static Mutex<()> {
    crate::home_env_lock()
}

/// RAII guard that restores the `HOME` environment variable on drop,
/// including when an assertion between construction and the end of scope
/// panics. Without this, a failing assertion leaks the temporary `HOME`
/// into subsequent tests running in the same process.
struct HomeEnvGuard {
    saved: Option<std::ffi::OsString>,
}

impl HomeEnvGuard {
    fn replace(temp_path: &std::path::Path) -> Self {
        let saved = std::env::var_os("HOME");
        std::env::set_var("HOME", temp_path);
        Self { saved }
    }
}

impl Drop for HomeEnvGuard {
    fn drop(&mut self) {
        match self.saved.take() {
            Some(value) => std::env::set_var("HOME", value),
            None => std::env::remove_var("HOME"),
        }
    }
}

/// Full internal snapshot for persistence-invariant assertions. The
/// `read_preferences` command is deliberately layout-only; scoped link maps
/// remain internal and are inspected through the storage helpers here.
fn read_full_preferences() -> Preferences {
    let (data_dir, home) = resolve_dirs();
    read_preferences_from_dirs(data_dir.as_deref(), home.as_deref())
}

#[test]
fn read_missing_file_returns_defaults() {
    let dir = TempDir::new().unwrap();
    let prefs = read_preferences_from(&preferences_path(dir.path()));
    assert_eq!(prefs.detail_pane_width, 420.0);
    assert!(prefs.detail_pane_visible);
}

#[test]
fn write_then_read_round_trips() {
    let dir = TempDir::new().unwrap();
    let path = preferences_path(dir.path());
    write_preferences_to(
        &path,
        &Preferences {
            detail_pane_width: 500.0,
            detail_pane_visible: false,
            score_links: HashMap::new(),
            song_links: HashMap::new(),
        },
    )
    .unwrap();
    let read = read_preferences_from(&path);
    assert_eq!(read.detail_pane_width, 500.0);
    assert!(!read.detail_pane_visible);
}

#[test]
fn write_creates_dtxweb_directory_and_file() {
    let dir = TempDir::new().unwrap();
    let path = preferences_path(dir.path());
    assert!(!path.exists());
    write_preferences_to(&path, &Preferences::default()).unwrap();
    assert!(path.exists());
    assert_eq!(dir.path().join("dtxweb").join("preferences.json"), path);
}

#[test]
fn write_is_atomic_no_temp_file_left_behind() {
    let dir = TempDir::new().unwrap();
    let path = preferences_path(dir.path());
    write_preferences_to(&path, &Preferences::default()).unwrap();
    // A successful write must rename its uniquely named sibling temp file into
    // place, leaving no temporary file with the persistence-layer prefix.
    let has_temp = fs::read_dir(path.parent().unwrap())
        .unwrap()
        .filter_map(|entry| entry.ok())
        .any(|entry| {
            entry
                .file_name()
                .to_string_lossy()
                .starts_with(".preferences.json.tmp-")
        });
    assert!(!has_temp, "temp file should not linger after a clean write");
    assert!(path.exists());
    // And the resulting file must be valid JSON (round-trips).
    let read = read_preferences_from(&path);
    assert_eq!(read.detail_pane_width, 420.0);
}

#[test]
fn corrupt_json_returns_defaults() {
    let dir = TempDir::new().unwrap();
    let path = preferences_path(dir.path());
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(&path, "{ not valid json ").unwrap();
    let prefs = read_preferences_from(&path);
    assert_eq!(prefs.detail_pane_width, 420.0);
    assert!(prefs.detail_pane_visible);
}

#[test]
fn partial_json_fills_missing_field_defaults() {
    let dir = TempDir::new().unwrap();
    let path = preferences_path(dir.path());
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(&path, r#"{"detailPaneVisible": false}"#).unwrap();
    let prefs = read_preferences_from(&path);
    assert_eq!(prefs.detail_pane_width, 420.0);
    assert!(!prefs.detail_pane_visible);
}

#[test]
fn read_clamps_out_of_range_width() {
    let dir = TempDir::new().unwrap();
    let path = preferences_path(dir.path());
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(
        &path,
        r#"{"detailPaneWidth": 5000, "detailPaneVisible": true}"#,
    )
    .unwrap();
    assert_eq!(read_preferences_from(&path).detail_pane_width, 640.0);

    fs::write(
        &path,
        r#"{"detailPaneWidth": 10, "detailPaneVisible": true}"#,
    )
    .unwrap();
    assert_eq!(read_preferences_from(&path).detail_pane_width, 320.0);
}

#[test]
fn write_clamps_out_of_range_width() {
    let dir = TempDir::new().unwrap();
    let path = preferences_path(dir.path());
    // Writing a too-large value must persist the clamped max, not the raw input.
    write_preferences_to(
        &path,
        &Preferences {
            detail_pane_width: 5000.0,
            detail_pane_visible: true,
            score_links: HashMap::new(),
            song_links: HashMap::new(),
        },
    )
    .unwrap();
    assert_eq!(read_preferences_from(&path).detail_pane_width, 640.0);

    // Writing a too-small value must persist the clamped min.
    write_preferences_to(
        &path,
        &Preferences {
            detail_pane_width: 10.0,
            detail_pane_visible: true,
            score_links: HashMap::new(),
            song_links: HashMap::new(),
        },
    )
    .unwrap();
    assert_eq!(read_preferences_from(&path).detail_pane_width, 320.0);
}

// ---------------------------------------------------------------------------
// score_links (persisted via the preferences store per spec §5.3)
// ---------------------------------------------------------------------------

#[test]
fn read_missing_file_returns_empty_score_links() {
    let dir = TempDir::new().unwrap();
    let prefs = read_preferences_from(&preferences_path(dir.path()));
    assert!(prefs.score_links.is_empty());
}

#[test]
fn write_then_read_score_links_round_trips() {
    let dir = TempDir::new().unwrap();
    let path = preferences_path(dir.path());
    let mut links = HashMap::new();
    links.insert("Played Song\u{1f}Artist A".to_string(), "42".to_string());
    write_preferences_to(
        &path,
        &Preferences {
            detail_pane_width: 420.0,
            detail_pane_visible: true,
            score_links: links,
            song_links: HashMap::new(),
        },
    )
    .unwrap();
    let read = read_preferences_from(&path);
    assert_eq!(
        read.score_links
            .get("Played Song\u{1f}Artist A")
            .map(String::as_str),
        Some("42")
    );
}

#[test]
fn read_score_links_tolerates_corrupt_file() {
    let dir = TempDir::new().unwrap();
    let path = preferences_path(dir.path());
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(&path, b"{ not json").unwrap();
    let prefs = read_preferences_from(&path);
    assert!(prefs.score_links.is_empty());
}

#[test]
fn partial_json_without_score_links_field_defaults_to_empty() {
    let dir = TempDir::new().unwrap();
    let path = preferences_path(dir.path());
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    // An older preferences file without the scoreLinks field must still load.
    fs::write(
        &path,
        r#"{"detailPaneWidth": 400, "detailPaneVisible": true}"#,
    )
    .unwrap();
    let prefs = read_preferences_from(&path);
    assert!(prefs.score_links.is_empty());
    assert_eq!(prefs.detail_pane_width, 400.0);
}

#[test]
fn read_score_song_links_command_returns_empty_when_no_file() {
    let _guard = home_env_lock().lock().unwrap_or_else(|e| e.into_inner());
    let dir = TempDir::new().unwrap();
    let _home = HomeEnvGuard::replace(dir.path());
    let links = read_score_song_links();
    assert!(links.is_empty());
}

#[test]
fn write_then_read_score_song_links_command_round_trips() {
    let _guard = home_env_lock().lock().unwrap_or_else(|e| e.into_inner());
    let dir = TempDir::new().unwrap();
    let _home = HomeEnvGuard::replace(dir.path());

    let mut links = HashMap::new();
    links.insert("Song A\u{1f}Artist X".to_string(), "7".to_string());
    write_score_song_links(links).expect("write command");

    let read = read_score_song_links();
    assert_eq!(
        read.get("Song A\u{1f}Artist X").map(String::as_str),
        Some("7")
    );
}

#[test]
fn write_score_song_links_command_creates_dtxweb_dir() {
    let _guard = home_env_lock().lock().unwrap_or_else(|e| e.into_inner());
    let dir = TempDir::new().unwrap();
    let _home = HomeEnvGuard::replace(dir.path());

    // Under the temp HOME, dirs::data_dir() resolves to
    // $HOME/Library/Application Support (macOS) / $HOME/.local/share (Linux).
    // The command writes to <data_dir>/dtxweb/preferences.json.
    let data_dir = dirs::data_dir().expect("dirs::data_dir under temp HOME");
    let prefs_path = data_dir.join("dtxweb").join("preferences.json");
    assert!(!prefs_path.exists());

    let links = HashMap::from([("k".to_string(), "v".to_string())]);
    write_score_song_links(links).expect("write command");

    assert!(prefs_path.exists());
}

#[test]
fn write_score_song_links_preserves_existing_ui_prefs() {
    let _guard = home_env_lock().lock().unwrap_or_else(|e| e.into_inner());
    let dir = TempDir::new().unwrap();
    let _home = HomeEnvGuard::replace(dir.path());

    // First, write UI prefs via write_preferences.
    write_preferences(LayoutPreferences {
        detail_pane_width: 500.0,
        detail_pane_visible: false,
    })
    .expect("write prefs");

    // Then, write score links via write_score_song_links — must not clobber
    // the detail pane width/visibility.
    let links = HashMap::from([("k".to_string(), "v".to_string())]);
    write_score_song_links(links).expect("write links");

    let prefs = read_full_preferences();
    assert_eq!(prefs.detail_pane_width, 500.0);
    assert!(!prefs.detail_pane_visible);
    assert_eq!(prefs.score_links.get("k").map(String::as_str), Some("v"));
}

#[test]
fn layout_preferences_commands_hide_and_preserve_link_maps() {
    let _guard = home_env_lock().lock().unwrap_or_else(|e| e.into_inner());
    let dir = TempDir::new().unwrap();
    let _home = HomeEnvGuard::replace(dir.path());
    let data_dir = dirs::data_dir().expect("data_dir under temp HOME");
    let path = preferences_path(&data_dir);
    write_preferences_to(
        &path,
        &Preferences {
            detail_pane_width: 500.0,
            detail_pane_visible: false,
            score_links: HashMap::from([("score-key".to_string(), "7".to_string())]),
            song_links: HashMap::from([("song-key".to_string(), "sim-1".to_string())]),
        },
    )
    .unwrap();

    let layout = read_preferences();
    let serialized = serde_json::to_value(&layout).unwrap();
    assert_eq!(serialized["detailPaneWidth"], 500.0);
    assert_eq!(serialized["detailPaneVisible"], false);
    assert!(serialized.get("scoreLinks").is_none());
    assert!(serialized.get("songLinks").is_none());

    write_preferences(LayoutPreferences {
        detail_pane_width: 550.0,
        detail_pane_visible: true,
    })
    .expect("write layout preferences");

    let stored = read_preferences_from(&path);
    assert_eq!(stored.detail_pane_width, 550.0);
    assert!(stored.detail_pane_visible);
    assert_eq!(
        stored.score_links.get("score-key").map(String::as_str),
        Some("7")
    );
    assert_eq!(
        stored.song_links.get("song-key").map(String::as_str),
        Some("sim-1")
    );
}

#[test]
fn write_score_song_links_clear_all_with_empty_map() {
    let _guard = home_env_lock().lock().unwrap_or_else(|e| e.into_inner());
    let dir = TempDir::new().unwrap();
    let _home = HomeEnvGuard::replace(dir.path());

    // Seed with non-empty links.
    let links = HashMap::from([("k1".to_string(), "v1".to_string())]);
    write_score_song_links(links).expect("seed links");
    assert_eq!(
        read_score_song_links().get("k1").map(String::as_str),
        Some("v1")
    );

    // Clear-all: write an empty map. This must actually clear, not silently
    // restore the old links.
    write_score_song_links(HashMap::new()).expect("clear links");
    assert!(
        read_score_song_links().is_empty(),
        "empty write must clear score_links, not restore them"
    );
}

/// Stress test for the `preferences_write_lock` invariant: concurrent
/// `write_preferences` (UI layout saves) and `write_score_song_links`
/// (score-link replaces) must not lose updates.
///
/// Without the write lock, the classic lost-update race is:
///   1. write_preferences reads on-disk prefs (score_links = old)
///   2. write_score_song_links reads old prefs, sets new links, writes
///   3. write_preferences writes back the stale score_links snapshot from
///      step 1 → clobbers step 2's new links
///
/// With the lock, each RMW is a critical section so both the UI prefs and the
/// score links from the respective last writes always survive. A barrier
/// synchronizes the two threads to start simultaneously, maximizing contention
/// so a missing lock would manifest as a stale clobber within the iteration
/// count. The assertion checks the end state: the last write_score_song_links
/// links must be present (not clobbered by a stale write_preferences), and the
/// last write_preferences width must be present (not clobbered by a stale
/// write_score_song_links that read old UI prefs).
#[test]
fn concurrent_write_preferences_and_score_links_no_lost_updates() {
    let _guard = home_env_lock().lock().unwrap_or_else(|e| e.into_inner());
    let dir = TempDir::new().unwrap();
    let _home = HomeEnvGuard::replace(dir.path());

    // Seed: UI prefs + one score link.
    write_preferences(LayoutPreferences {
        detail_pane_width: 400.0,
        detail_pane_visible: true,
    })
    .expect("seed prefs");
    write_score_song_links(HashMap::from([("seed".to_string(), "1".to_string())]))
        .expect("seed links");

    const ITERATIONS: usize = 200;
    let barrier = Arc::new(Barrier::new(2));

    let barrier_a = barrier.clone();
    let handle_a = std::thread::spawn(move || {
        barrier_a.wait();
        for i in 0..ITERATIONS {
            write_preferences(LayoutPreferences {
                // Vary width so each write is distinguishable; the last writer's
                // width is what we assert below. Every layout write re-reads and
                // preserves the on-disk links inside the lock.
                detail_pane_width: 400.0 + (i as f64),
                detail_pane_visible: true,
            })
            .expect("write_preferences in thread A");
        }
    });

    let barrier_b = barrier.clone();
    let handle_b = std::thread::spawn(move || {
        barrier_b.wait();
        for i in 0..ITERATIONS {
            // Each call replaces the entire score_links map. The last call's
            // single key is what should survive — a stale write_preferences
            // would restore an earlier key (or "seed") instead.
            let key = format!("link_{i}");
            write_score_song_links(HashMap::from([(key, i.to_string())]))
                .expect("write_score_song_links in thread B");
        }
    });

    handle_a.join().expect("thread A panicked");
    handle_b.join().expect("thread B panicked");

    // Both writers preserve the other's field:
    //   write_preferences preserves score_links
    //   write_score_song_links reads current prefs (preserves UI prefs)
    // So the final state must carry BOTH the last width AND the last links.
    // Without the lock, a stale write_preferences could clobber the latest
    // score_links with an earlier read's snapshot.
    let prefs = read_full_preferences();
    // Width must be > the seed 400.0 — i.e., at least one write_preferences
    // landed after the seed and was not clobbered by a stale
    // write_score_song_links that read the seed width. (write_score_song_links
    // preserves UI prefs, so this holds regardless of which thread wrote last.)
    assert!(
        prefs.detail_pane_width > 400.0,
        "write_preferences width updates were lost (width = {}, expected > 400.0)",
        prefs.detail_pane_width
    );
    // Score links must be a "link_N" key from thread B, not the stale "seed".
    // Without the lock, a stale write_preferences RMW could restore "seed".
    let links = &prefs.score_links;
    assert!(
        links.keys().any(|k| k.starts_with("link_")),
        "score links were clobbered by a stale write_preferences RMW: {:?}",
        links
    );
    assert!(
        !links.contains_key("seed"),
        "stale seed link survived — a write_preferences RMW read before the first write_score_song_links and wrote back the stale snapshot: {:?}",
        links
    );
}

// ---------------------------------------------------------------------------
// Path migration: ~/.dtxweb/ (pre-Tauri) → <data_dir>/dtxweb/ (Tauri)
// ---------------------------------------------------------------------------

#[test]
fn resolve_read_path_prefers_new_path_over_legacy() {
    let new_dir = TempDir::new().unwrap();
    let legacy_dir = TempDir::new().unwrap();
    let new_path = preferences_path(new_dir.path());
    let legacy_path = legacy_preferences_path(legacy_dir.path());

    // Seed both paths with distinguishable widths.
    fs::create_dir_all(new_path.parent().unwrap()).unwrap();
    fs::write(
        &new_path,
        r#"{"detailPaneWidth": 500, "detailPaneVisible": true}"#,
    )
    .unwrap();
    fs::create_dir_all(legacy_path.parent().unwrap()).unwrap();
    fs::write(
        &legacy_path,
        r#"{"detailPaneWidth": 300, "detailPaneVisible": true}"#,
    )
    .unwrap();

    // When both exist, the new path wins.
    let resolved = resolve_read_path_from(Some(new_dir.path()), Some(legacy_dir.path()));
    assert_eq!(resolved, Some(new_path));
    let prefs = read_preferences_from(&resolved.unwrap());
    assert_eq!(prefs.detail_pane_width, 500.0);
}

#[test]
fn resolve_read_path_falls_back_to_legacy_when_new_missing() {
    let new_dir = TempDir::new().unwrap();
    let legacy_dir = TempDir::new().unwrap();
    let legacy_path = legacy_preferences_path(legacy_dir.path());

    // Only the legacy path exists.
    fs::create_dir_all(legacy_path.parent().unwrap()).unwrap();
    fs::write(
        &legacy_path,
        r#"{"detailPaneWidth": 350, "detailPaneVisible": false}"#,
    )
    .unwrap();

    let resolved = resolve_read_path_from(Some(new_dir.path()), Some(legacy_dir.path()));
    assert_eq!(resolved, Some(legacy_path));
    let prefs = read_preferences_from(&resolved.unwrap());
    assert_eq!(prefs.detail_pane_width, 350.0);
    assert!(!prefs.detail_pane_visible);
}

#[test]
fn resolve_read_path_returns_none_when_neither_exists() {
    let new_dir = TempDir::new().unwrap();
    let legacy_dir = TempDir::new().unwrap();
    assert_eq!(
        resolve_read_path_from(Some(new_dir.path()), Some(legacy_dir.path())),
        None
    );
}

#[test]
fn write_side_read_path_resolution_propagates_non_not_found_errors() {
    let data_dir = TempDir::new().unwrap();
    // `<data_dir>/dtxweb` is a regular FILE, not a directory: the
    // preferences path then has a non-directory component and metadata
    // fails with a deterministic non-NotFound error (ENOTDIR).
    fs::write(data_dir.path().join("dtxweb"), "not a directory").unwrap();

    // Tolerant read-only resolution is unchanged: the unreachable file
    // still looks absent and yields defaults.
    assert_eq!(resolve_read_path_from(Some(data_dir.path()), None), None);
    assert!(read_preferences_from_dirs(Some(data_dir.path()), None)
        .score_links
        .is_empty());

    // The write-side resolution must NOT treat the file as absent:
    // falling through would let a read-modify-write persist defaults
    // over state it could not see. The error propagates instead.
    assert!(resolve_read_path_for_write_from(Some(data_dir.path()), None).is_err());
    assert!(read_preferences_for_write_from_dirs(Some(data_dir.path()), None).is_err());
}

#[test]
fn write_side_read_path_resolution_still_falls_back_on_genuine_absence() {
    let new_dir = TempDir::new().unwrap();
    let legacy_dir = TempDir::new().unwrap();
    let legacy_path = legacy_preferences_path(legacy_dir.path());
    fs::create_dir_all(legacy_path.parent().unwrap()).unwrap();
    fs::write(
        &legacy_path,
        r#"{"detailPaneWidth": 350, "detailPaneVisible": false}"#,
    )
    .unwrap();

    // New path genuinely absent (NotFound) → legacy fallback preserved.
    let resolved = resolve_read_path_for_write_from(Some(new_dir.path()), Some(legacy_dir.path()))
        .expect("resolution succeeds");
    assert_eq!(resolved, Some(legacy_path));
    // Both absent → Ok(None), same as the tolerant variant.
    let empty_new = TempDir::new().unwrap();
    let empty_legacy = TempDir::new().unwrap();
    assert_eq!(
        resolve_read_path_for_write_from(Some(empty_new.path()), Some(empty_legacy.path()))
            .expect("resolution succeeds"),
        None
    );
}

#[test]
fn resolve_write_path_uses_data_dir_when_available() {
    let data_dir = TempDir::new().unwrap();
    let home = TempDir::new().unwrap();
    let path = resolve_write_path_from(Some(data_dir.path()), Some(home.path())).unwrap();
    assert_eq!(path, preferences_path(data_dir.path()));
    // Legacy path is NOT used when data_dir is available.
    assert_ne!(path, legacy_preferences_path(home.path()));
}

#[test]
fn resolve_write_path_falls_back_to_legacy_when_data_dir_missing() {
    let home = TempDir::new().unwrap();
    let path = resolve_write_path_from(None, Some(home.path())).unwrap();
    assert_eq!(path, legacy_preferences_path(home.path()));
}

#[test]
fn resolve_write_path_errors_when_both_missing() {
    let result = resolve_write_path_from(None, None);
    assert!(result.is_err());
}

#[test]
fn try_remove_legacy_silently_skips_when_no_legacy_file() {
    let home = TempDir::new().unwrap();
    // No legacy file exists — should be a no-op, not an error.
    try_remove_legacy(Some(home.path()));
    assert!(!legacy_preferences_path(home.path()).exists());
}

#[test]
fn try_remove_legacy_removes_existing_legacy_file() {
    let home = TempDir::new().unwrap();
    let legacy = legacy_preferences_path(home.path());
    fs::create_dir_all(legacy.parent().unwrap()).unwrap();
    fs::write(&legacy, r#"{"detailPaneWidth": 400}"#).unwrap();
    assert!(legacy.exists());

    try_remove_legacy(Some(home.path()));

    assert!(!legacy.exists(), "legacy file should be removed");
    // The ~/.dtxweb/ directory itself is NOT removed (user may have other files).
    assert!(home.path().join(".dtxweb").exists());
}

/// End-to-end migration: a legacy ~/.dtxweb/preferences.json exists, the new
/// path doesn't. `read_preferences` returns the legacy data. After
/// `write_preferences`, the new path exists, the legacy file is removed, and
/// the data is preserved.
#[test]
fn write_migrates_legacy_to_new_path_and_removes_legacy() {
    let _guard = home_env_lock().lock().unwrap_or_else(|e| e.into_inner());
    let dir = TempDir::new().unwrap();
    let _home = HomeEnvGuard::replace(dir.path());

    // Seed the legacy path with preferences.
    let home = dirs::home_dir().expect("home_dir under temp HOME");
    let legacy = legacy_preferences_path(&home);
    fs::create_dir_all(legacy.parent().unwrap()).unwrap();
    fs::write(
        &legacy,
        r#"{"detailPaneWidth": 480, "detailPaneVisible": true, "scoreLinks": {"old": "1"}}"#,
    )
    .unwrap();

    // Read should fall back to the legacy path.
    let prefs = read_full_preferences();
    assert_eq!(prefs.detail_pane_width, 480.0);
    assert_eq!(prefs.score_links.get("old").map(String::as_str), Some("1"));

    // Write should go to the new path and remove the legacy file.
    write_preferences(LayoutPreferences {
        detail_pane_width: 500.0,
        detail_pane_visible: true,
    })
    .expect("write preferences");

    let data_dir = dirs::data_dir().expect("data_dir under temp HOME");
    let new_path = preferences_path(&data_dir);
    assert!(new_path.exists(), "new path should exist after write");
    assert!(
        !legacy.exists(),
        "legacy file should be removed after write"
    );

    // Data preserved: the merged score_links from the legacy file survive.
    let migrated = read_full_preferences();
    assert_eq!(migrated.detail_pane_width, 500.0);
    assert_eq!(
        migrated.score_links.get("old").map(String::as_str),
        Some("1"),
        "score_links should migrate from legacy to new path"
    );
}

// ---------------------------------------------------------------------------
// song_links: scoped manual workspace links (HPA-1191 Task 3)
// ---------------------------------------------------------------------------

fn canonical_dir(path: &std::path::Path) -> std::path::PathBuf {
    crate::filesystem::canonicalize_path_sync(path).expect("canonical test dir")
}

#[tokio::test]
async fn song_link_round_trips_and_is_scoped_to_owner_and_root() {
    let data = TempDir::new().unwrap();
    let root_one = TempDir::new().unwrap();
    let root_two = TempDir::new().unwrap();
    let song_one = root_one.path().join("DTXFiles.Main").join("SongA");
    fs::create_dir_all(&song_one).unwrap();
    let song_two = root_two.path().join("DTXFiles.Main").join("SongA");
    fs::create_dir_all(&song_two).unwrap();
    let root_one = canonical_dir(root_one.path());
    let root_two = canonical_dir(root_two.path());
    let song_one_string = song_one.to_string_lossy().into_owned();
    let song_two_string = song_two.to_string_lossy().into_owned();

    set_workspace_song_link_impl(
        Some(data.path()),
        None,
        "user-a",
        &root_one,
        "user-a",
        &root_one,
        &song_one_string,
        "sim-1",
    )
    .await
    .unwrap();

    let read = read_workspace_song_links_impl(
        Some(data.path()),
        None,
        "user-a",
        &root_one,
        std::slice::from_ref(&song_one_string),
    )
    .await
    .unwrap();
    assert_eq!(
        read.get(&song_one_string).map(String::as_str),
        Some("sim-1")
    );

    // Another owner and another root (same relative path) see nothing.
    let other_owner = read_workspace_song_links_impl(
        Some(data.path()),
        None,
        "user-b",
        &root_one,
        std::slice::from_ref(&song_one_string),
    )
    .await
    .unwrap();
    assert!(other_owner.is_empty());
    let other_root = read_workspace_song_links_impl(
        Some(data.path()),
        None,
        "user-a",
        &root_two,
        std::slice::from_ref(&song_two_string),
    )
    .await
    .unwrap();
    assert!(other_root.is_empty());

    // Writing the second root's entry never disturbs the first root's.
    set_workspace_song_link_impl(
        Some(data.path()),
        None,
        "user-a",
        &root_two,
        "user-a",
        &root_two,
        &song_two_string,
        "sim-2",
    )
    .await
    .unwrap();
    let reread = read_workspace_song_links_impl(
        Some(data.path()),
        None,
        "user-a",
        &root_one,
        std::slice::from_ref(&song_one_string),
    )
    .await
    .unwrap();
    assert_eq!(
        reread.get(&song_one_string).map(String::as_str),
        Some("sim-1")
    );
}

#[tokio::test]
async fn song_link_remove_is_single_entry_and_idempotent() {
    let data = TempDir::new().unwrap();
    let root = TempDir::new().unwrap();
    let song_a = root.path().join("SongA");
    let song_b = root.path().join("SongB");
    fs::create_dir_all(&song_a).unwrap();
    fs::create_dir_all(&song_b).unwrap();
    let root = canonical_dir(root.path());
    let (a, b) = (
        song_a.to_string_lossy().into_owned(),
        song_b.to_string_lossy().into_owned(),
    );
    set_workspace_song_link_impl(
        Some(data.path()),
        None,
        "user-a",
        &root,
        "user-a",
        &root,
        &a,
        "sim-a",
    )
    .await
    .unwrap();
    set_workspace_song_link_impl(
        Some(data.path()),
        None,
        "user-a",
        &root,
        "user-a",
        &root,
        &b,
        "sim-b",
    )
    .await
    .unwrap();

    assert_eq!(
        remove_workspace_song_link_impl(
            Some(data.path()),
            None,
            "user-a",
            &root,
            "user-a",
            &root,
            &a,
            Some("sim-a")
        )
        .await
        .unwrap(),
        SONG_LINK_REMOVED
    );
    // Deliberate remove again: idempotent, reports absent.
    assert_eq!(
        remove_workspace_song_link_impl(
            Some(data.path()),
            None,
            "user-a",
            &root,
            "user-a",
            &root,
            &a,
            Some("sim-a")
        )
        .await
        .unwrap(),
        SONG_LINK_ABSENT
    );

    let read = read_workspace_song_links_impl(
        Some(data.path()),
        None,
        "user-a",
        &root,
        &[a.clone(), b.clone()],
    )
    .await
    .unwrap();
    assert!(!read.contains_key(&a));
    assert_eq!(read.get(&b).map(String::as_str), Some("sim-b"));
}

#[tokio::test]
async fn song_link_conditional_retain_survives_reload() {
    let data = TempDir::new().unwrap();
    let root = TempDir::new().unwrap();
    let song = root.path().join("SongA");
    fs::create_dir_all(&song).unwrap();
    let root = canonical_dir(root.path());
    let song = song.to_string_lossy().into_owned();

    // Seed the association (server link already present on this device).
    set_workspace_song_link_impl(
        Some(data.path()),
        None,
        "user-a",
        &root,
        "user-a",
        &root,
        &song,
        "sim-9",
    )
    .await
    .unwrap();

    // Unlink-with-retain: conditional write of the same id.
    assert_eq!(
        set_workspace_song_link_if_current_impl(
            Some(data.path()),
            None,
            "user-a",
            &root,
            "user-a",
            &root,
            &song,
            "sim-9",
        )
        .await
        .unwrap(),
        SONG_LINK_SET
    );
    // Reload (fresh read from disk): the retained R2-only association
    // survived, which the previous mocked-write test could not prove.
    let reloaded = read_workspace_song_links_impl(
        Some(data.path()),
        None,
        "user-a",
        &root,
        std::slice::from_ref(&song),
    )
    .await
    .unwrap();
    assert_eq!(reloaded.get(&song).map(String::as_str), Some("sim-9"));

    // Server-restored link (no device entry yet): retention still writes.
    assert_eq!(
        remove_workspace_song_link_impl(
            Some(data.path()),
            None,
            "user-a",
            &root,
            "user-a",
            &root,
            &song,
            Some("sim-9"),
        )
        .await
        .unwrap(),
        SONG_LINK_REMOVED
    );
    assert_eq!(
        set_workspace_song_link_if_current_impl(
            Some(data.path()),
            None,
            "user-a",
            &root,
            "user-a",
            &root,
            &song,
            "sim-9",
        )
        .await
        .unwrap(),
        SONG_LINK_SET
    );
    let reloaded = read_workspace_song_links_impl(
        Some(data.path()),
        None,
        "user-a",
        &root,
        std::slice::from_ref(&song),
    )
    .await
    .unwrap();
    assert_eq!(reloaded.get(&song).map(String::as_str), Some("sim-9"));
}

#[tokio::test]
async fn song_link_conditional_retain_preserves_newer_association() {
    let data = TempDir::new().unwrap();
    let root = TempDir::new().unwrap();
    let song = root.path().join("SongA");
    fs::create_dir_all(&song).unwrap();
    let root = canonical_dir(root.path());
    let song = song.to_string_lossy().into_owned();

    set_workspace_song_link_impl(
        Some(data.path()),
        None,
        "user-a",
        &root,
        "user-a",
        &root,
        &song,
        "sim-9",
    )
    .await
    .unwrap();
    // A newer association lands while the unlink is pending.
    set_workspace_song_link_impl(
        Some(data.path()),
        None,
        "user-a",
        &root,
        "user-a",
        &root,
        &song,
        "sim-new",
    )
    .await
    .unwrap();

    // The delayed retain of the old id must not overwrite it.
    assert_eq!(
        set_workspace_song_link_if_current_impl(
            Some(data.path()),
            None,
            "user-a",
            &root,
            "user-a",
            &root,
            &song,
            "sim-9",
        )
        .await
        .unwrap(),
        SONG_LINK_SET_CHANGED
    );
    let reloaded = read_workspace_song_links_impl(
        Some(data.path()),
        None,
        "user-a",
        &root,
        std::slice::from_ref(&song),
    )
    .await
    .unwrap();
    assert_eq!(reloaded.get(&song).map(String::as_str), Some("sim-new"));
}

#[tokio::test]
async fn song_link_outside_root_is_rejected_on_set_and_skipped_on_read() {
    let data = TempDir::new().unwrap();
    let root = TempDir::new().unwrap();
    let outside = TempDir::new().unwrap();
    fs::create_dir_all(outside.path().join("SongX")).unwrap();
    let root = canonical_dir(root.path());
    let outside_string = outside.path().join("SongX").to_string_lossy().into_owned();

    assert!(set_workspace_song_link_impl(
        Some(data.path()),
        None,
        "user-a",
        &root,
        "user-a",
        &root,
        &outside_string,
        "sim-x",
    )
    .await
    .is_err());
    // Remove/read of an outside path are harmless no-ops.
    assert_eq!(
        remove_workspace_song_link_impl(
            Some(data.path()),
            None,
            "user-a",
            &root,
            "user-a",
            &root,
            &outside_string,
            None
        )
        .await
        .unwrap(),
        SONG_LINK_ABSENT
    );
    let read =
        read_workspace_song_links_impl(Some(data.path()), None, "user-a", &root, &[outside_string])
            .await
            .unwrap();
    assert!(read.is_empty());
}

// Holds the process-global HOME lock across awaits so parallel tests cannot
// observe the temporary HOME — same rationale as the auth tests in lib.rs.
#[allow(clippy::await_holding_lock)]
#[tokio::test]
async fn song_link_writers_preserve_layout_and_score_links() {
    let _guard = home_env_lock().lock().unwrap_or_else(|e| e.into_inner());
    let home_dir = TempDir::new().unwrap();
    let _home = HomeEnvGuard::replace(home_dir.path());
    let data_dir = dirs::data_dir().expect("data_dir under temp HOME");
    let root = TempDir::new().unwrap();
    fs::create_dir_all(root.path().join("SongA")).unwrap();
    let root = canonical_dir(root.path());
    let song = root.join("SongA").to_string_lossy().into_owned();

    // Seed layout + score links at the real preferences path.
    write_preferences_to(
        &preferences_path(&data_dir),
        &Preferences {
            detail_pane_width: 500.0,
            detail_pane_visible: false,
            score_links: HashMap::from([("score-key".to_string(), "7".to_string())]),
            song_links: HashMap::new(),
        },
    )
    .unwrap();

    set_workspace_song_link_impl(
        Some(&data_dir),
        Some(home_dir.path()),
        "user-a",
        &root,
        "user-a",
        &root,
        &song,
        "sim-1",
    )
    .await
    .unwrap();
    let prefs = read_full_preferences();
    assert_eq!(prefs.detail_pane_width, 500.0);
    assert!(!prefs.detail_pane_visible);
    assert_eq!(
        prefs.score_links.get("score-key").map(String::as_str),
        Some("7")
    );
    assert_eq!(prefs.song_links.len(), 1);

    // The UI layout writer preserves both link maps.
    write_preferences(LayoutPreferences {
        detail_pane_width: 550.0,
        detail_pane_visible: true,
    })
    .unwrap();
    let prefs = read_full_preferences();
    assert_eq!(
        prefs.score_links.get("score-key").map(String::as_str),
        Some("7")
    );
    assert_eq!(prefs.song_links.len(), 1);

    // The score-link writer likewise preserves song_links.
    write_score_song_links(HashMap::from([("score-2".to_string(), "8".to_string())])).unwrap();
    let prefs = read_full_preferences();
    assert_eq!(prefs.song_links.len(), 1);
    assert_eq!(prefs.detail_pane_width, 550.0);
}

#[test]
fn song_link_concurrent_layout_and_entry_writes_lose_no_entries() {
    let _guard = home_env_lock().lock().unwrap_or_else(|e| e.into_inner());
    let home_dir = TempDir::new().unwrap();
    let _home = HomeEnvGuard::replace(home_dir.path());
    let data_dir = dirs::data_dir().expect("data_dir under temp HOME");
    let root = TempDir::new().unwrap();
    let root = canonical_dir(root.path());
    let mut song_paths = Vec::new();
    for i in 0..20 {
        let dir = root.join(format!("Song{i}"));
        fs::create_dir_all(&dir).unwrap();
        song_paths.push(dir.to_string_lossy().into_owned());
    }

    let data_dir_a = data_dir.clone();
    let handle_a = std::thread::spawn(move || {
        for i in 0..50 {
            write_preferences(LayoutPreferences {
                detail_pane_width: 400.0 + (i as f64),
                detail_pane_visible: true,
            })
            .expect("write_preferences");
        }
        let _ = data_dir_a;
    });

    let root_b = root.clone();
    let paths_b = song_paths.clone();
    let data_b = data_dir.clone();
    let home_b = home_dir.path().to_path_buf();
    let handle_b = std::thread::spawn(move || {
        let runtime = tokio::runtime::Runtime::new().unwrap();
        for (i, path) in paths_b.iter().enumerate() {
            runtime
                .block_on(set_workspace_song_link_impl(
                    Some(&data_b),
                    Some(&home_b),
                    "user-a",
                    &root_b,
                    "user-a",
                    &root_b,
                    path,
                    &format!("sim-{i}"),
                ))
                .expect("set song link");
        }
    });

    handle_a.join().expect("layout thread");
    handle_b.join().expect("song-link thread");

    // Every distinct single-entry write survived the concurrent layout RMWs.
    let prefs = read_full_preferences();
    assert_eq!(
        prefs.song_links.len(),
        song_paths.len(),
        "concurrent song-link entries were lost: {:?}",
        prefs.song_links.keys().collect::<Vec<_>>()
    );
}

#[tokio::test]
async fn song_link_conditional_remove_only_removes_the_expected_id() {
    let data = TempDir::new().unwrap();
    let root = TempDir::new().unwrap();
    fs::create_dir_all(root.path().join("SongA")).unwrap();
    let root = canonical_dir(root.path());
    let song = root.join("SongA").to_string_lossy().into_owned();

    set_workspace_song_link_impl(
        Some(data.path()),
        None,
        "user-a",
        &root,
        "user-a",
        &root,
        &song,
        "sim-old",
    )
    .await
    .unwrap();
    // While an unlink of sim-old is pending, a NEW association (sim-new) is
    // created for the same path. The conditional remove for sim-old must
    // leave sim-new untouched.
    set_workspace_song_link_impl(
        Some(data.path()),
        None,
        "user-a",
        &root,
        "user-a",
        &root,
        &song,
        "sim-new",
    )
    .await
    .unwrap();
    assert_eq!(
        remove_workspace_song_link_impl(
            Some(data.path()),
            None,
            "user-a",
            &root,
            "user-a",
            &root,
            &song,
            Some("sim-old")
        )
        .await
        .unwrap(),
        SONG_LINK_CHANGED
    );
    let read = read_workspace_song_links_impl(
        Some(data.path()),
        None,
        "user-a",
        &root,
        std::slice::from_ref(&song),
    )
    .await
    .unwrap();
    assert_eq!(read.get(&song).map(String::as_str), Some("sim-new"));

    // Removing with the current expected id succeeds.
    assert_eq!(
        remove_workspace_song_link_impl(
            Some(data.path()),
            None,
            "user-a",
            &root,
            "user-a",
            &root,
            &song,
            Some("sim-new")
        )
        .await
        .unwrap(),
        SONG_LINK_REMOVED
    );
    // With no device entry left, the same remove reports absent (the
    // server-restored case the renderer reconciles from).
    assert_eq!(
        remove_workspace_song_link_impl(
            Some(data.path()),
            None,
            "user-a",
            &root,
            "user-a",
            &root,
            &song,
            Some("sim-new")
        )
        .await
        .unwrap(),
        SONG_LINK_ABSENT
    );
}

#[tokio::test]
async fn song_link_remove_refuses_mismatched_expected_scope_and_preserves_new_scope() {
    let data = TempDir::new().unwrap();
    let root_a = TempDir::new().unwrap();
    let root_b = TempDir::new().unwrap();
    fs::create_dir_all(root_a.path().join("SongA")).unwrap();
    fs::create_dir_all(root_b.path().join("SongA")).unwrap();
    let root_a = canonical_dir(root_a.path());
    let root_b = canonical_dir(root_b.path());
    let song_a = root_a.join("SongA").to_string_lossy().into_owned();
    let song_b = root_b.join("SongA").to_string_lossy().into_owned();

    set_workspace_song_link_impl(
        Some(data.path()),
        None,
        "user-a",
        &root_a,
        "user-a",
        &root_a,
        &song_a,
        "sim-a",
    )
    .await
    .unwrap();
    set_workspace_song_link_impl(
        Some(data.path()),
        None,
        "user-b",
        &root_b,
        "user-b",
        &root_b,
        &song_b,
        "sim-b",
    )
    .await
    .unwrap();

    // A delayed remove captured under user-a/root-a lands after the switch
    // to user-b/root-b: refused before touching preferences, and the new
    // scope's entry (same relative path shape under the other root) is
    // intact — as is the initiating scope's entry.
    assert!(remove_workspace_song_link_impl(
        Some(data.path()),
        None,
        "user-b",
        &root_b,
        "user-a",
        &root_a,
        &song_b,
        Some("sim-b"),
    )
    .await
    .is_err());
    // Same owner, wrong root is likewise refused.
    assert!(remove_workspace_song_link_impl(
        Some(data.path()),
        None,
        "user-b",
        &root_b,
        "user-b",
        &root_a,
        &song_b,
        Some("sim-b"),
    )
    .await
    .is_err());

    let read_b = read_workspace_song_links_impl(
        Some(data.path()),
        None,
        "user-b",
        &root_b,
        std::slice::from_ref(&song_b),
    )
    .await
    .unwrap();
    assert_eq!(read_b.get(&song_b).map(String::as_str), Some("sim-b"));
    let read_a = read_workspace_song_links_impl(
        Some(data.path()),
        None,
        "user-a",
        &root_a,
        std::slice::from_ref(&song_a),
    )
    .await
    .unwrap();
    assert_eq!(read_a.get(&song_a).map(String::as_str), Some("sim-a"));
}

// The scoped read must take the same preferences_write_lock as the writers:
// while the lock is held, a read blocks; it proceeds once released.
#[allow(clippy::await_holding_lock)]
#[test]
fn song_link_scoped_read_waits_for_preferences_write_lock() {
    let data = TempDir::new().unwrap();
    let root = TempDir::new().unwrap();
    fs::create_dir_all(root.path().join("SongA")).unwrap();
    let root = canonical_dir(root.path());
    let song = root.join("SongA").to_string_lossy().into_owned();
    let data_path = data.path().to_path_buf();

    let guard = lock_unpoisoned(preferences_write_lock());
    let (started_tx, started_rx) = std::sync::mpsc::channel::<()>();
    let (done_tx, done_rx) = std::sync::mpsc::channel::<()>();
    let reader = std::thread::spawn(move || {
        started_tx.send(()).unwrap();
        let runtime = tokio::runtime::Runtime::new().unwrap();
        runtime
            .block_on(read_workspace_song_links_impl(
                Some(&data_path),
                None,
                "user-a",
                &root,
                std::slice::from_ref(&song),
            ))
            .unwrap();
        done_tx.send(()).unwrap();
    });
    started_rx.recv().unwrap();
    // The read cannot complete while the write lock is held.
    assert!(
        done_rx
            .recv_timeout(std::time::Duration::from_millis(200))
            .is_err(),
        "scoped read completed while preferences_write_lock was held"
    );
    drop(guard);
    done_rx
        .recv_timeout(std::time::Duration::from_secs(5))
        .expect("scoped read should complete after lock release");
    reader.join().unwrap();
}

// A write whose expected scope no longer matches the derived scope (the
// account/workspace switched while the renderer request was in flight)
// must be refused and must write nothing under either scope.
#[tokio::test]
async fn song_link_set_refuses_mismatched_expected_scope() {
    let data = TempDir::new().unwrap();
    let root_one = TempDir::new().unwrap();
    let root_two = TempDir::new().unwrap();
    fs::create_dir_all(root_one.path().join("SongA")).unwrap();
    let root_one = canonical_dir(root_one.path());
    let root_two = canonical_dir(root_two.path());
    let song = root_one.join("SongA").to_string_lossy().into_owned();

    // Derived owner switched to user-b after the renderer captured user-a.
    assert!(set_workspace_song_link_impl(
        Some(data.path()),
        None,
        "user-b",
        &root_one,
        "user-a",
        &root_one,
        &song,
        "sim-1",
    )
    .await
    .is_err());
    // Derived root switched to root_two after capture of root_one.
    assert!(set_workspace_song_link_impl(
        Some(data.path()),
        None,
        "user-a",
        &root_two,
        "user-a",
        &root_one,
        &song,
        "sim-1",
    )
    .await
    .is_err());

    // Nothing was written under either scope.
    for (user_id, root) in [
        ("user-a", &root_one),
        ("user-b", &root_one),
        ("user-a", &root_two),
    ] {
        let read = read_workspace_song_links_impl(
            Some(data.path()),
            None,
            user_id,
            root,
            std::slice::from_ref(&song),
        )
        .await
        .unwrap();
        assert!(read.is_empty(), "unexpected entry present");
    }

    // A non-canonical spelling of the SAME root still matches (expected
    // roots are canonicalized before comparison).
    let non_canonical_root = root_one.join("SongA").join("..");
    set_workspace_song_link_impl(
        Some(data.path()),
        None,
        "user-a",
        &root_one,
        "user-a",
        &non_canonical_root,
        &song,
        "sim-1",
    )
    .await
    .unwrap();
    let read = read_workspace_song_links_impl(
        Some(data.path()),
        None,
        "user-a",
        &root_one,
        std::slice::from_ref(&song),
    )
    .await
    .unwrap();
    assert_eq!(read.get(&song).map(String::as_str), Some("sim-1"));
}

#[tokio::test]
async fn song_link_set_if_value_preserves_unlinked_and_newer_associations() {
    let data = TempDir::new().unwrap();
    let root = TempDir::new().unwrap();
    let song = root.path().join("SongA");
    fs::create_dir_all(&song).unwrap();
    let root = canonical_dir(root.path());
    let song = song.to_string_lossy().into_owned();

    // Absent prior, absent entry: the conditional set writes.
    assert_eq!(
        set_workspace_song_link_if_value_impl(
            Some(data.path()),
            None,
            "user-a",
            &root,
            "user-a",
            &root,
            &song,
            "sim-7",
            None,
        )
        .await
        .unwrap(),
        SONG_LINK_SET
    );

    // Absent prior, but a newer association now exists: preserved.
    assert_eq!(
        set_workspace_song_link_if_value_impl(
            Some(data.path()),
            None,
            "user-a",
            &root,
            "user-a",
            &root,
            &song,
            "sim-9",
            None,
        )
        .await
        .unwrap(),
        SONG_LINK_SET_CHANGED
    );

    // Captured prior still current: the conditional set writes.
    assert_eq!(
        set_workspace_song_link_if_value_impl(
            Some(data.path()),
            None,
            "user-a",
            &root,
            "user-a",
            &root,
            &song,
            "sim-9",
            Some("sim-7"),
        )
        .await
        .unwrap(),
        SONG_LINK_SET
    );

    // Explicit unlink landed during the pending confirmation: the entry
    // is absent, but the captured prior was sim-9, so the older
    // confirmation must not recreate it.
    assert_eq!(
        remove_workspace_song_link_impl(
            Some(data.path()),
            None,
            "user-a",
            &root,
            "user-a",
            &root,
            &song,
            Some("sim-9"),
        )
        .await
        .unwrap(),
        SONG_LINK_REMOVED
    );
    assert_eq!(
        set_workspace_song_link_if_value_impl(
            Some(data.path()),
            None,
            "user-a",
            &root,
            "user-a",
            &root,
            &song,
            "sim-9",
            Some("sim-9"),
        )
        .await
        .unwrap(),
        SONG_LINK_SET_CHANGED
    );
    let read = read_workspace_song_links_impl(
        Some(data.path()),
        None,
        "user-a",
        &root,
        std::slice::from_ref(&song),
    )
    .await
    .unwrap();
    assert!(read.is_empty(), "unlinked association was recreated");
}

#[tokio::test]
async fn song_link_remove_succeeds_for_deleted_folder() {
    let data = TempDir::new().unwrap();
    let root = TempDir::new().unwrap();
    let song = root.path().join("SongA");
    fs::create_dir_all(&song).unwrap();
    let root = canonical_dir(root.path());
    let song = song.to_string_lossy().into_owned();

    set_workspace_song_link_impl(
        Some(data.path()),
        None,
        "user-a",
        &root,
        "user-a",
        &root,
        &song,
        "sim-9",
    )
    .await
    .unwrap();

    // The folder is deleted before the user unlinks: canonicalization
    // fails, but the scoped entry is still removed (not reported absent).
    fs::remove_dir_all(&song).unwrap();
    assert_eq!(
        remove_workspace_song_link_impl(
            Some(data.path()),
            None,
            "user-a",
            &root,
            "user-a",
            &root,
            &song,
            Some("sim-other"),
        )
        .await
        .unwrap(),
        SONG_LINK_CHANGED
    );
    assert_eq!(
        remove_workspace_song_link_impl(
            Some(data.path()),
            None,
            "user-a",
            &root,
            "user-a",
            &root,
            &song,
            Some("sim-9"),
        )
        .await
        .unwrap(),
        SONG_LINK_REMOVED
    );

    // Restoring the folder must not resurrect the removed link.
    fs::create_dir_all(&song).unwrap();
    let read = read_workspace_song_links_impl(
        Some(data.path()),
        None,
        "user-a",
        &root,
        std::slice::from_ref(&song),
    )
    .await
    .unwrap();
    assert!(
        read.is_empty(),
        "removed link resurrected after folder restore"
    );

    // A path that cannot be resolved inside the workspace at all is a
    // propagated failure, never a claimed absence.
    let outside = root.join("..").join("Nowhere").join("SongX");
    let outside = outside.to_string_lossy().into_owned();
    assert!(remove_workspace_song_link_impl(
        Some(data.path()),
        None,
        "user-a",
        &root,
        "user-a",
        &root,
        &outside,
        Some("sim-9"),
    )
    .await
    .is_err());
}

// ---------------------------------------------------------------------------
// Read-modify-write recovery: a corrupt preferences file is quarantined
// aside (`*.corrupt-<ts>`) so mutations continue with defaults while the
// original bytes stay recoverable; an unreadable file still fails.
// ---------------------------------------------------------------------------

fn write_corrupt_preferences(data_dir: &std::path::Path) -> std::path::PathBuf {
    let path = preferences_path(data_dir);
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(&path, "{ not valid json ").unwrap();
    path
}

fn quarantine_files_for(path: &std::path::Path) -> Vec<std::path::PathBuf> {
    let prefix = format!("{}.corrupt-", path.file_name().unwrap().to_string_lossy());
    let mut files: Vec<_> = fs::read_dir(path.parent().unwrap())
        .unwrap()
        .filter_map(|entry| entry.ok().map(|entry| entry.path()))
        .filter(|candidate| {
            candidate
                .file_name()
                .is_some_and(|name| name.to_string_lossy().starts_with(&prefix))
        })
        .collect();
    files.sort();
    files
}

#[test]
fn write_score_song_links_quarantines_corrupt_preferences_and_writes_new_state() {
    let _guard = home_env_lock().lock().unwrap_or_else(|e| e.into_inner());
    let dir = TempDir::new().unwrap();
    let _home = HomeEnvGuard::replace(dir.path());
    let data_dir = dirs::data_dir().expect("data_dir under temp HOME");
    let path = write_corrupt_preferences(&data_dir);
    let before = fs::read(&path).unwrap();

    let result = write_score_song_links(HashMap::from([("k".to_string(), "v".to_string())]));
    assert!(
        result.is_ok(),
        "corrupt preferences must not block the write"
    );
    assert_eq!(
        read_score_song_links().get("k").map(String::as_str),
        Some("v")
    );
    let quarantined = quarantine_files_for(&path);
    assert_eq!(quarantined.len(), 1);
    assert_eq!(fs::read(&quarantined[0]).unwrap(), before);
}

#[test]
fn write_preferences_quarantines_corrupt_preferences_and_writes_layout() {
    let _guard = home_env_lock().lock().unwrap_or_else(|e| e.into_inner());
    let dir = TempDir::new().unwrap();
    let _home = HomeEnvGuard::replace(dir.path());
    let data_dir = dirs::data_dir().expect("data_dir under temp HOME");
    let path = write_corrupt_preferences(&data_dir);
    let before = fs::read(&path).unwrap();

    let result = write_preferences(LayoutPreferences {
        detail_pane_width: 500.0,
        detail_pane_visible: false,
    });
    assert!(
        result.is_ok(),
        "corrupt preferences must not block the write"
    );
    let prefs = read_preferences();
    assert_eq!(prefs.detail_pane_width, 500.0);
    assert!(!prefs.detail_pane_visible);
    let quarantined = quarantine_files_for(&path);
    assert_eq!(quarantined.len(), 1);
    assert_eq!(fs::read(&quarantined[0]).unwrap(), before);
}

#[test]
fn write_score_song_links_fails_when_preferences_path_is_unreadable() {
    let _guard = home_env_lock().lock().unwrap_or_else(|e| e.into_inner());
    let dir = TempDir::new().unwrap();
    let _home = HomeEnvGuard::replace(dir.path());
    let data_dir = dirs::data_dir().expect("data_dir under temp HOME");
    // A directory where preferences.json should be is a real read error,
    // not a missing file: the mutation must fail rather than write defaults.
    let path = preferences_path(&data_dir);
    fs::create_dir_all(&path).unwrap();

    let result = write_score_song_links(HashMap::from([("k".to_string(), "v".to_string())]));
    assert!(
        result.is_err(),
        "unreadable preferences must fail the write"
    );
    assert!(path.is_dir(), "no file may replace the unreadable path");
}

#[tokio::test]
async fn song_link_mutations_quarantine_corrupt_preferences_and_continue() {
    let root = TempDir::new().unwrap();
    let song = root.path().join("SongA");
    fs::create_dir_all(&song).unwrap();
    let root = canonical_dir(root.path());
    let song = song.to_string_lossy().into_owned();

    for index in 0..4 {
        let data = TempDir::new().unwrap();
        let path = write_corrupt_preferences(data.path());
        let before = fs::read(&path).unwrap();
        let result = match index {
            0 => set_workspace_song_link_impl(
                Some(data.path()),
                None,
                "user-a",
                &root,
                "user-a",
                &root,
                &song,
                "sim-1",
            )
            .await
            .map(|_| ()),
            1 => remove_workspace_song_link_impl(
                Some(data.path()),
                None,
                "user-a",
                &root,
                "user-a",
                &root,
                &song,
                None,
            )
            .await
            .map(|_| ()),
            2 => set_workspace_song_link_if_current_impl(
                Some(data.path()),
                None,
                "user-a",
                &root,
                "user-a",
                &root,
                &song,
                "sim-1",
            )
            .await
            .map(|_| ()),
            _ => set_workspace_song_link_if_value_impl(
                Some(data.path()),
                None,
                "user-a",
                &root,
                "user-a",
                &root,
                &song,
                "sim-1",
                None,
            )
            .await
            .map(|_| ()),
        };
        assert!(
            result.is_ok(),
            "corrupt preferences must be quarantined, not fail mutation {index}"
        );
        let quarantined = quarantine_files_for(&path);
        assert_eq!(quarantined.len(), 1, "iteration {index}");
        assert_eq!(fs::read(&quarantined[0]).unwrap(), before);
    }
}

#[tokio::test]
async fn song_link_mutation_quarantines_corrupt_legacy_preferences_and_continues() {
    let data = TempDir::new().unwrap();
    let home = TempDir::new().unwrap();
    let root = TempDir::new().unwrap();
    let song = root.path().join("SongA");
    fs::create_dir_all(&song).unwrap();
    let root = canonical_dir(root.path());
    let song = song.to_string_lossy().into_owned();

    // New-path file absent → the read falls back to the legacy file, which
    // is corrupt: the mutation quarantines it and writes the link to the
    // new path.
    let legacy = legacy_preferences_path(home.path());
    fs::create_dir_all(legacy.parent().unwrap()).unwrap();
    fs::write(&legacy, "{ corrupt legacy").unwrap();
    let before = fs::read(&legacy).unwrap();

    set_workspace_song_link_impl(
        Some(data.path()),
        Some(home.path()),
        "user-a",
        &root,
        "user-a",
        &root,
        &song,
        "sim-1",
    )
    .await
    .expect("corrupt legacy preferences must not block the mutation");
    let quarantined = quarantine_files_for(&legacy);
    assert_eq!(quarantined.len(), 1);
    assert_eq!(fs::read(&quarantined[0]).unwrap(), before);
    assert!(!legacy.exists());
    assert!(preferences_path(data.path()).is_file());
    let read = read_workspace_song_links_impl(
        Some(data.path()),
        Some(home.path()),
        "user-a",
        &root,
        std::slice::from_ref(&song),
    )
    .await
    .unwrap();
    assert_eq!(read.get(&song).map(String::as_str), Some("sim-1"));
}

#[tokio::test]
async fn song_link_write_succeeds_when_preferences_file_missing() {
    let data = TempDir::new().unwrap();
    let root = TempDir::new().unwrap();
    let song = root.path().join("SongA");
    fs::create_dir_all(&song).unwrap();
    let root = canonical_dir(root.path());
    let song = song.to_string_lossy().into_owned();

    // No preferences.json on either path: first-run write must succeed.
    set_workspace_song_link_impl(
        Some(data.path()),
        None,
        "user-a",
        &root,
        "user-a",
        &root,
        &song,
        "sim-1",
    )
    .await
    .unwrap();
    let read = read_workspace_song_links_impl(
        Some(data.path()),
        None,
        "user-a",
        &root,
        std::slice::from_ref(&song),
    )
    .await
    .unwrap();
    assert_eq!(read.get(&song).map(String::as_str), Some("sim-1"));
}
