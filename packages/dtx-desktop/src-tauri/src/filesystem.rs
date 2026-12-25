use crate::error::{DesktopError, Result};
use crate::models::{
    DialogResult, FileEntry, ListFilesResult, ListedFile, PathExistsResult, ReadFileResult,
    SuccessResult, TreeNode, WriteFileResult,
};
use crate::workspace::WorkspaceRootState;
use encoding_rs::{Encoding, SHIFT_JIS, UTF_16BE, UTF_16LE, UTF_8};
use serde_json::json;
use std::io::ErrorKind;
use std::path::{Component, Path, PathBuf};
use tauri::{AppHandle, Manager, State};
use tauri_plugin_dialog::{DialogExt, FilePath};
use tauri_plugin_opener::OpenerExt;
use time::format_description::well_known::Rfc3339;
use time::OffsetDateTime;
use tokio::fs;
use tokio::io::AsyncWriteExt;

const TEXT_FILE_SIZE_LIMIT: u64 = 1024 * 1024;
const AUDIO_FILE_SIZE_LIMIT: u64 = 10 * 1024 * 1024;

const ALLOWED_EXTENSIONS: &[&str] = &["dtx", "def", "xa", "ogg", "wav", "mp3"];
const AUDIO_EXTENSIONS: &[&str] = &["xa", "ogg", "wav", "mp3"];
static DEF_DECODING_PRIORITY: [&Encoding; 4] = [UTF_16LE, UTF_16BE, UTF_8, SHIFT_JIS];

#[tauri::command]
/// Opens the generic folder chooser used by Export Settings. Selecting a
/// folder here does not establish or change the trusted workspace root; that
/// responsibility belongs to `workspace::select_workspace_folder`.
pub async fn select_folder(app: AppHandle) -> Result<DialogResult> {
    let (sender, receiver) = tokio::sync::oneshot::channel();
    app.dialog().file().pick_folder(move |folder_path| {
        let _ = sender.send(folder_path);
    });

    let folder_path = receiver
        .await
        .map_err(|error| DesktopError::Message(error.to_string()))?;
    let file_paths = match folder_path {
        Some(path) => vec![file_path_to_string(path)?],
        None => Vec::new(),
    };

    Ok(DialogResult {
        canceled: file_paths.is_empty(),
        file_paths,
    })
}

#[tauri::command]
pub async fn select_dtxmania_db(app: AppHandle) -> Result<DialogResult> {
    let (sender, receiver) = tokio::sync::oneshot::channel();
    app.dialog()
        .file()
        .add_filter("DTXMania database", &["db"])
        .pick_file(move |file_path| {
            let _ = sender.send(file_path);
        });

    let picked = receiver
        .await
        .map_err(|error| DesktopError::Message(error.to_string()))?;
    let file_paths = match picked {
        Some(path) => vec![file_path_to_string(path)?],
        None => Vec::new(),
    };

    // Record the dialog-selected path so `parse_dtxmania_scores` accepts it.
    // Without this, only the default DTXMania OS data-dir path is allowed.
    if let Some(path) = file_paths.first() {
        app.state::<crate::scores::DtxmaniaDbState>()
            .set(std::path::PathBuf::from(path));
    }

    Ok(DialogResult {
        canceled: file_paths.is_empty(),
        file_paths,
    })
}

#[tauri::command]
pub async fn path_exists(
    state: State<'_, WorkspaceRootState>,
    base_path: String,
    path_parts: Vec<String>,
) -> std::result::Result<PathExistsResult, String> {
    Ok(path_exists_with_workspace_state(&state, base_path, path_parts).await)
}

async fn path_exists_with_workspace_state(
    state: &WorkspaceRootState,
    base_path: String,
    path_parts: Vec<String>,
) -> PathExistsResult {
    let workspace_root = match state.current() {
        Ok(root) => root.to_string_lossy().into_owned(),
        Err(error) => {
            return PathExistsResult {
                exists: false,
                error: Some(error.to_string()),
            }
        }
    };
    let full_path = join_path_parts(base_path, path_parts);
    // Route through the canonical containment primitive so a compromised
    // renderer can't use path_exists as an info-disclosure oracle to probe
    // arbitrary paths outside the workspace. A missing target (or root)
    // canonicalizes to NotFound, which maps to the existing "not-found" token
    // the renderer already matches on; containment failures surface their own
    // message so the renderer can distinguish "missing" from "forbidden".
    let full_path_string = full_path.to_string_lossy().into_owned();
    match canonicalize_within_workspace(&full_path_string, Some(&workspace_root)).await {
        Ok(_) => PathExistsResult {
            exists: true,
            error: None,
        },
        Err(DesktopError::Io(error)) if error.kind() == ErrorKind::NotFound => PathExistsResult {
            exists: false,
            error: Some("not-found".to_string()),
        },
        Err(error) => PathExistsResult {
            exists: false,
            error: Some(error.to_string()),
        },
    }
}

