//! Removes the native Google Drive state that earlier builds left on this
//! machine: the refresh-token keychain entry, two JSON state files and the
//! upload staging folder. Removal is local only. Google is never contacted,
//! links are never followed, failures are logged by item name without any
//! value, and nothing here can block sign-in.

use std::fs;
use std::io::{self, ErrorKind};
use std::path::{Path, PathBuf};
use std::sync::Arc;

use tauri::{AppHandle, Manager, Runtime};

use crate::native_persistence::{app_data_file, resolve_dirs};

const KEYCHAIN_SERVICE: &str = "com.hapadona.drumery";
const KEYCHAIN_ACCOUNT_PREFIX: &str = "google-drive:";
const SETTINGS_FILE_NAME: &str = "google-drive-settings.json";
const PENDING_BINDINGS_FILE_NAME: &str = "google-drive-pending-bindings.json";
const UPLOAD_CACHE_DIR_NAME: &str = "google-drive-uploads";

/// The platform credential store could not complete a delete. It carries no
/// detail, so nothing from the keychain backend reaches a log line.
#[derive(Debug)]
pub(crate) struct KeychainUnavailable;

/// Deletes one platform credential entry. A missing entry is success.
pub(crate) trait LegacyKeychain: Send + Sync {
    fn delete_entry(&self, service: &str, account: &str) -> Result<(), KeychainUnavailable>;
}

#[cfg(not(feature = "e2e"))]
struct PlatformKeychain;

#[cfg(not(feature = "e2e"))]
impl LegacyKeychain for PlatformKeychain {
    fn delete_entry(&self, service: &str, account: &str) -> Result<(), KeychainUnavailable> {
        let entry = keyring::Entry::new(service, account).map_err(|_| KeychainUnavailable)?;
        match entry.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(_) => Err(KeychainUnavailable),
        }
    }
}

/// E2E builds skip the platform credential manager, which can open a dialog
/// or hang on CI runners.
#[cfg(feature = "e2e")]
struct NoopKeychain;

#[cfg(feature = "e2e")]
impl LegacyKeychain for NoopKeychain {
    fn delete_entry(&self, _service: &str, _account: &str) -> Result<(), KeychainUnavailable> {
        Ok(())
    }
}

#[cfg(feature = "e2e")]
fn default_keychain() -> Arc<dyn LegacyKeychain> {
    Arc::new(NoopKeychain)
}

#[cfg(not(feature = "e2e"))]
fn default_keychain() -> Arc<dyn LegacyKeychain> {
    Arc::new(PlatformKeychain)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum LegacyItem {
    Keychain,
    SettingsFile,
    PendingBindingsFile,
    UploadCache,
}

impl LegacyItem {
    fn label(self) -> &'static str {
        match self {
            Self::Keychain => "keychain entry",
            Self::SettingsFile => "settings file",
            Self::PendingBindingsFile => "pending bindings file",
            Self::UploadCache => "upload cache folder",
        }
    }
}

/// Managed state holding the locations and keychain handle for the one-time
/// cleanup. Registered only in `setup`, so unit tests never reach real paths.
#[derive(Clone)]
pub(crate) struct LegacyDriveCleanup {
    data_dir: Option<PathBuf>,
    cache_dir: Option<PathBuf>,
    keychain: Arc<dyn LegacyKeychain>,
}

impl LegacyDriveCleanup {
    pub(crate) fn production<R: Runtime>(app: &AppHandle<R>) -> Self {
        Self::new(
            resolve_dirs().0,
            app.path().app_cache_dir().ok(),
            default_keychain(),
        )
    }

    pub(crate) fn new(
        data_dir: Option<PathBuf>,
        cache_dir: Option<PathBuf>,
        keychain: Arc<dyn LegacyKeychain>,
    ) -> Self {
        Self {
            data_dir,
            cache_dir,
            keychain,
        }
    }

    fn run(&self, user_id: &str) {
        let failures = remove_legacy_drive_state(
            user_id,
            self.data_dir.as_deref(),
            self.cache_dir.as_deref(),
            self.keychain.as_ref(),
        );
        for item in failures {
            eprintln!(
                "[legacy-drive-cleanup] could not remove the {}",
                item.label()
            );
        }
    }
}

/// Runs the cleanup for a signed-in user on a blocking worker. Sign-in never
/// waits for it.
pub(crate) fn spawn_for_signed_in_user<R: Runtime>(app: &AppHandle<R>, user_id: &str) {
    let Some(cleanup) = app.try_state::<LegacyDriveCleanup>() else {
        return;
    };
    let cleanup = cleanup.inner().clone();
    let user_id = user_id.to_string();
    tauri::async_runtime::spawn_blocking(move || cleanup.run(&user_id));
}

/// Removes every legacy item and returns the ones that could not be removed.
/// Missing items count as removed.
pub(crate) fn remove_legacy_drive_state(
    user_id: &str,
    data_dir: Option<&Path>,
    cache_dir: Option<&Path>,
    keychain: &dyn LegacyKeychain,
) -> Vec<LegacyItem> {
    let mut failures = Vec::new();

    if !user_id.trim().is_empty() {
        let account = format!("{KEYCHAIN_ACCOUNT_PREFIX}{user_id}");
        if keychain.delete_entry(KEYCHAIN_SERVICE, &account).is_err() {
            failures.push(LegacyItem::Keychain);
        }
    }

    if let Some(data_dir) = data_dir {
        let settings = app_data_file(data_dir, SETTINGS_FILE_NAME);
        if remove_file_if_present(&settings).is_err() {
            failures.push(LegacyItem::SettingsFile);
        }
        let pending = app_data_file(data_dir, PENDING_BINDINGS_FILE_NAME);
        if remove_file_if_present(&pending).is_err() {
            failures.push(LegacyItem::PendingBindingsFile);
        }
    }

    if let Some(cache_dir) = cache_dir {
        if remove_cache_entry_if_present(&cache_dir.join(UPLOAD_CACHE_DIR_NAME)).is_err() {
            failures.push(LegacyItem::UploadCache);
        }
    }

    failures
}

fn ignore_not_found(result: io::Result<()>) -> io::Result<()> {
    match result {
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(()),
        other => other,
    }
}

/// `remove_file` unlinks the entry itself, so a symbolic link is removed and
/// its target is left alone.
fn remove_file_if_present(path: &Path) -> io::Result<()> {
    ignore_not_found(fs::remove_file(path))
}

/// Removes the upload staging folder without following links. A link is
/// removed as an entry; a directory is removed with `remove_dir_all`, which
/// does not descend through links inside the tree.
fn remove_cache_entry_if_present(path: &Path) -> io::Result<()> {
    let metadata = match fs::symlink_metadata(path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error),
    };
    let file_type = metadata.file_type();
    if file_type.is_dir() {
        return ignore_not_found(fs::remove_dir_all(path));
    }
    if file_type.is_symlink() {
        // A link to a directory must be removed with remove_dir on Windows.
        return ignore_not_found(fs::remove_file(path).or_else(|_| fs::remove_dir(path)));
    }
    remove_file_if_present(path)
}

#[cfg(test)]
#[path = "tests/legacy_drive_cleanup_tests.rs"]
mod tests;
