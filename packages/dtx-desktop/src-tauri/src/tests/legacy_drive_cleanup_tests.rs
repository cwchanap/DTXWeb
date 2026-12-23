use super::*;
use std::fs;
use std::sync::Mutex;
use tempfile::tempdir;

#[derive(Default)]
struct RecordingKeychain {
    calls: Mutex<Vec<(String, String)>>,
    fail: bool,
}

impl RecordingKeychain {
    fn failing() -> Self {
        Self {
            fail: true,
            ..Self::default()
        }
    }

    fn calls(&self) -> Vec<(String, String)> {
        self.calls
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone()
    }
}

impl LegacyKeychain for RecordingKeychain {
    fn delete_entry(&self, service: &str, account: &str) -> Result<(), KeychainUnavailable> {
        self.calls
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .push((service.to_string(), account.to_string()));
        if self.fail {
            Err(KeychainUnavailable)
        } else {
            Ok(())
        }
    }
}

fn write(path: &Path, contents: &str) {
    fs::create_dir_all(path.parent().expect("parent")).expect("create parent");
    fs::write(path, contents).expect("write fixture");
}

#[test]
fn missing_items_are_removed_as_success() {
    let data = tempdir().expect("data dir");
    let cache = tempdir().expect("cache dir");
    let keychain = RecordingKeychain::default();

    let failures =
        remove_legacy_drive_state("user-1", Some(data.path()), Some(cache.path()), &keychain);

    assert!(failures.is_empty());
    assert_eq!(keychain.calls().len(), 1);
}

#[test]
fn legacy_items_are_removed_and_unrelated_state_is_kept() {
    let data = tempdir().expect("data dir");
    let cache = tempdir().expect("cache dir");
    let settings = app_data_file(data.path(), SETTINGS_FILE_NAME);
    let pending = app_data_file(data.path(), PENDING_BINDINGS_FILE_NAME);
    let staged_zip = cache
        .path()
        .join(UPLOAD_CACHE_DIR_NAME)
        .join("staging-id")
        .join("upload.zip");
    let preferences = app_data_file(data.path(), "preferences.json");
    let other_cache = cache.path().join("other").join("keep.txt");
    write(&settings, "{}");
    write(&pending, "{}");
    write(&staged_zip, "zip");
    write(&preferences, "{}");
    write(&other_cache, "keep");

    let failures = remove_legacy_drive_state(
        "user-1",
        Some(data.path()),
        Some(cache.path()),
        &RecordingKeychain::default(),
    );

    assert!(failures.is_empty());
    assert!(!settings.exists());
    assert!(!pending.exists());
    assert!(!cache.path().join(UPLOAD_CACHE_DIR_NAME).exists());
    assert!(preferences.exists());
    assert!(other_cache.exists());
}

#[test]
fn keychain_delete_targets_the_legacy_service_and_account() {
    let keychain = RecordingKeychain::default();

    remove_legacy_drive_state("user-42", None, None, &keychain);

    assert_eq!(
        keychain.calls(),
        vec![(
            "com.hapadona.drumery".to_string(),
            "google-drive:user-42".to_string()
        )]
    );
}

#[test]
fn keychain_errors_do_not_block_file_removal() {
    let data = tempdir().expect("data dir");
    let cache = tempdir().expect("cache dir");
    let settings = app_data_file(data.path(), SETTINGS_FILE_NAME);
    write(&settings, "{}");
    let keychain = RecordingKeychain::failing();

    let failures =
        remove_legacy_drive_state("user-1", Some(data.path()), Some(cache.path()), &keychain);

    assert_eq!(failures, vec![LegacyItem::Keychain]);
    assert!(!settings.exists());
}

#[test]
fn a_file_that_cannot_be_removed_is_reported_without_stopping_other_items() {
    let data = tempdir().expect("data dir");
    let cache = tempdir().expect("cache dir");
    // A non-empty directory where the settings file should be cannot be unlinked.
    let blocked_settings = app_data_file(data.path(), SETTINGS_FILE_NAME);
    write(&blocked_settings.join("inner.txt"), "blocked");
    let pending = app_data_file(data.path(), PENDING_BINDINGS_FILE_NAME);
    write(&pending, "{}");

    let failures = remove_legacy_drive_state(
        "user-1",
        Some(data.path()),
        Some(cache.path()),
        &RecordingKeychain::default(),
    );

    assert_eq!(failures, vec![LegacyItem::SettingsFile]);
    assert!(blocked_settings.exists());
    assert!(!pending.exists());
}

#[cfg(unix)]
#[test]
fn links_are_removed_without_touching_their_targets() {
    let data = tempdir().expect("data dir");
    let cache = tempdir().expect("cache dir");
    let outside = tempdir().expect("outside dir");
    let outside_settings = outside.path().join("real-settings.json");
    let outside_folder = outside.path().join("real-folder");
    write(&outside_settings, "{}");
    write(&outside_folder.join("keep.zip"), "zip");

    let settings = app_data_file(data.path(), SETTINGS_FILE_NAME);
    fs::create_dir_all(settings.parent().expect("parent")).expect("create data folder");
    std::os::unix::fs::symlink(&outside_settings, &settings).expect("settings link");
    std::os::unix::fs::symlink(&outside_folder, cache.path().join(UPLOAD_CACHE_DIR_NAME))
        .expect("cache link");

    let failures = remove_legacy_drive_state(
        "user-1",
        Some(data.path()),
        Some(cache.path()),
        &RecordingKeychain::default(),
    );

    assert!(failures.is_empty());
    assert!(fs::symlink_metadata(&settings).is_err());
    assert!(fs::symlink_metadata(cache.path().join(UPLOAD_CACHE_DIR_NAME)).is_err());
    assert!(outside_settings.exists());
    assert!(outside_folder.join("keep.zip").exists());
}