#[tauri::command]
pub async fn list_directories(
    state: State<'_, WorkspaceRootState>,
    dir_path: String,
) -> Result<Vec<String>> {
    list_directories_with_workspace_state(&state, dir_path).await
}

async fn list_directories_with_workspace_state(
    state: &WorkspaceRootState,
    dir_path: String,
) -> Result<Vec<String>> {
    let workspace_root = state.current()?.to_string_lossy().into_owned();
    let canonical = canonicalize_within_workspace(&dir_path, Some(&workspace_root)).await?;
    let mut directories = Vec::new();
    let mut entries = fs::read_dir(&canonical).await?;

    while let Some(entry) = entries.next_entry().await? {
        if entry.file_type().await?.is_dir() {
            directories.push(file_name_to_string(entry.file_name()));
        }
    }

    directories.sort();
    Ok(directories)
}

#[tauri::command]
pub async fn list_directory(
    state: State<'_, WorkspaceRootState>,
    dir_path: String,
) -> Result<serde_json::Value> {
    list_directory_with_workspace_state(&state, dir_path).await
}

async fn list_directory_with_workspace_state(
    state: &WorkspaceRootState,
    dir_path: String,
) -> Result<serde_json::Value> {
    let workspace_root = match state.current() {
        Ok(root) => root.to_string_lossy().into_owned(),
        Err(error) => return Ok(list_error_value(error)),
    };
    let canonical = match canonicalize_within_workspace(&dir_path, Some(&workspace_root)).await {
        Ok(path) => path,
        Err(error) => return Ok(list_error_value(error)),
    };
    match list_directory_entries(&canonical).await {
        Ok(files) => Ok(json!({ "files": files, "error": null })),
        Err(error) => Ok(list_error_value(error)),
    }
}

#[tauri::command]
pub async fn list_files(
    state: State<'_, WorkspaceRootState>,
    dir_path: String,
) -> Result<ListFilesResult> {
    list_files_with_workspace_state(&state, dir_path).await
}

async fn list_files_with_workspace_state(
    state: &WorkspaceRootState,
    dir_path: String,
) -> Result<ListFilesResult> {
    let workspace_root = match state.current() {
        Ok(root) => root.to_string_lossy().into_owned(),
        Err(error) => {
            return Ok(ListFilesResult {
                files: vec![],
                error: Some(error.to_string()),
            })
        }
    };
    let canonical = match canonicalize_within_workspace(&dir_path, Some(&workspace_root)).await {
        Ok(path) => path,
        Err(error) => {
            return Ok(ListFilesResult {
                files: vec![],
                error: Some(error.to_string()),
            })
        }
    };
    match list_file_entries(&canonical).await {
        Ok(files) => Ok(ListFilesResult { files, error: None }),
        Err(error) => Ok(ListFilesResult {
            files: vec![],
            error: Some(error.to_string()),
        }),
    }
}

#[tauri::command]
pub async fn write_file(
    state: State<'_, WorkspaceRootState>,
    file_path: String,
    content: Vec<u8>,
    allow_replace: bool,
) -> Result<WriteFileResult> {
    write_file_with_workspace_state(&state, file_path, content, allow_replace).await
}

pub(crate) async fn write_file_with_workspace_state(
    state: &WorkspaceRootState,
    file_path: String,
    content: Vec<u8>,
    allow_replace: bool,
) -> Result<WriteFileResult> {
    let workspace_root = state.current()?.to_string_lossy().into_owned();
    write_file_path(
        Path::new(&file_path),
        Path::new(&workspace_root),
        &content,
        allow_replace,
    )
    .await
}

