use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, MutexGuard, OnceLock};

use serde::de::DeserializeOwned;
use serde::Serialize;

use crate::error::{DesktopError, Result};

static NEXT_TEMP_FILE_ID: AtomicU64 = AtomicU64::new(0);

/// Resolves the app data and home directories. E2E builds may override both
/// through `DTX_E2E_DATA_DIR` so desktop automation cannot touch real user
/// state, while production builds always use the operating system locations.
#[cfg(feature = "e2e")]
pub(crate) fn resolve_dirs() -> (Option<PathBuf>, Option<PathBuf>) {
    match std::env::var("DTX_E2E_DATA_DIR") {
        Ok(dir) if !dir.is_empty() => {
            let path = PathBuf::from(dir);
            (Some(path.clone()), Some(path))
        }
        _ => (dirs::data_dir(), dirs::home_dir()),
    }
}

#[cfg(not(feature = "e2e"))]
pub(crate) fn resolve_dirs() -> (Option<PathBuf>, Option<PathBuf>) {
    (dirs::data_dir(), dirs::home_dir())
}

pub(crate) fn app_data_file(data_dir: &Path, file_name: &str) -> PathBuf {
    data_dir.join("dtxweb").join(file_name)
}

pub(crate) fn read_json_or_default<T>(path: &Path, label: &str) -> T
where
    T: DeserializeOwned + Default,
{
    match fs::read_to_string(path) {
        Ok(contents) => match serde_json::from_str(&contents) {
            Ok(value) => value,
            Err(_) => {
                eprintln!("[{label}] failed to parse persisted state — using defaults");
                T::default()
            }
        },
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => T::default(),
        Err(_) => {
            eprintln!("[{label}] failed to read persisted state — using defaults");
            T::default()
        }
    }
}

/// Moves a corrupt state file aside to a unique sibling so the user keeps
/// the bytes for recovery while the app can self-heal with defaults.
fn quarantine_corrupt_file(path: &Path) -> Result<PathBuf> {
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_millis())
        .unwrap_or(0);
    let base = path
        .file_name()
        .map(|name| name.to_os_string())
        .unwrap_or_default();
    let candidate = |suffix: Option<u32>| {
        let mut name = base.clone();
        match suffix {
            Some(index) => name.push(format!(".corrupt-{stamp}-{index}")),
            None => name.push(format!(".corrupt-{stamp}")),
        }
        path.with_file_name(name)
    };
    let mut quarantine = candidate(None);
    let mut suffix = 1u32;
    while quarantine.exists() {
        quarantine = candidate(Some(suffix));
        suffix += 1;
    }
    fs::rename(path, &quarantine)?;
    Ok(quarantine)
}

/// Counterpart of `read_json_or_default` for durable read-modify-write
/// paths: a MISSING file still yields `T::default()` (first run), a
/// malformed file is moved aside as `*.corrupt-<ts>` so mutations continue
/// with defaults instead of being blocked forever, and a present file that
/// cannot be read is an error so the mutation fails rather than overwriting
/// state it could not see.
pub(crate) fn read_json_or_default_for_write<T>(path: &Path, label: &str) -> Result<T>
where
    T: DeserializeOwned + Default,
{
    match fs::read(path) {
        Ok(bytes) => match serde_json::from_slice(&bytes) {
            Ok(value) => Ok(value),
            Err(_) => {
                quarantine_corrupt_file(path)?;
                eprintln!("[{label}] failed to parse persisted state — quarantined corrupt copy");
                Ok(T::default())
            }
        },
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(T::default()),
        Err(error) => Err(DesktopError::Message(format!(
            "[{label}] failed to read {}: {error}",
            path.display()
        ))),
    }
}

fn ensure_private_parent(path: &Path) -> Result<&Path> {
    let parent = path.parent().ok_or_else(|| {
        DesktopError::Message(format!(
            "Could not resolve a parent directory for {}",
            path.display()
        ))
    })?;

    fs::create_dir_all(parent)?;
    if !parent.is_dir() {
        return Err(DesktopError::Message(format!(
            "Persistence parent is not a directory: {}",
            parent.display()
        )));
    }

    #[cfg(unix)]
    fs::set_permissions(parent, std::os::unix::fs::PermissionsExt::from_mode(0o700))?;

    Ok(parent)
}