/// Writes chart or sound bytes into the open workspace. The caller says
/// whether an existing file may be replaced: yes for charts (replaced
/// atomically), no for sounds — an existing sound comes back as its own
/// result variant so the renderer can try another name. Every refusal
/// (containment, file type, size) happens before anything on disk is touched,
/// and size is checked on the encoded bytes about to be written.
async fn write_file_path(
    file_path: &Path,
    workspace_root: &Path,
    content: &[u8],
    allow_replace: bool,
) -> Result<WriteFileResult> {
    // The containment resolution below rebuilds a missing tail under a
    // canonical ancestor; a `..` component would make that reconstruction
    // unreliable, and the renderer never sends one.
    if file_path
        .components()
        .any(|component| component == Component::ParentDir)
    {
        return Err(DesktopError::Message(
            "Path is outside the workspace".to_string(),
        ));
    }

    let canonical_root = fs::canonicalize(workspace_root).await?;
    // A symlink at the final path component is refused before resolution
    // canonicalizes it away — dangling or pointing inside the workspace
    // alike; a link to elsewhere must never be followed. Links deeper in
    // the path are already refused by the resolution below.
    if let Ok(metadata) = fs::symlink_metadata(file_path).await {
        if metadata.file_type().is_symlink() {
            return Err(DesktopError::Message(
                "Path is outside the workspace".to_string(),
            ));
        }
    }
    let target = resolve_writable_path(file_path, &canonical_root).await?;

    let extension = normalized_extension(&target);
    let is_chart = extension == "dtx";
    let is_sound = AUDIO_EXTENSIONS.contains(&extension.as_str());
    if !is_chart && !is_sound {
        return Err(DesktopError::Message("File type not allowed".to_string()));
    }
    let size_limit = if is_chart {
        TEXT_FILE_SIZE_LIMIT
    } else {
        AUDIO_FILE_SIZE_LIMIT
    };
    if content.len() as u64 > size_limit {
        return Err(DesktopError::Message("File too large".to_string()));
    }

    let parent = target
        .parent()
        .ok_or_else(|| DesktopError::Message("Invalid file path".to_string()))?;
    // The renderer owns song-folder semantics (R20′): it checks the song
    // folder itself before saving, so the write only guarantees that the
    // target's parent exists (the missing #PATH_WAV case, nested or not)
    // under the containment resolution above.
    fs::create_dir_all(parent).await?;

    // Exclusive create first: an existing entry at the target is never
    // followed or truncated, and an entry created in the race window after
    // this open still lands in the AlreadyExists branch below.
    match fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&target)
        .await
    {
        Ok(mut new_file) => {
            // The result must mean the bytes are on the device: flush pushes
            // the write buffer out, sync_all waits for the fsync, matching
            // write_bytes_atomic. Any failure removes the partial file — a
            // chart that reports success while the final write failed (or a
            // truncated file left on disk) would look saved while it is not.
            let written = async {
                new_file.write_all(content).await?;
                new_file.flush().await?;
                new_file.sync_all().await?;
                Ok::<(), DesktopError>(())
            }
            .await;
            if let Err(error) = written {
                let _ = fs::remove_file(&target).await;
                return Err(error);
            }
            Ok(WriteFileResult::Written)
        }
        Err(error) if error.kind() == ErrorKind::AlreadyExists => {
            // Any symlink at the final component is refused, dangling or
            // pointing inside the workspace alike: a link to elsewhere must
            // never be followed or replaced.
            if fs::symlink_metadata(&target)
                .await?
                .file_type()
                .is_symlink()
            {
                return Err(DesktopError::Message(
                    "Path is outside the workspace".to_string(),
                ));
            }
            if !allow_replace {
                return Ok(WriteFileResult::AlreadyExists);
            }
            // Only charts may replace an existing entry: sounds are copied
            // with exclusive creates (the caller's content comparison decides
            // reuse vs a free name), so a sound write must never overwrite an
            // existing sample in place.
            if is_sound {
                return Err(DesktopError::Message(
                    "Replacing an existing sound file is not allowed".to_string(),
                ));
            }
            // write_bytes_atomic renames over the path, replacing the entry
            // itself; it does not follow a symlink swapped in after the
            // check above.
            crate::native_persistence::write_bytes_atomic(&target, content)?;
            Ok(WriteFileResult::Written)
        }
        Err(error) => Err(error.into()),
    }
}

/// Resolves `file_path` to the path to write. Only the ANCESTORS are
/// canonicalized; the final component is appended verbatim and never
/// resolved, so a symlink at the target can neither point the write outside
/// the workspace (the parent is canonical and contained, and neither the
/// exclusive create nor the atomic rename follows a final symlink) nor
/// redirect it onto another in-workspace file. Refuses any target outside
/// `canonical_root`.
async fn resolve_writable_path(file_path: &Path, canonical_root: &Path) -> Result<PathBuf> {
    let final_name = file_path
        .file_name()
        .ok_or_else(|| DesktopError::Message("Invalid file path".to_string()))?;
    let mut missing_tail: Vec<std::ffi::OsString> = Vec::new();
    let mut current = file_path
        .parent()
        .map(Path::to_path_buf)
        .unwrap_or_default();
    let canonical_ancestor = loop {
        match fs::canonicalize(&current).await {
            Ok(canonical) => break canonical,
            Err(error) if error.kind() == ErrorKind::NotFound => {
                let Some(parent) = current.parent() else {
                    return Err(DesktopError::Io(std::io::Error::from(ErrorKind::NotFound)));
                };
                if parent == current {
                    return Err(DesktopError::Io(std::io::Error::from(ErrorKind::NotFound)));
                }
                let Some(name) = current.file_name() else {
                    return Err(DesktopError::Message("Invalid file path".to_string()));
                };
                missing_tail.push(name.to_os_string());
                current = parent.to_path_buf();
            }
            Err(error) => return Err(error.into()),
        }
    };
    let mut resolved = canonical_ancestor;
    while let Some(component) = missing_tail.pop() {
        resolved.push(component);
    }
    resolved.push(final_name);
    // Accepted limit: a directory swapped for a symlink AFTER validation by a process that already has write access to the workspace is followed by the std path-based file operations; closing that needs descriptor-relative opens (openat2/RESOLVE_BENEATH or cap-std) — separate ticket.
    if !resolved.starts_with(canonical_root) {
        return Err(DesktopError::Message(
            "Path is outside the workspace".to_string(),
        ));
    }
    Ok(simplify_canonical_path(resolved))
}

/// Canonicalizes `target_path` and confirms it lives inside `workspace_root`.
/// A missing workspace root is rejected outright: every canonical path
/// starts_with its own parent, so falling back to the target's parent would
/// make the containment check meaningless (mirrors `read_file_path_inner`).
///
/// This is the single canonical primitive for workspace containment — new
/// file-access commands should call it (or accept a workspace root and route
/// through it) instead of hand-writing `.starts_with` checks, so the symlink-
/// safe invariant lives in exactly one tested place.
///
/// Non-existent targets are checked against the nearest existing ancestor's
/// canonical path so a caller can't use the result as a filesystem oracle
/// (otherwise `path_exists("/etc/passwd")` vs `path_exists("/etc/no-such")`
/// would distinguish "exists outside the workspace" from "missing"). Ancestors
/// inside the workspace still surface `NotFound` so legitimate missing-file
/// probes report "not found" rather than falsely reporting existence.
/// Strips the Windows verbatim path prefix (`\\?\` or `\\?\UNC\`) returned by
/// `fs::canonicalize` when the resulting Win32 path stays below `MAX_PATH`, so
/// IPC paths exposed to the renderer behave like normal Windows paths (allowing
/// `/` separators and `..` normalization). The prefix is kept when a path
/// component needs it to preserve its identity (trailing periods/spaces, DOS
/// device names): without `\\?\`, Win32 normalization would retarget the path
/// (`song.` resolves to `song`, `NUL` resolves to the device). Leaves
/// non-Windows paths untouched.
pub(crate) fn simplify_canonical_path(path: PathBuf) -> PathBuf {
    #[cfg(windows)]
    {
        if let Some(raw) = path.to_str() {
            return PathBuf::from(strip_windows_verbatim_prefix(raw));
        }
    }
    path
}

#[cfg(any(windows, test))]
fn strip_windows_verbatim_prefix(raw: &str) -> String {
    if let Some(unc_tail) = raw.strip_prefix(r"\\?\UNC\") {
        let simplified = format!(r"\\{unc_tail}");
        if simplified.len() < 260 && !requires_windows_verbatim_prefix(unc_tail) {
            return simplified;
        }
        return raw.to_string();
    }
    if let Some(drive_tail) = raw.strip_prefix(r"\\?\") {
        let bytes = drive_tail.as_bytes();
        if bytes.len() >= 3
            && bytes[0].is_ascii_alphabetic()
            && bytes[1] == b':'
            && bytes[2] == b'\\'
            && drive_tail.len() < 260
            && !requires_windows_verbatim_prefix(&drive_tail[3..])
        {
            return drive_tail.to_string();
        }
    }
    raw.to_string()
}

/// Returns true when a path tail (after the drive/`UNC\server` portion)
/// contains a component that Win32 would normalize away: trailing periods or
/// spaces are stripped, and legacy DOS device names redirect to the device
/// rather than the directory entry, so only the verbatim form preserves the
/// canonical path's identity.
#[cfg(any(windows, test))]
fn requires_windows_verbatim_prefix(tail: &str) -> bool {
    tail.split('\\').any(|component| {
        if component.ends_with('.') || component.ends_with(' ') {
            return true;
        }
        let stem = component.split('.').next().unwrap_or(component);
        matches!(
            stem.to_ascii_uppercase().as_str(),
            "CON"
                | "PRN"
                | "AUX"
                | "NUL"
                | "COM1"
                | "COM2"
                | "COM3"
                | "COM4"
                | "COM5"
                | "COM6"
                | "COM7"
                | "COM8"
                | "COM9"
                | "LPT1"
                | "LPT2"
                | "LPT3"
                | "LPT4"
                | "LPT5"
                | "LPT6"
                | "LPT7"
                | "LPT8"
                | "LPT9"
        )
    })
}