fn create_temp_file(
    parent: &Path,
    temp_prefix: &str,
    user_private: bool,
) -> Result<(PathBuf, File)> {
    loop {
        let id = NEXT_TEMP_FILE_ID.fetch_add(1, Ordering::Relaxed);
        let temp_path = parent.join(format!("{temp_prefix}-{}-{id}", std::process::id()));
        let mut options = OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        if user_private {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        match options.open(&temp_path) {
            Ok(file) => return Ok((temp_path, file)),
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(error) => return Err(error.into()),
        }
    }
}

/// The mode a normally created file receives under the current umask. The
/// probe contains no sensitive bytes, so the chart temp file itself can stay
/// private until its final mode is applied.
#[cfg(unix)]
fn ordinary_creation_mode(parent: &Path) -> Result<u32> {
    use std::os::unix::fs::PermissionsExt;

    let (probe_path, probe_file) = create_temp_file(parent, ".dtxmode", false)?;
    let result = (|| -> Result<u32> {
        let mode = probe_file.metadata()?.permissions().mode() & 0o7777;
        drop(probe_file);
        fs::remove_file(&probe_path)?;
        Ok(mode)
    })();
    if result.is_err() {
        let _ = fs::remove_file(&probe_path);
    }
    result
}

#[cfg(unix)]
fn replace_file(temp_path: &Path, path: &Path, parent: &Path) -> Result<()> {
    fs::rename(temp_path, path)?;
    if let Ok(directory) = File::open(parent) {
        let _ = directory.sync_all();
    }
    Ok(())
}

#[cfg(windows)]
fn replace_file(temp_path: &Path, path: &Path, _parent: &Path) -> Result<()> {
    use std::iter::once;
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::{
        MoveFileExW, MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH,
    };

    let temp_wide: Vec<u16> = temp_path.as_os_str().encode_wide().chain(once(0)).collect();
    let path_wide: Vec<u16> = path.as_os_str().encode_wide().chain(once(0)).collect();
    let replaced = unsafe {
        MoveFileExW(
            temp_wide.as_ptr(),
            path_wide.as_ptr(),
            MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
        )
    };
    if replaced == 0 {
        return Err(std::io::Error::last_os_error().into());
    }
    Ok(())
}

#[cfg(not(any(unix, windows)))]
fn replace_file(temp_path: &Path, path: &Path, _parent: &Path) -> Result<()> {
    fs::rename(temp_path, path)?;
    Ok(())
}

pub(crate) fn write_json_atomic<T>(path: &Path, value: &T) -> Result<()>
where
    T: Serialize,
{
    let parent = ensure_private_parent(path)?;
    let file_name = path
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or_else(|| {
            DesktopError::Message(format!(
                "Could not resolve a file name for {}",
                path.display()
            ))
        })?;
    let json = serde_json::to_vec_pretty(value)?;
    let (temp_path, mut temp_file) = create_temp_file(parent, &format!(".{file_name}.tmp"), true)?;
    let write_result = (|| -> Result<()> {
        temp_file.write_all(&json)?;
        temp_file.flush()?;
        temp_file.sync_all()?;
        Ok(())
    })();
    drop(temp_file);
    let result = write_result.and_then(|()| replace_file(&temp_path, path, parent));

    if result.is_err() {
        let _ = fs::remove_file(&temp_path);
    }
    result
}

/// Atomically replaces a file's bytes: temp file + fsync + rename, reusing
/// only the file replacement step of `write_json_atomic`. The temp file is
/// created user-private (0600) so chart bytes are not readable mid-write;
/// before the rename it receives the replaced file's permission mode (a
/// private 0600 chart stays private), or, if the original vanished
/// mid-flight, the ordinary umask-respecting creation mode.
/// The parent directory must already exist.
pub(crate) fn write_bytes_atomic(path: &Path, bytes: &[u8]) -> Result<()> {
    let parent = path.parent().ok_or_else(|| {
        DesktopError::Message(format!(
            "Could not resolve a parent directory for {}",
            path.display()
        ))
    })?;
    let (temp_path, mut temp_file) = create_temp_file(parent, ".dtxtmp", true)?;
    let write_result = (|| -> Result<()> {
        temp_file.write_all(bytes)?;
        temp_file.flush()?;
        temp_file.sync_all()?;
        // The replacement keeps the mode of the file it replaces. If that
        // file vanished mid-flight, apply the ordinary umask-respecting
        // creation mode before the bytes become visible at the chart path.
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = match replacement_mode(path)? {
                Some(mode) => mode,
                None => ordinary_creation_mode(parent)?,
            };
            temp_file.set_permissions(PermissionsExt::from_mode(mode & 0o7777))?;
        }
        Ok(())
    })();
    drop(temp_file);
    let result = write_result.and_then(|()| replace_file(&temp_path, path, parent));

    if result.is_err() {
        let _ = fs::remove_file(&temp_path);
    }
    result
}

/// The permission mode a replacement keeps: the mode of the file at `path`,
/// or `None` when it vanished mid-flight (the caller then applies ordinary
/// creation permissions). Any other metadata error is propagated — it must
/// not be silently treated as "the file is gone".
#[cfg(unix)]
fn replacement_mode(path: &Path) -> std::io::Result<Option<u32>> {
    use std::os::unix::fs::PermissionsExt;
    match fs::symlink_metadata(path) {
        Ok(metadata) => Ok(Some(metadata.permissions().mode())),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

pub(crate) fn lock_unpoisoned(lock: &'static OnceLock<Mutex<()>>) -> MutexGuard<'static, ()> {
    lock.get_or_init(|| Mutex::new(()))
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

// Shared test support for tests that mutate DTX_E2E_DATA_DIR. The env var is
// process-global, so a private per-module lock does not protect a concurrent
// test in another module; both workspace_tests and native_persistence_tests
// serialize through this single lock and restore the env on drop.
#[cfg(test)]
pub(crate) fn native_persistence_env_lock() -> &'static Mutex<()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
}

#[cfg(test)]
pub(crate) struct NativePersistenceEnvGuard {
    saved: Option<std::ffi::OsString>,
}

#[cfg(test)]
impl NativePersistenceEnvGuard {
    pub(crate) fn replace(value: &std::path::Path) -> Self {
        let saved = std::env::var_os("DTX_E2E_DATA_DIR");
        std::env::set_var("DTX_E2E_DATA_DIR", value);
        Self { saved }
    }
}

#[cfg(test)]
impl Drop for NativePersistenceEnvGuard {
    fn drop(&mut self) {
        match self.saved.take() {
            Some(value) => std::env::set_var("DTX_E2E_DATA_DIR", value),
            None => std::env::remove_var("DTX_E2E_DATA_DIR"),
        }
    }
}

#[cfg(test)]
#[path = "tests/native_persistence_tests.rs"]
mod tests;