pub(crate) fn canonicalize_path_sync(path: &Path) -> std::io::Result<PathBuf> {
    std::fs::canonicalize(path).map(simplify_canonical_path)
}

pub(crate) async fn canonicalize_within_workspace(
    target_path: &str,
    workspace_root: Option<&str>,
) -> Result<PathBuf> {
    // Treat a missing OR empty/whitespace-only root as absent: the renderer
    // passes `String($workspaceStore?.path ?? '')` (empty when no workspace is
    // selected), and canonicalizing "" yields an opaque I/O error instead of
    // the actionable "workspace root is required" message.
    let root = workspace_root
        .filter(|root| !root.trim().is_empty())
        .ok_or_else(|| DesktopError::Message("A workspace root is required".to_string()))?;
    let canonical_root = fs::canonicalize(root).await?;
    let canonical_target = match fs::canonicalize(target_path).await {
        Ok(path) => path,
        Err(error) if error.kind() == ErrorKind::NotFound => {
            // Target doesn't exist. Resolve the nearest existing ancestor so
            // we can still enforce containment without leaking whether the
            // missing path would have lived outside the workspace.
            let canonical_ancestor = canonicalize_existing_ancestor(target_path).await?;
            if !canonical_ancestor.starts_with(&canonical_root) {
                return Err(DesktopError::Message(
                    "Path is outside the workspace".to_string(),
                ));
            }
            // Containment passed for the ancestor — surface NotFound for the
            // (missing) target itself so callers like `path_exists` report
            // "not found" instead of treating a missing path as present.
            return Err(DesktopError::Io(std::io::Error::from(ErrorKind::NotFound)));
        }
        Err(error) => return Err(error.into()),
    };
    if !canonical_target.starts_with(&canonical_root) {
        return Err(DesktopError::Message(
            "Path is outside the workspace".to_string(),
        ));
    }
    Ok(simplify_canonical_path(canonical_target))
}

/// Walks up `target_path` until it finds an existing ancestor, then returns
/// that ancestor's canonical path (symlinks resolved). Used by
/// `canonicalize_within_workspace` to evaluate containment for not-yet-existing
/// paths without revealing whether the missing path is inside or outside the
/// workspace. Surfaces `NotFound` if no ancestor exists at all.
async fn canonicalize_existing_ancestor(target_path: &str) -> Result<PathBuf> {
    let mut current = PathBuf::from(target_path);
    loop {
        match fs::canonicalize(&current).await {
            Ok(canonical) => return Ok(canonical),
            Err(error) if error.kind() == ErrorKind::NotFound => {
                let Some(parent) = current.parent().map(Path::to_path_buf) else {
                    return Err(DesktopError::Io(std::io::Error::from(ErrorKind::NotFound)));
                };
                if parent == current {
                    return Err(DesktopError::Io(std::io::Error::from(ErrorKind::NotFound)));
                }
                current = parent;
            }
            Err(error) => return Err(error.into()),
        }
    }
}

async fn list_directory_entries(dir_path: &Path) -> Result<Vec<FileEntry>> {
    let mut files = Vec::new();
    let mut entries = fs::read_dir(dir_path).await?;

    while let Some(entry) = entries.next_entry().await? {
        let file_type = entry.file_type().await?;
        files.push(FileEntry {
            name: file_name_to_string(entry.file_name()),
            path: entry.path().to_string_lossy().into_owned(),
            entry_type: if file_type.is_dir() {
                "directory".to_string()
            } else if file_type.is_symlink() {
                "symlink".to_string()
            } else {
                "file".to_string()
            },
        });
    }

    files.sort_by(|a, b| a.name.cmp(&b.name));
    Ok(files)
}

async fn list_file_entries(dir_path: &Path) -> Result<Vec<ListedFile>> {
    let mut files = Vec::new();
    let mut entries = fs::read_dir(dir_path).await?;

    while let Some(entry) = entries.next_entry().await? {
        if !entry.file_type().await?.is_file() {
            continue;
        }

        let metadata = entry.metadata().await?;
        let file_path = entry.path();
        files.push(ListedFile {
            file_name: file_name_to_string(entry.file_name()),
            size: metadata.len(),
            last_modified: format_modified_time(&metadata)?,
            key: file_path.to_string_lossy().into_owned(),
        });
    }

    files.sort_by(|a, b| a.file_name.cmp(&b.file_name));
    Ok(files)
}

#[tauri::command]
pub async fn read_file(
    state: State<'_, WorkspaceRootState>,
    file_path: String,
) -> std::result::Result<ReadFileResult, String> {
    Ok(read_file_with_workspace_state(&state, file_path).await)
}

async fn read_file_with_workspace_state(
    state: &WorkspaceRootState,
    file_path: String,
) -> ReadFileResult {
    match state.current() {
        Ok(root) => read_file_path(Path::new(&file_path), Some(&root)).await,
        Err(error) => ReadFileResult::Error {
            error: error.to_string(),
        },
    }
}

pub async fn read_file_path(file_path: &Path, workspace_root: Option<&Path>) -> ReadFileResult {
    match read_file_path_inner(file_path, workspace_root).await {
        Ok(result) => result,
        Err(error) => ReadFileResult::Error {
            error: error.to_string(),
        },
    }
}

#[tauri::command]
pub async fn load_tree_structure(
    state: State<'_, WorkspaceRootState>,
    base_path: String,
    path_parts: Vec<String>,
) -> Result<Vec<TreeNode>> {
    load_tree_structure_with_workspace_state(&state, base_path, path_parts).await
}

async fn load_tree_structure_with_workspace_state(
    state: &WorkspaceRootState,
    base_path: String,
    path_parts: Vec<String>,
) -> Result<Vec<TreeNode>> {
    let workspace_root = state.current()?.to_string_lossy().into_owned();
    let full_path = join_path_parts(base_path, path_parts);
    // Enforce workspace containment at the IPC boundary so a compromised
    // renderer can't enumerate arbitrary directory structures or read SET.def
    // titles outside the workspace. The inner helper still accepts a
    // canonicalized path for internal reuse and tests.
    let full_path_string = full_path.to_string_lossy().into_owned();
    let canonical = canonicalize_within_workspace(&full_path_string, Some(&workspace_root)).await?;
    load_tree_structure_path(&canonical).await
}

pub async fn load_tree_structure_path(dir_path: &Path) -> Result<Vec<TreeNode>> {
    let mut nodes = Vec::new();
    let mut entries = fs::read_dir(dir_path).await?;

    while let Some(entry) = entries.next_entry().await? {
        if !entry.file_type().await?.is_dir() {
            continue;
        }

        let name = file_name_to_string(entry.file_name());
        let full_path = entry.path();
        let folder_info = inspect_tree_folder(&full_path).await;
        let should_include = name.starts_with("DTXFiles.") || folder_info.contains_dtx_files;

        if !should_include {
            continue;
        }

        nodes.push(TreeNode {
            name,
            path: full_path.to_string_lossy().into_owned(),
            is_expanded: false,
            is_loading: false,
            children: Vec::new(),
            has_children: if folder_info.contains_dtx_files {
                false
            } else {
                folder_info.has_children
            },
            contains_dtx_files: folder_info.contains_dtx_files,
            song_title: folder_info.song_title,
        });
    }

    nodes.sort_by(|a, b| a.name.cmp(&b.name));
    Ok(nodes)
}

#[tauri::command]
pub async fn open_folder(app: AppHandle, folder_path: String) -> Result<SuccessResult> {
    app.opener()
        .open_path(folder_path, None::<String>)
        .map_err(|error| DesktopError::Message(error.to_string()))?;

    Ok(SuccessResult {
        success: true,
        error: None,
    })
}

/// Returns the user's OS-native Downloads directory (e.g.
/// `/Users/alice/Downloads` on macOS, `C:\Users\Alice\Downloads` on Windows).
/// Used by the renderer as the default export directory. Resolved in Rust so
/// the webview never needs to read env vars or expand `~` itself.
///
/// Returns `null` when the OS reports no Downloads directory (rare; usually
/// means a missing `$HOME`/`%USERPROFILE%` or a broken xdg config on Linux).
#[tauri::command]
pub async fn get_default_downloads_dir() -> Result<Option<String>> {
    Ok(default_downloads_dir())
}

/// Pure helper extracted from `get_default_downloads_dir` so the path
/// resolution can be unit-tested without spinning up a Tauri command.
pub fn default_downloads_dir() -> Option<String> {
    dirs::download_dir().and_then(|path| path.to_str().map(|s| s.to_string()))
}

async fn read_file_path_inner(
    file_path: &Path,
    workspace_root: Option<&Path>,
) -> Result<ReadFileResult> {
    let canonical_file_path = fs::canonicalize(file_path).await?;
    let allowed_root = match workspace_root {
        Some(root) => fs::canonicalize(root).await?,
        // A missing workspace root must not fall back to the file's own parent:
        // every canonical path starts_with its own parent, so that would make
        // the containment check below meaningless and allow reading any file.
        None => {
            return Err(DesktopError::Message(
                "A workspace root is required to read files".to_string(),
            ));
        }
    };

    if !canonical_file_path.starts_with(&allowed_root) {
        return Ok(ReadFileResult::Error {
            error: "Path is outside the workspace".to_string(),
        });
    }

    let extension = normalized_extension(&canonical_file_path);
    if !ALLOWED_EXTENSIONS.contains(&extension.as_str()) {
        return Ok(ReadFileResult::Error {
            error: "File type not allowed".to_string(),
        });
    }

    let is_audio_file = AUDIO_EXTENSIONS.contains(&extension.as_str());
    let max_file_size = if is_audio_file {
        AUDIO_FILE_SIZE_LIMIT
    } else {
        TEXT_FILE_SIZE_LIMIT
    };

    let metadata = fs::metadata(&canonical_file_path).await?;
    if metadata.len() > max_file_size {
        return Ok(ReadFileResult::Error {
            error: "File too large".to_string(),
        });
    }

    let content = fs::read(&canonical_file_path).await?;

    if is_audio_file || extension == "dtx" {
        // Charts and sounds both go back as raw bytes. The renderer decodes
        // every .dtx through the shared chart reader (`readChartText`), which
        // owns BOM, strict UTF-8 and Shift-JIS order, so native decoding would
        // only sit in front of it and could disagree.
        return Ok(ReadFileResult::Binary { content });
    }

    Ok(ReadFileResult::Text {
        content: decode_text_content(&content),
    })
}

#[derive(Default)]
struct TreeFolderInfo {
    has_children: bool,
    contains_dtx_files: bool,
    song_title: Option<String>,
}

async fn inspect_tree_folder(folder_path: &Path) -> TreeFolderInfo {
    let mut info = TreeFolderInfo::default();
    let mut set_def_path: Option<PathBuf> = None;
    let mut entries = match fs::read_dir(folder_path).await {
        Ok(entries) => entries,
        // Log the failure (typically permission denied) so a real song folder
        // doesn't silently look empty/non-DTX and drop out of the tree. We
        // still return an empty info — the folder is unreadable, not absent.
        Err(error) => {
            eprintln!("[fs] inspect_tree_folder: read_dir {folder_path:?} failed: {error}");
            return info;
        }
    };

    loop {
        let entry = match entries.next_entry().await {
            Ok(Some(entry)) => entry,
            // Natural end of iteration.
            Ok(None) => break,
            // Log iteration failures (e.g. a transient I/O error mid-directory)
            // and stop rather than silently treating the rest of the folder as
            // absent. Matches the read_dir error handling above; we still
            // return whatever info we have gathered so far.
            Err(error) => {
                eprintln!("[fs] inspect_tree_folder: next_entry {folder_path:?} failed: {error}");
                break;
            }
        };
        let file_type = match entry.file_type().await {
            Ok(file_type) => file_type,
            // Log per-entry failures (e.g. a stale symlink, permission error)
            // and skip the entry rather than treating the whole folder empty.
            Err(error) => {
                eprintln!(
                    "[fs] inspect_tree_folder: file_type {:?} failed: {error}",
                    entry.path()
                );
                continue;
            }
        };
        let name = file_name_to_string(entry.file_name());

        if file_type.is_dir() {
            info.has_children = true;
            continue;
        }

        if !file_type.is_file() {
            continue;
        }

        if name.eq_ignore_ascii_case("SET.def") {
            set_def_path = Some(entry.path());
        }

        if name.to_lowercase().ends_with(".dtx") {
            info.contains_dtx_files = true;
        }
    }

    if info.contains_dtx_files {
        if let Some(path) = set_def_path {
            info.song_title = read_set_def_title(&path).await;
        }
    }

    info
}

async fn read_set_def_title(file_path: &Path) -> Option<String> {
    let content = match read_file_path(file_path, Some(file_path.parent()?)).await {
        ReadFileResult::Text { content } => content,
        _ => return None,
    };

    parse_title(&content)
}

fn parse_title(content: &str) -> Option<String> {
    for line in content.lines() {
        let trimmed = line.trim_start();
        let Some(title) = directive_value(trimmed, "#TITLE") else {
            continue;
        };

        let title = title.trim();
        if !title.is_empty() {
            return Some(title.to_string());
        }
    }

    None
}

/// Native text decoding is now only reached for .def files (.dtx returns raw
/// bytes and audio is never text), so the SET.def decoding priority applies.
fn decode_text_content(bytes: &[u8]) -> String {
    let bytes = strip_bom_bytes(bytes);

    for encoding in DEF_DECODING_PRIORITY {
        let content = decode_with_encoding(bytes, encoding);
        if validate_set_def_content(&content) && has_acceptable_null_ratio(&content) {
            return content;
        }
    }

    decode_with_encoding(bytes, UTF_8)
}

fn decode_with_encoding(bytes: &[u8], encoding: &'static Encoding) -> String {
    let (content, _, _) = encoding.decode(bytes);
    content.trim_start_matches('\u{feff}').to_string()
}

fn strip_bom_bytes(bytes: &[u8]) -> &[u8] {
    if bytes.starts_with(&[0xef, 0xbb, 0xbf]) {
        &bytes[3..]
    } else if bytes.starts_with(&[0xff, 0xfe]) || bytes.starts_with(&[0xfe, 0xff]) {
        &bytes[2..]
    } else {
        bytes
    }
}

fn validate_set_def_content(content: &str) -> bool {
    !content.is_empty()
        && content
            .lines()
            .any(|line| is_set_def_directive_line(line) || line.trim_start().starts_with('['))
}

fn is_set_def_directive_line(line: &str) -> bool {
    let trimmed = line.trim_start();
    if directive_value(trimmed, "#TITLE").is_some()
        || directive_value(trimmed, "#ARTIST").is_some()
        || directive_value(trimmed, "#BPM").is_some()
    {
        return true;
    }

    is_level_directive_line(trimmed)
}

fn is_level_directive_line(line: &str) -> bool {
    let uppercase = line.to_ascii_uppercase();
    let Some(after_level_prefix) = uppercase.strip_prefix("#L") else {
        return false;
    };

    let digit_count = after_level_prefix
        .chars()
        .take_while(|character| character.is_ascii_digit())
        .count();
    if digit_count == 0 {
        return false;
    }

    let after_level_number = &after_level_prefix[digit_count..];
    if let Some(rest) = after_level_number.strip_prefix("LABEL") {
        return is_directive_boundary(rest);
    }
    if let Some(rest) = after_level_number.strip_prefix("FILE") {
        return is_directive_boundary(rest);
    }

    false
}

fn directive_value<'a>(line: &'a str, directive: &str) -> Option<&'a str> {
    if line.len() < directive.len() {
        return None;
    }

    let prefix = line.get(..directive.len())?;
    let rest = line.get(directive.len()..)?;
    if !prefix.eq_ignore_ascii_case(directive) {
        return None;
    }

    if let Some(rest) = rest.strip_prefix(':') {
        return Some(rest);
    }

    let first_character = rest.chars().next()?;
    if first_character.is_whitespace() {
        return Some(&rest[first_character.len_utf8()..]);
    }

    None
}

fn is_directive_boundary(rest: &str) -> bool {
    rest.is_empty()
        || rest.starts_with(':')
        || rest
            .chars()
            .next()
            .is_some_and(|character| character.is_whitespace())
}

fn has_acceptable_null_ratio(content: &str) -> bool {
    let total_chars = content.chars().count();
    if total_chars == 0 {
        return false;
    }

    let null_chars = content
        .chars()
        .filter(|character| *character == '\0')
        .count();
    (null_chars as f64 / total_chars as f64) < 0.1
}

fn normalized_extension(path: &Path) -> String {
    path.extension()
        .and_then(|extension| extension.to_str())
        .unwrap_or_default()
        .to_lowercase()
}

fn join_path_parts(base_path: String, path_parts: Vec<String>) -> PathBuf {
    let mut full_path = PathBuf::from(base_path);
    for path_part in path_parts {
        full_path.push(path_part);
    }
    full_path
}

fn list_error_value(error: DesktopError) -> serde_json::Value {
    json!({ "files": [], "error": error.to_string() })
}

fn format_modified_time(metadata: &std::fs::Metadata) -> Result<String> {
    OffsetDateTime::from(metadata.modified()?)
        .format(&Rfc3339)
        .map_err(|error| DesktopError::Message(error.to_string()))
}

fn file_path_to_string(file_path: FilePath) -> Result<String> {
    let path = file_path
        .into_path()
        .map_err(|error| DesktopError::Message(error.to_string()))?;

    Ok(path.to_string_lossy().into_owned())
}

fn file_name_to_string(file_name: std::ffi::OsString) -> String {
    file_name.to_string_lossy().into_owned()
}

#[cfg(test)]
#[path = "tests/filesystem_tests.rs"]
mod tests;
