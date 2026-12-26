use super::*;
use crate::models::{ReadFileResult, WriteFileResult};
use crate::workspace::{test_support::managed_workspace_state, WorkspaceRootState};
use tempfile::tempdir;
use tokio::fs;

#[tokio::test]
async fn filesystem_command_wrappers_use_the_managed_workspace_root() {
    // A regression that replaces managed state with any IPC-supplied root makes
    // these wrappers fail once their caller no longer owns a trusted root.
    let root = tempdir().expect("workspace");
    let file = root.path().join("song.dtx");
    let song_dir = root.path().join("DTXFiles.Test");
    fs::write(&file, "#TITLE: Song").await.expect("song");
    fs::create_dir(&song_dir).await.expect("song directory");
    let state = managed_workspace_state(root.path());
    let root_path = root.path().to_string_lossy().into_owned();

    let exists =
        path_exists_with_workspace_state(&state, root_path.clone(), vec!["song.dtx".to_string()])
            .await;
    assert!(exists.exists);

    assert_eq!(
        list_directories_with_workspace_state(&state, root_path.clone())
            .await
            .expect("directories"),
        vec!["DTXFiles.Test"]
    );

    let directory = list_directory_with_workspace_state(&state, root_path.clone())
        .await
        .expect("directory envelope");
    assert_eq!(directory["error"], serde_json::Value::Null);

    let files = list_files_with_workspace_state(&state, root_path.clone())
        .await
        .expect("files envelope");
    assert_eq!(files.files.len(), 1);
    assert_eq!(files.files[0].file_name, "song.dtx");

    assert!(matches!(
        read_file_with_workspace_state(&state, file.to_string_lossy().into_owned()).await,
        ReadFileResult::Binary { .. }
    ));

    let tree = load_tree_structure_with_workspace_state(&state, root_path, vec![])
        .await
        .expect("tree");
    assert_eq!(tree.len(), 1);
    assert_eq!(tree[0].name, "DTXFiles.Test");
}

#[tokio::test]
async fn filesystem_command_wrappers_reject_an_empty_managed_workspace() {
    // This fails if a command falls back to a caller-controlled root, rather
    // than obtaining its root from WorkspaceRootState.
    let root = tempdir().expect("workspace");
    let file = root.path().join("song.dtx");
    fs::write(&file, "#TITLE: Song").await.expect("song");
    let state = WorkspaceRootState::default();
    let root_path = root.path().to_string_lossy().into_owned();

    let exists =
        path_exists_with_workspace_state(&state, root_path.clone(), vec!["song.dtx".to_string()])
            .await;
    assert!(!exists.exists);
    assert!(exists
        .error
        .as_deref()
        .is_some_and(|error| error.contains("workspace root is required")));

    for result in [
        list_directories_with_workspace_state(&state, root_path.clone())
            .await
            .map(|_| ()),
        load_tree_structure_with_workspace_state(&state, root_path.clone(), vec![])
            .await
            .map(|_| ()),
    ] {
        assert!(result
            .expect_err("missing workspace")
            .to_string()
            .contains("workspace root is required"));
    }

    for error in [
        list_directory_with_workspace_state(&state, root_path.clone())
            .await
            .expect("directory envelope")["error"]
            .as_str()
            .expect("directory error"),
        list_files_with_workspace_state(&state, root_path.clone())
            .await
            .expect("files envelope")
            .error
            .as_deref()
            .expect("files error"),
        serde_json::to_value(
            read_file_with_workspace_state(&state, file.to_string_lossy().into_owned()).await,
        )
        .expect("read envelope")["error"]
            .as_str()
            .expect("read error"),
    ] {
        assert!(error.contains("workspace root is required"));
    }
}

#[tokio::test]
async fn filesystem_command_wrappers_reject_outside_targets_from_managed_workspace() {
    // The equivalent raw IPC payload may still contain a stale workspaceRoot,
    // but these command wrappers have no caller-supplied root argument to use.
    let root = tempdir().expect("workspace");
    let outside = tempdir().expect("outside");
    let file = outside.path().join("secret.dtx");
    fs::write(&file, "#TITLE: Secret").await.expect("secret");
    let state = managed_workspace_state(root.path());
    let outside_path = outside.path().to_string_lossy().into_owned();

    let exists = path_exists_with_workspace_state(
        &state,
        outside_path.clone(),
        vec!["secret.dtx".to_string()],
    )
    .await;
    assert!(!exists.exists);
    assert!(exists
        .error
        .as_deref()
        .is_some_and(|error| error.contains("outside the workspace")));

    assert!(
        list_directories_with_workspace_state(&state, outside_path.clone())
            .await
            .expect_err("outside directories")
            .to_string()
            .contains("outside the workspace")
    );
    assert!(
        load_tree_structure_with_workspace_state(&state, outside_path.clone(), vec![])
            .await
            .expect_err("outside tree")
            .to_string()
            .contains("outside the workspace")
    );

    let directory = list_directory_with_workspace_state(&state, outside_path.clone())
        .await
        .expect("directory envelope");
    assert!(directory["error"]
        .as_str()
        .is_some_and(|error| error.contains("outside the workspace")));

    let files = list_files_with_workspace_state(&state, outside_path.clone())
        .await
        .expect("files envelope");
    assert!(files
        .error
        .as_deref()
        .is_some_and(|error| error.contains("outside the workspace")));

    let read = read_file_with_workspace_state(&state, file.to_string_lossy().into_owned()).await;
    assert!(matches!(read, ReadFileResult::Error { .. }));
}

#[tokio::test]
async fn read_file_rejects_path_outside_workspace() {
    let root = tempdir().expect("tempdir");
    let outside = tempdir().expect("outside");
    let file = outside.path().join("song.dtx");
    fs::write(&file, "#TITLE: Bad").await.expect("write");

    let result = read_file_path(&file, Some(root.path())).await;

    assert!(matches!(
        result,
        ReadFileResult::Error { ref error } if error == "Path is outside the workspace"
    ));
}

#[cfg(unix)]
#[tokio::test]
async fn read_file_rejects_symlink_escape() {
    use std::os::unix::fs::symlink;

    let root = tempdir().expect("root");
    let outside = tempdir().expect("outside");
    let secret = outside.path().join("secret.dtx");
    fs::write(&secret, "#TITLE: Secret").await.expect("write");

    // A symlink inside the workspace that resolves to a file outside.
    // canonicalize() follows the link, so starts_with(&root) must fail.
    let link = root.path().join("escape.dtx");
    symlink(&secret, &link).expect("symlink");

    let result = read_file_path(&link, Some(root.path())).await;

    assert!(matches!(
        result,
        ReadFileResult::Error { ref error } if error == "Path is outside the workspace"
    ));
}

#[cfg(unix)]
#[tokio::test]
async fn list_files_rejects_symlink_escape() {
    use std::os::unix::fs::symlink;

    let root = tempdir().expect("root");
    let outside = tempdir().expect("outside");
    fs::write(outside.path().join("leak.txt"), "secret")
        .await
        .expect("write");

    // A symlink directory inside the workspace pointing outside.
    let link = root.path().join("escape_dir");
    symlink(outside.path(), &link).expect("symlink");

    let state = managed_workspace_state(root.path());
    let result = list_files_with_workspace_state(&state, link.to_string_lossy().into_owned())
        .await
        .expect("envelope");

    assert!(result.files.is_empty());
    assert!(result
        .error
        .as_ref()
        .is_some_and(|error| error.contains("outside the workspace")));
}

#[tokio::test]
async fn read_file_rejects_missing_workspace_root() {
    let root = tempdir().expect("tempdir");
    let file = root.path().join("song.dtx");
    fs::write(&file, "#TITLE: Song").await.expect("write");

    // A missing workspace root must be rejected rather than falling back to
    // the file's own parent, which would bypass the containment check.
    let result = read_file_path(&file, None).await;

    assert!(matches!(result, ReadFileResult::Error { .. }));
    assert_eq!(
        serde_json::to_value(result).expect("json")["error"],
        "A workspace root is required to read files"
    );
}

#[tokio::test]
async fn read_file_rejects_unknown_extension() {
    let root = tempdir().expect("tempdir");
    let file = root.path().join("notes.txt");
    fs::write(&file, "hello").await.expect("write");

    let result = read_file_path(&file, Some(root.path())).await;

    assert_eq!(
        serde_json::to_value(result).expect("json")["error"],
        "File type not allowed"
    );
}

#[tokio::test]
async fn list_directory_returns_error_envelope_for_missing_directory() {
    let root = tempdir().expect("tempdir");
    let missing = root.path().join("missing");

    let state = managed_workspace_state(root.path());
    let result =
        list_directory_with_workspace_state(&state, missing.to_string_lossy().into_owned())
            .await
            .expect("envelope");

    assert_eq!(result["files"], serde_json::json!([]));
    assert!(result["error"]
        .as_str()
        .is_some_and(|error| !error.is_empty()));
}

#[tokio::test]
async fn list_files_returns_error_envelope_for_missing_directory() {
    let root = tempdir().expect("tempdir");
    let missing = root.path().join("missing");

    let state = managed_workspace_state(root.path());
    let result = list_files_with_workspace_state(&state, missing.to_string_lossy().into_owned())
        .await
        .expect("envelope");

    assert!(result.files.is_empty());
    assert!(result.error.as_ref().is_some_and(|error| !error.is_empty()));
}

#[tokio::test]
async fn list_directories_rejects_missing_workspace_root() {
    let root = tempdir().expect("tempdir");

    let result = list_directories_with_workspace_state(
        &WorkspaceRootState::default(),
        root.path().to_string_lossy().into_owned(),
    )
    .await;

    assert!(result.is_err());
    assert!(result
        .expect_err("error")
        .to_string()
        .contains("A workspace root is required"));
}

#[tokio::test]
async fn list_directories_rejects_path_outside_workspace() {
    let root = tempdir().expect("root");
    let outside = tempdir().expect("outside");

    let state = managed_workspace_state(root.path());
    let result = list_directories_with_workspace_state(
        &state,
        outside.path().to_string_lossy().into_owned(),
    )
    .await;

    assert!(result.is_err());
    assert!(result
        .expect_err("error")
        .to_string()
        .contains("outside the workspace"));
}

#[tokio::test]
async fn list_files_rejects_path_outside_workspace() {
    let root = tempdir().expect("root");
    let outside = tempdir().expect("outside");
    fs::write(outside.path().join("leak.txt"), "secret")
        .await
        .expect("write");

    let state = managed_workspace_state(root.path());
    let result =
        list_files_with_workspace_state(&state, outside.path().to_string_lossy().into_owned())
            .await
            .expect("envelope");

    assert!(result.files.is_empty());
    assert!(result
        .error
        .as_ref()
        .is_some_and(|error| error.contains("outside the workspace")));
}

#[tokio::test]
async fn list_files_returns_real_iso_last_modified() {
    let root = tempdir().expect("tempdir");
    let file = root.path().join("main.dtx");
    fs::write(&file, "#TITLE: Chart").await.expect("write");

    let state = managed_workspace_state(root.path());
    let result =
        list_files_with_workspace_state(&state, root.path().to_string_lossy().into_owned())
            .await
            .expect("listing");

    assert_eq!(result.files.len(), 1);
    let last_modified = &result.files[0].last_modified;
    assert_ne!(last_modified, "1970-01-01T00:00:00.000Z");
    assert_iso_utc_timestamp(last_modified);
}

#[tokio::test]
async fn load_tree_includes_dtx_folder_with_set_def_colon_title() {
    let root = tempdir().expect("tempdir");
    let song = root.path().join("DTXFiles.Test");
    fs::create_dir(&song).await.expect("mkdir");
    fs::write(song.join("main.dtx"), "#TITLE: Chart")
        .await
        .expect("dtx");
    fs::write(song.join("SET.def"), "#TITLE: Song Title")
        .await
        .expect("def");

    let nodes = load_tree_structure_path(root.path()).await.expect("tree");

    assert_eq!(nodes.len(), 1);
    assert_eq!(nodes[0].name, "DTXFiles.Test");
    assert!(nodes[0].contains_dtx_files);
    assert_eq!(nodes[0].song_title.as_deref(), Some("Song Title"));
}

#[tokio::test]
async fn load_tree_includes_dtx_folder_with_set_def_whitespace_title() {
    let root = tempdir().expect("tempdir");
    let song = root.path().join("DTXFiles.Test");
    fs::create_dir(&song).await.expect("mkdir");
    fs::write(song.join("main.dtx"), "#TITLE: Chart")
        .await
        .expect("dtx");
    fs::write(song.join("SET.def"), "#TITLE Song Title")
        .await
        .expect("def");

    let nodes = load_tree_structure_path(root.path()).await.expect("tree");

    assert_eq!(nodes.len(), 1);
    assert_eq!(nodes[0].name, "DTXFiles.Test");
    assert!(nodes[0].contains_dtx_files);
    assert_eq!(nodes[0].song_title.as_deref(), Some("Song Title"));
}

#[tokio::test]
async fn read_file_decodes_utf16le_set_def_with_level_directives() {
    let root = tempdir().expect("tempdir");
    let file = root.path().join("SET.def");
    let content = "#L1LABEL Basic\n#L1FILE main.dtx\n";
    let bytes = content
        .encode_utf16()
        .flat_map(|unit| unit.to_le_bytes())
        .collect::<Vec<u8>>();
    fs::write(&file, bytes).await.expect("write");

    let result = read_file_path(&file, Some(root.path())).await;

    match result {
        ReadFileResult::Text { content: actual } => assert_eq!(actual, content),
        other => panic!("expected decoded text, got {other:?}"),
    }
}

#[tokio::test]
async fn path_exists_confirms_existing_file() {
    let root = tempdir().expect("tempdir");
    let file = root.path().join("song.dtx");
    fs::write(&file, "#TITLE: Song").await.expect("write");

    let state = managed_workspace_state(root.path());
    let result = path_exists_with_workspace_state(
        &state,
        root.path().to_string_lossy().into_owned(),
        vec!["song.dtx".to_string()],
    )
    .await;

    assert!(result.exists);
    assert_eq!(result.error, None);
}

#[tokio::test]
async fn path_exists_reports_missing_file() {
    let root = tempdir().expect("tempdir");

    let state = managed_workspace_state(root.path());
    let result = path_exists_with_workspace_state(
        &state,
        root.path().to_string_lossy().into_owned(),
        vec!["missing.dtx".to_string()],
    )
    .await;

    assert!(!result.exists);
    assert_eq!(result.error.as_deref(), Some("not-found"));
}

#[tokio::test]
async fn path_exists_rejects_missing_workspace_root() {
    let root = tempdir().expect("tempdir");
    let file = root.path().join("song.dtx");
    fs::write(&file, "#TITLE: Song").await.expect("write");

    let state = WorkspaceRootState::default();
    let result = path_exists_with_workspace_state(
        &state,
        root.path().to_string_lossy().into_owned(),
        vec!["song.dtx".to_string()],
    )
    .await;

    assert!(!result.exists);
    assert!(result
        .error
        .as_deref()
        .is_some_and(|error| error.contains("workspace root is required")));
}

#[tokio::test]
async fn path_exists_rejects_path_outside_workspace() {
    let root = tempdir().expect("root");
    let outside = tempdir().expect("outside");
    let file = outside.path().join("secret.dtx");
    fs::write(&file, "#TITLE: Secret").await.expect("write");

    let state = managed_workspace_state(root.path());
    let result = path_exists_with_workspace_state(
        &state,
        outside.path().to_string_lossy().into_owned(),
        vec!["secret.dtx".to_string()],
    )
    .await;

    assert!(!result.exists);
    assert!(result
        .error
        .as_deref()
        .is_some_and(|error| error.contains("outside the workspace")));
}

#[tokio::test]
async fn read_file_path_returns_raw_bytes_for_dtx_file() {
    let root = tempdir().expect("tempdir");
    let file = root.path().join("song.dtx");
    // Shift-JIS bytes: a native decode would turn these into text; the read
    // must hand the exact bytes back so the renderer's shared chart reader
    // owns chart decoding.
    let (bytes, _, _) = encoding_rs::SHIFT_JIS.encode("#TITLE: ドラム\n#BPM: 120\n");
    fs::write(&file, &bytes).await.expect("write");

    let result = read_file_path(&file, Some(root.path())).await;

    match result {
        ReadFileResult::Binary { content } => assert_eq!(content, bytes.to_vec()),
        other => panic!("expected raw binary result, got {other:?}"),
    }
}

#[tokio::test]
async fn read_file_path_returns_binary_for_audio_file() {
    let root = tempdir().expect("tempdir");
    let file = root.path().join("sound.ogg");
    let bytes = [0x4F, 0x67, 0x67, 0x53, 0x00, 0x02, 0x00, 0x00];
    fs::write(&file, bytes).await.expect("write");

    let result = read_file_path(&file, Some(root.path())).await;

    match result {
        ReadFileResult::Binary { content } => assert_eq!(content, bytes.to_vec()),
        other => panic!("expected binary result, got {other:?}"),
    }
}

#[tokio::test]
async fn list_directory_returns_entries_with_types() {
    let root = tempdir().expect("tempdir");
    fs::create_dir(root.path().join("sub"))
        .await
        .expect("mkdir");
    fs::write(root.path().join("a.dtx"), "#TITLE: A")
        .await
        .expect("write");

    let state = managed_workspace_state(root.path());
    let result =
        list_directory_with_workspace_state(&state, root.path().to_string_lossy().into_owned())
            .await
            .expect("envelope");

    let files = result["files"].as_array().expect("files array");
    assert_eq!(files.len(), 2);
    assert_eq!(result["error"], serde_json::Value::Null);

    let by_name: std::collections::HashMap<&str, &serde_json::Value> = files
        .iter()
        .map(|entry| (entry["name"].as_str().expect("name"), entry))
        .collect();
    assert_eq!(by_name["sub"]["type"], "directory");
    assert_eq!(by_name["a.dtx"]["type"], "file");
}

#[tokio::test]
async fn list_directories_returns_sorted_directory_names() {
    let root = tempdir().expect("tempdir");
    fs::create_dir(root.path().join("b"))
        .await
        .expect("mkdir b");
    fs::create_dir(root.path().join("a"))
        .await
        .expect("mkdir a");
    fs::write(root.path().join("file.dtx"), "#TITLE: F")
        .await
        .expect("write");

    let state = managed_workspace_state(root.path());
    let result =
        list_directories_with_workspace_state(&state, root.path().to_string_lossy().into_owned())
            .await
            .expect("directories");

    assert_eq!(result, vec!["a".to_string(), "b".to_string()]);
}

#[tokio::test]
async fn load_tree_excludes_folder_without_dtx_files_or_prefix() {
    let root = tempdir().expect("tempdir");
    let other = root.path().join("OtherStuff");
    fs::create_dir(&other).await.expect("mkdir");
    fs::write(other.join("notes.txt"), "hello")
        .await
        .expect("write");

    let nodes = load_tree_structure_path(root.path()).await.expect("tree");

    assert!(nodes.is_empty());
}

#[tokio::test]
async fn load_tree_includes_dtx_prefixed_folder_with_subdirs() {
    let root = tempdir().expect("tempdir");
    let song = root.path().join("DTXFiles.Empty");
    fs::create_dir(&song).await.expect("mkdir");
    fs::create_dir(song.join("sub")).await.expect("mkdir sub");

    let nodes = load_tree_structure_path(root.path()).await.expect("tree");

    assert_eq!(nodes.len(), 1);
    assert_eq!(nodes[0].name, "DTXFiles.Empty");
    assert!(nodes[0].has_children);
    assert!(!nodes[0].contains_dtx_files);
}

#[tokio::test]
async fn load_tree_structure_rejects_missing_workspace_root() {
    let root = tempdir().expect("tempdir");
    let song = root.path().join("DTXFiles.Test");
    fs::create_dir(&song).await.expect("mkdir");

    let state = WorkspaceRootState::default();
    let result = load_tree_structure_with_workspace_state(
        &state,
        root.path().to_string_lossy().into_owned(),
        vec![],
    )
    .await;

    assert!(result.is_err());
    assert!(result
        .expect_err("error")
        .to_string()
        .contains("workspace root is required"));
}

#[tokio::test]
async fn load_tree_structure_rejects_path_outside_workspace() {
    let root = tempdir().expect("root");
    let outside = tempdir().expect("outside");
    let song = outside.path().join("DTXFiles.Test");
    fs::create_dir(&song).await.expect("mkdir");

    let state = managed_workspace_state(root.path());
    let result = load_tree_structure_with_workspace_state(
        &state,
        outside.path().to_string_lossy().into_owned(),
        vec![],
    )
    .await;

    assert!(result.is_err());
    assert!(result
        .expect_err("error")
        .to_string()
        .contains("outside the workspace"));
}

#[cfg(unix)]
#[tokio::test]
async fn list_directory_labels_symlinks_as_symlink_type() {
    use std::os::unix::fs::symlink;

    let root = tempdir().expect("tempdir");
    fs::write(root.path().join("real.dtx"), "#TITLE: Real")
        .await
        .expect("write");
    symlink("real.dtx", root.path().join("link.dtx")).expect("symlink");

    let state = managed_workspace_state(root.path());
    let result =
        list_directory_with_workspace_state(&state, root.path().to_string_lossy().into_owned())
            .await
            .expect("envelope");

    let files = result["files"].as_array().expect("files array");
    let by_name: std::collections::HashMap<&str, &serde_json::Value> = files
        .iter()
        .map(|entry| (entry["name"].as_str().expect("name"), entry))
        .collect();
    assert_eq!(by_name["link.dtx"]["type"], "symlink");
    assert_eq!(by_name["real.dtx"]["type"], "file");
}

#[test]
fn parse_title_extracts_colon_format() {
    assert_eq!(parse_title("#TITLE: My Song"), Some("My Song".to_string()));
}

#[test]
fn parse_title_extracts_whitespace_format() {
    assert_eq!(parse_title("#TITLE My Song"), Some("My Song".to_string()));
}

#[test]
fn parse_title_returns_none_for_empty_title() {
    assert_eq!(parse_title("#TITLE:"), None);
}

#[test]
fn parse_title_returns_none_when_no_title_directive() {
    assert_eq!(parse_title("#OTHER: stuff"), None);
}

#[test]
fn strip_bom_bytes_removes_utf8_bom() {
    assert_eq!(strip_bom_bytes(&[0xef, 0xbb, 0xbf, b'h', b'i']), b"hi");
}

#[test]
fn strip_bom_bytes_removes_utf16le_bom() {
    assert_eq!(strip_bom_bytes(&[0xff, 0xfe, b'h', b'i']), b"hi");
}

#[test]
fn strip_bom_bytes_removes_utf16be_bom() {
    assert_eq!(strip_bom_bytes(&[0xfe, 0xff, b'h', b'i']), b"hi");
}

#[test]
fn strip_bom_bytes_leaves_content_without_bom_unchanged() {
    assert_eq!(strip_bom_bytes(b"hello"), b"hello");
}

#[cfg(unix)]
#[test]
fn directory_chain_through_root_stops_at_the_workspace_root() {
    let chain = directory_chain_through_root(
        Path::new("/workspace/song/#PATH_WAV"),
        Path::new("/workspace"),
    );

    assert_eq!(
        chain,
        vec![
            PathBuf::from("/workspace/song/#PATH_WAV"),
            PathBuf::from("/workspace/song"),
            PathBuf::from("/workspace"),
        ]
    );
    assert!(
        directory_chain_through_root(Path::new("/outside"), Path::new("/workspace")).is_empty()
    );
}

// ---------------------------------------------------------------------------
// write_file: workspace write command
// ---------------------------------------------------------------------------

#[tokio::test]
async fn write_file_writes_a_new_chart_into_the_workspace() {
    let root = tempdir().expect("tempdir");
    let file = root.path().join("song.dtx");
    let state = managed_workspace_state(root.path());

    let result = write_file_with_workspace_state(
        &state,
        file.to_string_lossy().into_owned(),
        b"#TITLE: New".to_vec(),
        true,
    )
    .await
    .expect("write");

    assert!(matches!(result, WriteFileResult::Written));
    assert_eq!(fs::read(&file).await.expect("bytes"), b"#TITLE: New");
}

#[tokio::test]
async fn write_file_refuses_paths_outside_the_workspace() {
    let root = tempdir().expect("tempdir");
    let outside = tempdir().expect("outside");
    let state = managed_workspace_state(root.path());

    let result = write_file_with_workspace_state(
        &state,
        outside
            .path()
            .join("evil.dtx")
            .to_string_lossy()
            .into_owned(),
        b"#TITLE: Evil".to_vec(),
        true,
    )
    .await;

    assert!(result
        .expect_err("refused")
        .to_string()
        .contains("outside the workspace"));
    assert!(!outside.path().join("evil.dtx").exists());
}

#[tokio::test]
async fn write_file_refuses_parent_directory_traversal() {
    let root = tempdir().expect("tempdir");
    fs::create_dir(root.path().join("song"))
        .await
        .expect("mkdir");
    let state = managed_workspace_state(root.path());

    let result = write_file_with_workspace_state(
        &state,
        root.path()
            .join("song")
            .join("..")
            .join("escape.wav")
            .to_string_lossy()
            .into_owned(),
        b"sound".to_vec(),
        false,
    )
    .await;

    assert!(result
        .expect_err("refused")
        .to_string()
        .contains("outside the workspace"));
    assert!(!root.path().join("escape.wav").exists());
}

#[tokio::test]
async fn write_file_refuses_unsupported_file_types() {
    let root = tempdir().expect("tempdir");
    let state = managed_workspace_state(root.path());

    for name in ["SET.def", "notes.txt", "image.png"] {
        let result = write_file_with_workspace_state(
            &state,
            root.path().join(name).to_string_lossy().into_owned(),
            b"x".to_vec(),
            true,
        )
        .await;

        assert!(
            result
                .expect_err("refused")
                .to_string()
                .contains("File type not allowed"),
            "{name}"
        );
        assert!(!root.path().join(name).exists());
    }
}

#[tokio::test]
async fn write_file_replaces_an_existing_chart_when_allowed() {
    let root = tempdir().expect("tempdir");
    let file = root.path().join("song.dtx");
    fs::write(&file, "#TITLE: Old").await.expect("seed");
    let state = managed_workspace_state(root.path());

    let result = write_file_with_workspace_state(
        &state,
        file.to_string_lossy().into_owned(),
        b"#TITLE: New".to_vec(),
        true,
    )
    .await
    .expect("write");

    assert!(matches!(result, WriteFileResult::Written));
    assert_eq!(fs::read(&file).await.expect("bytes"), b"#TITLE: New");
}

#[cfg(unix)]
#[tokio::test]
async fn write_file_replaces_a_chart_keeping_its_private_permissions() {
    use std::os::unix::fs::PermissionsExt;
    let root = tempdir().expect("tempdir");
    let file = root.path().join("song.dtx");
    fs::write(&file, "#TITLE: Old").await.expect("seed");
    fs::set_permissions(&file, std::fs::Permissions::from_mode(0o600))
        .await
        .expect("chmod");
    let state = managed_workspace_state(root.path());

    write_file_with_workspace_state(
        &state,
        file.to_string_lossy().into_owned(),
        b"#TITLE: New".to_vec(),
        true,
    )
    .await
    .expect("write");

    let mode = std::fs::metadata(&file)
        .expect("metadata")
        .permissions()
        .mode()
        & 0o777;
    assert_eq!(
        mode, 0o600,
        "a replaced chart keeps its existing permissions"
    );
}

#[cfg(unix)]
#[tokio::test]
async fn write_file_writes_a_new_chart_with_ordinary_creation_permissions() {
    use std::os::unix::fs::PermissionsExt;
    let root = tempdir().expect("tempdir");
    let file = root.path().join("song.dtx");
    let reference = root.path().join("reference.dtx");
    let state = managed_workspace_state(root.path());

    write_file_with_workspace_state(
        &state,
        file.to_string_lossy().into_owned(),
        b"#TITLE: New".to_vec(),
        true,
    )
    .await
    .expect("write");
    // A file created normally under the same umask.
    std::fs::write(&reference, b"#TITLE: Reference").expect("reference");

    let mode = |path: &std::path::Path| {
        std::fs::metadata(path)
            .expect("metadata")
            .permissions()
            .mode()
            & 0o777
    };
    assert_eq!(
        mode(&file),
        mode(&reference),
        "a new chart uses ordinary creation permissions (umask)"
    );
}

#[tokio::test]
async fn write_file_reports_an_existing_sound_and_leaves_it_alone() {
    let root = tempdir().expect("tempdir");
    let file = root.path().join("kick.wav");
    let original = [0x52, 0x49, 0x46, 0x46, 0x01, 0x02];
    fs::write(&file, &original).await.expect("seed");
    let state = managed_workspace_state(root.path());

    let result = write_file_with_workspace_state(
        &state,
        file.to_string_lossy().into_owned(),
        b"different".to_vec(),
        false,
    )
    .await
    .expect("result");

    assert!(matches!(result, WriteFileResult::AlreadyExists));
    assert_eq!(fs::read(&file).await.expect("bytes"), original);
}

// M7: the native boundary refuses replacement for sound extensions — the
// renderer's copy flow uses exclusive creates, and a sound write that
// replaced an existing sample in place would defeat that.
#[tokio::test]
async fn write_file_refuses_to_replace_an_existing_sound_even_when_allowed() {
    let root = tempdir().expect("tempdir");
    let file = root.path().join("kick.wav");
    let original = [0x52, 0x49, 0x46, 0x46, 0x01, 0x02];
    fs::write(&file, &original).await.expect("seed");
    let state = managed_workspace_state(root.path());

    let result = write_file_with_workspace_state(
        &state,
        file.to_string_lossy().into_owned(),
        b"different".to_vec(),
        true,
    )
    .await;

    let error = result.expect_err("replacement must refuse");
    assert!(
        error.to_string().to_lowercase().contains("replac"),
        "unexpected error: {error}"
    );
    // The existing sound is untouched.
    assert_eq!(fs::read(&file).await.expect("bytes"), original);
}

/// Lowers RLIMIT_FSIZE to `limit` bytes for the duration of `body`, with
/// SIGXFSZ ignored so an over-limit write fails with EFBIG instead of
/// killing the test process. The process-wide limit and disposition are
/// restored afterwards; the static lock keeps a concurrent test from writing
/// while the limit is lowered (every other filesystem test writes well under
/// the lowered size). Only ever runs inside the dedicated child test process
/// spawned by `write_file_reports_a_final_write_failure_and_leaves_no_partial_file`.
#[cfg(unix)]
// The guard is INTENTIONALLY held across `body.await`: it keeps concurrent
// tests from writing while the process-wide RLIMIT_FSIZE is lowered.
#[allow(clippy::await_holding_lock)]
async fn with_file_size_limit<T>(limit: u64, body: impl std::future::Future<Output = T>) -> T {
    use std::sync::OnceLock;
    static RLIMIT_LOCK: OnceLock<std::sync::Mutex<()>> = OnceLock::new();
    let _guard = crate::native_persistence::lock_unpoisoned(&RLIMIT_LOCK);
    let previous_handler = unsafe { libc::signal(libc::SIGXFSZ, libc::SIG_IGN) };
    let mut original = libc::rlimit {
        rlim_cur: 0,
        rlim_max: 0,
    };
    assert_eq!(
        unsafe { libc::getrlimit(libc::RLIMIT_FSIZE, &mut original) },
        0
    );
    let lowered = libc::rlimit {
        rlim_cur: limit,
        rlim_max: original.rlim_max,
    };
    assert_eq!(unsafe { libc::setrlimit(libc::RLIMIT_FSIZE, &lowered) }, 0);
    let result = body.await;
    assert_eq!(unsafe { libc::setrlimit(libc::RLIMIT_FSIZE, &original) }, 0);
    unsafe { libc::signal(libc::SIGXFSZ, previous_handler) };
    result
}

/// Marker that routes the spawned child test process into the forced-failure
/// body instead of the spawn.
#[cfg(unix)]
const FINAL_WRITE_FAILURE_CHILD: &str = "HPA744_FINAL_WRITE_FAILURE_CHILD";

/// The forced-failure body: 8 KiB of chart content against a 1 KiB process
/// limit — the first write chunk lands, the next one fails, so the failure is
/// in the final write path, not in validation or open.
#[cfg(unix)]
async fn run_final_write_failure_body() {
    let root = tempdir().expect("tempdir");
    let file = root.path().join("song.dtx");
    let state = managed_workspace_state(root.path());
    let content = vec![b'#'; 8 * 1024];

    let result = with_file_size_limit(1024, async {
        write_file_with_workspace_state(&state, file.to_string_lossy().into_owned(), content, true)
            .await
    })
    .await;

    assert!(result.is_err());
    assert!(
        !file.exists(),
        "the partial file must not survive a failed write"
    );
}

/// A failure in the FINAL write (the file is open, validation passed, the
/// first chunk landed) must not be reported as `Written` and must not leave
/// the partial file behind.
///
/// N4: the RLIMIT_FSIZE lowering and the SIGXFSZ disposition are process-wide,
/// and a panic inside the body used to skip their restoration — leaving the
/// whole test binary unable to write full-size charts while other tests ran
/// in parallel. The forced failure therefore runs in a short-lived child test
/// process (the suite's own binary, re-invoked for this one test); the parent
/// only checks the child's outcome.
#[cfg(unix)]
#[tokio::test]
async fn write_file_reports_a_final_write_failure_and_leaves_no_partial_file() {
    if std::env::var(FINAL_WRITE_FAILURE_CHILD).is_ok() {
        run_final_write_failure_body().await;
        return;
    }

    let mut child = std::process::Command::new(std::env::current_exe().expect("test executable"))
        .env(FINAL_WRITE_FAILURE_CHILD, "1")
        .arg("filesystem::tests::write_file_reports_a_final_write_failure_and_leaves_no_partial_file")
        .arg("--exact")
        .arg("--nocapture")
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .expect("spawn the isolated child test process");
    // A wedged child must not hang the suite forever: wait with a deadline
    // and kill on expiry with a clear failure.
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(120);
    loop {
        if child
            .try_wait()
            .expect("poll the child test process")
            .is_some()
        {
            break;
        }
        if std::time::Instant::now() > deadline {
            let _ = child.kill();
            let _ = child.wait();
            panic!(
                "child test process did not finish within 120s and was killed; a blocking child \
                 must not hang the suite"
            );
        }
        std::thread::sleep(std::time::Duration::from_millis(50));
    }
    let output = child
        .wait_with_output()
        .expect("collect the child test process output");
    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        output.status.success(),
        "child test process failed:\n--- stdout ---\n{stdout}\n--- stderr ---\n{stderr}"
    );
    // The parent must not accept a successful child run that executed zero
    // tests (e.g. a filter that matches nothing): the child ran exactly the
    // one filtered test.
    assert!(
        stdout.contains("running 1 test"),
        "child executed zero tests (missing `running 1 test`):\n--- stdout ---\n{stdout}\n--- stderr ---\n{stderr}"
    );
    assert!(
        stdout.contains("1 passed; 0 failed"),
        "child test summary is not `1 passed; 0 failed`:\n--- stdout ---\n{stdout}\n--- stderr ---\n{stderr}"
    );
}

#[cfg(unix)]
#[tokio::test]
async fn write_file_refuses_a_dangling_symlink_at_the_target_and_creates_nothing_outside() {
    use std::os::unix::fs::symlink;
    let root = tempdir().expect("tempdir");
    let outside = tempdir().expect("outside");
    // A dangling symlink at the target path points outside the workspace.
    let outside_target = outside.path().join("escape.dtx");
    symlink(&outside_target, root.path().join("new.dtx")).expect("symlink");
    let state = managed_workspace_state(root.path());

    let result = write_file_with_workspace_state(
        &state,
        root.path().join("new.dtx").to_string_lossy().into_owned(),
        b"#TITLE: New".to_vec(),
        true,
    )
    .await;

    assert!(result
        .expect_err("refused")
        .to_string()
        .contains("outside the workspace"));
    assert!(!outside_target.exists(), "nothing may be created outside");
    assert!(root.path().join("new.dtx").symlink_metadata().is_ok());
}

#[cfg(unix)]
#[tokio::test]
async fn resolve_writable_path_never_resolves_the_final_component() {
    use std::os::unix::fs::symlink;
    let root = tempdir().expect("tempdir");
    let chart = root.path().join("song.dtx");
    fs::write(&chart, b"#TITLE: Old").await.expect("seed");
    symlink(&chart, root.path().join("link.dtx")).expect("symlink");
    let canonical_root = std::fs::canonicalize(root.path()).expect("canonical root");

    // The final component is appended verbatim: a symlink there must never
    // redirect the resolution to the file it points at.
    let resolved = resolve_writable_path(&root.path().join("link.dtx"), &canonical_root)
        .await
        .expect("resolved");

    assert_eq!(resolved, canonical_root.join("link.dtx"));
}

#[tokio::test]
async fn resolve_writable_path_rebuilds_a_missing_multi_level_tail_inside_the_workspace() {
    let root = tempdir().expect("tempdir");
    let canonical_root = std::fs::canonicalize(root.path()).expect("canonical root");

    // `a/b/c` does not exist yet: the whole tail is rebuilt under the
    // canonical root, and the containment check must see the FULL rebuilt
    // path (`<root>/a/b/c/new.dtx`), not only the canonical ancestor.
    let resolved = resolve_writable_path(&root.path().join("a/b/c/new.dtx"), &canonical_root)
        .await
        .expect("resolved");

    assert_eq!(resolved, canonical_root.join("a/b/c/new.dtx"));
}

#[cfg(unix)]
#[tokio::test]
async fn write_file_refuses_a_symlink_at_the_target_even_when_it_points_inside() {
    use std::os::unix::fs::symlink;
    let root = tempdir().expect("tempdir");
    let original = b"#TITLE: Old";
    let chart = root.path().join("song.dtx");
    fs::write(&chart, original).await.expect("seed");
    symlink(&chart, root.path().join("link.dtx")).expect("symlink");
    let state = managed_workspace_state(root.path());

    let result = write_file_with_workspace_state(
        &state,
        root.path().join("link.dtx").to_string_lossy().into_owned(),
        b"#TITLE: New".to_vec(),
        true,
    )
    .await;

    assert!(result
        .expect_err("refused")
        .to_string()
        .contains("outside the workspace"));
    assert_eq!(fs::read(&chart).await.expect("bytes"), original);
    assert!(root
        .path()
        .join("link.dtx")
        .symlink_metadata()
        .expect("link")
        .file_type()
        .is_symlink());
}

#[cfg(unix)]
#[tokio::test]
async fn write_file_reports_a_symlinked_sound_as_taken_and_leaves_its_target_alone() {
    use std::os::unix::fs::symlink;
    let root = tempdir().expect("tempdir");
    let outside = tempdir().expect("outside");
    let shared = root.path().join("shared.wav");
    fs::write(&shared, b"shared").await.expect("seed");
    symlink(&shared, root.path().join("kick.wav")).expect("symlink");
    let dangling = outside.path().join("missing.wav");
    symlink(&dangling, root.path().join("snare.wav")).expect("symlink");
    let state = managed_workspace_state(root.path());

    for name in ["kick.wav", "snare.wav"] {
        let result = write_file_with_workspace_state(
            &state,
            root.path().join(name).to_string_lossy().into_owned(),
            b"different".to_vec(),
            false,
        )
        .await
        .expect("a taken name, not a refusal");
        assert!(matches!(result, WriteFileResult::AlreadyExists));
    }

    assert_eq!(fs::read(&shared).await.expect("bytes"), b"shared");
    assert!(!dangling.exists(), "nothing may be created outside");
}

#[cfg(unix)]
#[tokio::test]
async fn write_file_keeps_a_new_sound_when_its_folder_cannot_be_synced() {
    use std::os::unix::fs::PermissionsExt;
    let root = tempdir().expect("tempdir");
    let song_dir = root.path().join("song");
    fs::create_dir(&song_dir).await.expect("mkdir");
    // Writable and searchable but not readable: the folder cannot be opened
    // for fsync, like a mount without directory fsync support.
    fs::set_permissions(&song_dir, std::fs::Permissions::from_mode(0o300))
        .await
        .expect("chmod");
    let file = song_dir.join("kick.wav");
    let state = managed_workspace_state(root.path());

    let result = write_file_with_workspace_state(
        &state,
        file.to_string_lossy().into_owned(),
        b"sound".to_vec(),
        false,
    )
    .await;
    fs::set_permissions(&song_dir, std::fs::Permissions::from_mode(0o700))
        .await
        .expect("restore");

    assert!(matches!(result.expect("written"), WriteFileResult::Written));
    assert_eq!(fs::read(&file).await.expect("bytes"), b"sound");
}

#[tokio::test]
async fn write_file_creates_a_missing_path_wav_folder() {
    let root = tempdir().expect("tempdir");
    let song_dir = root.path().join("DTXFiles.Song");
    fs::create_dir(&song_dir).await.expect("mkdir");
    let file = song_dir.join("#PATH_WAV").join("kick.wav");
    let state = managed_workspace_state(root.path());

    let result = write_file_with_workspace_state(
        &state,
        file.to_string_lossy().into_owned(),
        b"sound".to_vec(),
        false,
    )
    .await
    .expect("write");

    assert!(matches!(result, WriteFileResult::Written));
    assert_eq!(fs::read(&file).await.expect("bytes"), b"sound");
}

// A chart whose immediate parent (#PATH_WAV) is missing while the song
// folder exists: the folder is created and the write lands.
#[tokio::test]
async fn write_file_creates_a_missing_path_wav_folder_for_a_chart() {
    let root = tempdir().expect("tempdir");
    let song_dir = root.path().join("DTXFiles.Song");
    fs::create_dir(&song_dir).await.expect("mkdir");
    let file = song_dir.join("#PATH_WAV").join("restored.dtx");
    let state = managed_workspace_state(root.path());

    let result = write_file_with_workspace_state(
        &state,
        file.to_string_lossy().into_owned(),
        b"#TITLE: Restored".to_vec(),
        true,
    )
    .await
    .expect("write");

    assert!(matches!(result, WriteFileResult::Written));
    assert!(file.is_file(), "chart written");
    assert_eq!(fs::read(&file).await.expect("bytes"), b"#TITLE: Restored");
}

// The song folder was deleted on disk: the RENDERER owns song-folder
// semantics (R20′) and refuses the save before invoking write_file, so the
// native command itself only guarantees containment + parent creation; the
// deleted-folder refusal is covered by the provider unit tests.

// A missing nested #PATH_WAV under a living song folder (`sounds/drums`)
// is created along with its parents: the save must land.
#[tokio::test]
async fn write_file_creates_a_missing_nested_path_wav_folder() {
    let root = tempdir().expect("tempdir");
    let song_dir = root.path().join("DTXFiles.Song");
    fs::create_dir(&song_dir).await.expect("mkdir");
    let file = song_dir.join("sounds").join("drums").join("kick.wav");
    let state = managed_workspace_state(root.path());

    let result = write_file_with_workspace_state(
        &state,
        file.to_string_lossy().into_owned(),
        b"sound".to_vec(),
        false,
    )
    .await
    .expect("write");

    assert!(matches!(result, WriteFileResult::Written));
    assert_eq!(fs::read(&file).await.expect("bytes"), b"sound");
}

// A chart placed directly in the workspace root still gets its missing
// root-level #PATH_WAV folder: there is no song folder to protect here.
#[tokio::test]
async fn write_file_creates_a_root_level_path_wav_for_a_root_chart() {
    let root = tempdir().expect("tempdir");
    let file = root.path().join("#PATH_WAV").join("root.dtx");
    let state = managed_workspace_state(root.path());

    let result = write_file_with_workspace_state(
        &state,
        file.to_string_lossy().into_owned(),
        b"#TITLE: Root".to_vec(),
        true,
    )
    .await
    .expect("write");

    assert!(matches!(result, WriteFileResult::Written));
    assert_eq!(fs::read(&file).await.expect("bytes"), b"#TITLE: Root");
}

// A deleted #PATH_WAV folder under a living song folder is still created.
#[tokio::test]
async fn write_file_recreates_a_deleted_path_wav_folder() {
    let root = tempdir().expect("tempdir");
    let song_dir = root.path().join("DTXFiles.Song");
    let path_wav = song_dir.join("#PATH_WAV");
    fs::create_dir(&song_dir).await.expect("mkdir");
    fs::create_dir(&path_wav).await.expect("mkdir");
    fs::remove_dir(&path_wav).await.expect("delete #PATH_WAV");
    let file = path_wav.join("kick.wav");
    let state = managed_workspace_state(root.path());

    let result = write_file_with_workspace_state(
        &state,
        file.to_string_lossy().into_owned(),
        b"sound".to_vec(),
        false,
    )
    .await
    .expect("write");

    assert!(matches!(result, WriteFileResult::Written));
    assert_eq!(fs::read(&file).await.expect("bytes"), b"sound");
}

#[cfg(unix)]
#[tokio::test]
async fn write_file_leaves_folder_permissions_unchanged() {
    use std::os::unix::fs::PermissionsExt;
    let root = tempdir().expect("tempdir");
    let song_dir = root.path().join("DTXFiles.Song");
    fs::create_dir(&song_dir).await.expect("mkdir");
    // Song folders are shared with the user's other tools; they must not
    // become user-private the way persistence state folders are.
    fs::set_permissions(&song_dir, std::fs::Permissions::from_mode(0o755))
        .await
        .expect("chmod");
    let state = managed_workspace_state(root.path());

    write_file_with_workspace_state(
        &state,
        song_dir
            .join("#PATH_WAV")
            .join("kick.wav")
            .to_string_lossy()
            .into_owned(),
        b"sound".to_vec(),
        false,
    )
    .await
    .expect("write");

    let song_mode = std::fs::metadata(&song_dir)
        .expect("metadata")
        .permissions()
        .mode()
        & 0o777;
    assert_eq!(
        song_mode, 0o755,
        "existing folder permissions must not change"
    );
    let created_mode = std::fs::metadata(song_dir.join("#PATH_WAV"))
        .expect("metadata")
        .permissions()
        .mode()
        & 0o777;
    let reference = root.path().join("reference");
    std::fs::create_dir(&reference).expect("reference");
    let reference_mode = std::fs::metadata(&reference)
        .expect("metadata")
        .permissions()
        .mode()
        & 0o777;
    assert_eq!(
        created_mode, reference_mode,
        "new folder uses ordinary creation permissions (umask)"
    );
}

#[tokio::test]
async fn write_file_refuses_a_chart_whose_utf8_encoding_grows_past_the_limit() {
    let root = tempdir().expect("tempdir");
    let file = root.path().join("song.dtx");
    let state = managed_workspace_state(root.path());
    // The chart on disk is Shift-JIS encoded, just under the 1 MiB limit:
    // "#TITLE: " (8 bytes) + 2 bytes per kana character.
    let original_text = format!("#TITLE: {}", "あ".repeat(524_264));
    let (original, _, had_errors) = SHIFT_JIS.encode(&original_text);
    assert!(!had_errors);
    assert_eq!(original.len() as u64, TEXT_FILE_SIZE_LIMIT - 40);
    fs::write(&file, &*original).await.expect("seed");

    // The edit still fits Shift-JIS…
    let edited_text = format!("{original_text}\n#DLEVEL: 10");
    let (shift_jis, _, had_errors) = SHIFT_JIS.encode(&edited_text);
    assert!(!had_errors);
    assert!((shift_jis.len() as u64) < TEXT_FILE_SIZE_LIMIT);
    // …but the encoder's UTF-8-with-BOM fallback grows past the limit, and
    // the command applies the limit to the final encoded bytes it receives.
    let mut utf8_bom = vec![0xef, 0xbb, 0xbf];
    utf8_bom.extend_from_slice(edited_text.as_bytes());
    assert!((utf8_bom.len() as u64) > TEXT_FILE_SIZE_LIMIT);

    let result = write_file_with_workspace_state(
        &state,
        file.to_string_lossy().into_owned(),
        utf8_bom,
        true,
    )
    .await;

    assert!(result
        .expect_err("refused")
        .to_string()
        .contains("File too large"));
    assert_eq!(fs::read(&file).await.expect("bytes"), &*original);
}

#[tokio::test]
async fn write_file_accepts_a_chart_exactly_at_the_size_limit() {
    let root = tempdir().expect("tempdir");
    let file = root.path().join("song.dtx");
    let state = managed_workspace_state(root.path());
    let content = vec![b'#'; TEXT_FILE_SIZE_LIMIT as usize];

    let result =
        write_file_with_workspace_state(&state, file.to_string_lossy().into_owned(), content, true)
            .await
            .expect("write");

    assert!(matches!(result, WriteFileResult::Written));
}

#[test]
fn is_set_def_directive_line_recognizes_title() {
    assert!(is_set_def_directive_line("#TITLE: value"));
}

#[test]
fn is_set_def_directive_line_recognizes_artist() {
    assert!(is_set_def_directive_line("#ARTIST: value"));
}

#[test]
fn is_set_def_directive_line_recognizes_bpm() {
    assert!(is_set_def_directive_line("#BPM: value"));
}

#[test]
fn is_set_def_directive_line_recognizes_level_label() {
    assert!(is_set_def_directive_line("#L1LABEL: value"));
}

#[test]
fn is_set_def_directive_line_rejects_random_directive() {
    assert!(!is_set_def_directive_line("#RANDOM: value"));
}

#[test]
fn is_set_def_directive_line_rejects_section_header() {
    assert!(!is_set_def_directive_line("[Section]"));
}

#[test]
fn is_set_def_directive_line_rejects_regular_text() {
    assert!(!is_set_def_directive_line("regular text"));
}

#[test]
fn is_level_directive_line_recognizes_single_digit_label() {
    assert!(is_level_directive_line("#L1LABEL"));
}

#[test]
fn is_level_directive_line_recognizes_file_directive() {
    assert!(is_level_directive_line("#L1FILE"));
}

#[test]
fn is_level_directive_line_recognizes_nine_label() {
    assert!(is_level_directive_line("#L9LABEL"));
}

#[test]
fn is_level_directive_line_rejects_non_digit_after_l() {
    assert!(!is_level_directive_line("#LXLABEL"));
}

#[test]
fn is_level_directive_line_rejects_unrecognized_suffix() {
    assert!(!is_level_directive_line("#L1FOO"));
}

#[test]
fn is_level_directive_line_accepts_multi_digit_number() {
    assert!(is_level_directive_line("#L10LABEL"));
}

#[test]
fn is_level_directive_line_accepts_zero_digit() {
    assert!(is_level_directive_line("#L0LABEL"));
}

#[test]
fn is_directive_boundary_accepts_empty_string() {
    assert!(is_directive_boundary(""));
}

#[test]
fn is_directive_boundary_accepts_colon_prefix() {
    assert!(is_directive_boundary(": value"));
}

#[test]
fn is_directive_boundary_accepts_whitespace_prefix() {
    assert!(is_directive_boundary(" value"));
}

#[test]
fn is_directive_boundary_rejects_regular_text() {
    assert!(!is_directive_boundary("regular"));
}

#[test]
fn join_path_parts_joins_multiple_parts() {
    let result = join_path_parts("base".to_string(), vec!["a".to_string(), "b".to_string()]);
    assert_eq!(result, PathBuf::from("base").join("a").join("b"));
}

#[test]
fn join_path_parts_returns_base_with_no_parts() {
    let result = join_path_parts("base".to_string(), vec![]);
    assert_eq!(result, PathBuf::from("base"));
}

#[test]
fn has_acceptable_null_ratio_accepts_normal_text() {
    assert!(has_acceptable_null_ratio("hello world"));
}

#[test]
fn has_acceptable_null_ratio_rejects_empty_content() {
    assert!(!has_acceptable_null_ratio(""));
}

#[test]
fn has_acceptable_null_ratio_rejects_null_heavy_content() {
    assert!(!has_acceptable_null_ratio("\0\0\0\0\0\0\0\0\0\0x"));
}

#[test]
fn decode_text_content_uses_def_priority_ending_in_utf8_fallback() {
    // Only .def content reaches native decoding now; priority starts at
    // UTF-16LE and the final fallback is UTF-8.
    let bytes = [0x00u8; 64];
    let result = decode_text_content(&bytes);
    // The fallback produces a non-panic string; all-null bytes fail every
    // candidate validation, so the UTF-8 fallback's null chars survive.
    assert!(result.contains('\0'));
}

fn assert_iso_utc_timestamp(value: &str) {
    assert!(value.ends_with('Z'), "timestamp should end with Z: {value}");
    let value = value.strip_suffix('Z').expect("Z suffix");
    let (date, time) = value.split_once('T').expect("date-time separator");
    let date_parts = date.split('-').collect::<Vec<_>>();
    assert_eq!(date_parts.len(), 3, "date parts: {date}");
    assert_eq!(date_parts[0].len(), 4, "year: {date}");
    assert_eq!(date_parts[1].len(), 2, "month: {date}");
    assert_eq!(date_parts[2].len(), 2, "day: {date}");
    assert!(date_parts
        .iter()
        .all(|part| part.chars().all(|character| character.is_ascii_digit())));

    let time_parts = time.split(':').collect::<Vec<_>>();
    assert_eq!(time_parts.len(), 3, "time parts: {time}");
    assert_eq!(time_parts[0].len(), 2, "hour: {time}");
    assert_eq!(time_parts[1].len(), 2, "minute: {time}");
    assert!(time_parts[0]
        .chars()
        .all(|character| character.is_ascii_digit()));
    assert!(time_parts[1]
        .chars()
        .all(|character| character.is_ascii_digit()));

    let (seconds, fraction) = time_parts[2]
        .split_once('.')
        .map_or((time_parts[2], None), |(seconds, fraction)| {
            (seconds, Some(fraction))
        });
    assert_eq!(seconds.len(), 2, "seconds: {time}");
    assert!(seconds.chars().all(|character| character.is_ascii_digit()));
    if let Some(fraction) = fraction {
        assert!(
            !fraction.is_empty() && fraction.chars().all(|character| character.is_ascii_digit()),
            "fraction: {time}"
        );
    }
}

#[test]
fn list_error_value_returns_envelope_with_empty_files_and_error_message() {
    // The renderer reads `files` (always present, possibly empty) and
    // surfaces `error` when non-null. The shape must be stable across all
    // error paths so the renderer's destructuring doesn't crash.
    let value = list_error_value(DesktopError::Message("boom".to_string()));

    assert_eq!(value["files"], serde_json::json!([]));
    assert_eq!(value["error"], "boom");
}

#[test]
fn normalized_extension_lowercases_extension_and_returns_empty_when_missing() {
    // File systems on macOS/Windows are case-insensitive; the normalized
    // extension is used to drive allow-list checks, so casing must not
    // affect matching.
    assert_eq!(
        normalized_extension(std::path::Path::new("chart.DTX")),
        "dtx"
    );
    assert_eq!(normalized_extension(std::path::Path::new("SET.DEF")), "def");
    assert_eq!(normalized_extension(std::path::Path::new("noext")), "");
    // Dotfiles (".gitignore", ".dtx") have no extension by Rust's Path rules
    // — the entire name is treated as the stem. The renderer never feeds
    // dotfiles into this helper, but the contract is: no extension → empty.
    assert_eq!(normalized_extension(std::path::Path::new(".gitignore")), "");
}

#[test]
fn validate_set_def_content_rejects_empty_input() {
    // Empty content is treated as a decode failure so encoding fallback can
    // try the next candidate rather than accepting an empty string.
    assert!(!validate_set_def_content(""));
}

#[test]
fn validate_set_def_content_accepts_directive_or_section_header() {
    // SET.def files use either #L1FILE directives or [section] headers (some
    // legacy formats); the validator must accept either to avoid rejecting
    // legitimate def content during encoding fallback.
    assert!(validate_set_def_content("#TITLE: Song\n"));
    assert!(validate_set_def_content("#L1FILE basic.dtx\n"));
    assert!(validate_set_def_content("[Path]\nfoo=bar\n"));
}

#[tokio::test]
async fn canonicalize_within_workspace_rejects_missing_workspace_root() {
    // The workspace root is mandatory — without it the containment check
    // would be meaningless (every canonical path starts_with its own parent).
    let result = canonicalize_within_workspace("/some/path", None).await;
    assert!(result.is_err());
    assert!(result
        .unwrap_err()
        .to_string()
        .contains("workspace root is required"));
}

#[tokio::test]
async fn canonicalize_within_workspace_rejects_path_outside_root() {
    // A target path that resolves outside the workspace must be rejected to
    // prevent traversal attacks (e.g. renderer asking to list /etc).
    let root = tempdir().expect("tempdir");
    let outside = tempdir().expect("outside");

    let result = canonicalize_within_workspace(
        outside.path().to_str().unwrap(),
        Some(root.path().to_str().unwrap()),
    )
    .await;

    assert!(result.is_err());
    assert!(result
        .unwrap_err()
        .to_string()
        .contains("outside the workspace"));
}

#[tokio::test]
async fn canonicalize_within_workspace_accepts_path_inside_root() {
    // Happy path: a target inside the workspace canonicalizes cleanly.
    // On macOS, tempdir() lives under /var which is a symlink to /private/var,
    // so we compare against the canonicalized root (not root.path()) to
    // avoid spurious failures from the symlink prefix.
    let root = tempdir().expect("tempdir");
    let inner = root.path().join("songs");
    fs::create_dir(&inner).await.expect("create dir");

    let result =
        canonicalize_within_workspace(inner.to_str().unwrap(), Some(root.path().to_str().unwrap()))
            .await;

    assert!(result.is_ok());
    let canonical = result.unwrap();
    let canonical_root = canonicalize_path_sync(root.path()).expect("canonicalize root");
    assert!(canonical.starts_with(&canonical_root));
}

#[tokio::test]
async fn canonicalize_within_workspace_surfaces_not_found_for_missing_in_workspace_path() {
    // A missing path INSIDE the workspace still reports NotFound so callers
    // like `path_exists` can distinguish "absent" from "forbidden". The
    // nearest existing ancestor (the workspace root itself here) passes the
    // containment check, so the in-workspace NotFound semantics win.
    let root = tempdir().expect("tempdir");
    let missing = root.path().join("does-not-exist.dtx");

    let result = canonicalize_within_workspace(
        missing.to_str().unwrap(),
        Some(root.path().to_str().unwrap()),
    )
    .await;

    assert!(result.is_err());
    let error = result.unwrap_err();
    assert!(
        matches!(error, DesktopError::Io(ref io) if io.kind() == std::io::ErrorKind::NotFound),
        "expected NotFound, got {error:?}"
    );
}

#[tokio::test]
async fn canonicalize_within_workspace_reports_outside_for_missing_out_of_workspace_path() {
    // Closing the info-disclosure oracle: a missing path whose nearest
    // existing ancestor lives OUTSIDE the workspace must surface "outside
    // the workspace" rather than NotFound. Otherwise a compromised renderer
    // could probe arbitrary filesystem locations by distinguishing "exists
    // outside" from "doesn't exist at all".
    let root = tempdir().expect("tempdir");
    let outside = tempdir().expect("outside");
    // `outside` exists; `outside/never-created.dtx` does not.
    let missing_outside = outside.path().join("never-created.dtx");

    let result = canonicalize_within_workspace(
        missing_outside.to_str().unwrap(),
        Some(root.path().to_str().unwrap()),
    )
    .await;

    assert!(result.is_err());
    assert!(
        result
            .unwrap_err()
            .to_string()
            .contains("outside the workspace"),
        "missing out-of-workspace path must not be reported as NotFound"
    );
}

#[tokio::test]
async fn path_exists_reports_not_found_for_missing_in_workspace_path() {
    // The info-disclosure fix must not regress the legitimate "missing in
    // workspace" case: those probes still return the existing "not-found"
    // token the renderer matches on.
    let root = tempdir().expect("tempdir");

    let state = managed_workspace_state(root.path());
    let result = path_exists_with_workspace_state(
        &state,
        root.path().to_string_lossy().into_owned(),
        vec!["missing.dtx".to_string()],
    )
    .await;

    assert!(!result.exists);
    assert_eq!(result.error.as_deref(), Some("not-found"));
}

#[tokio::test]
async fn path_exists_reports_outside_workspace_for_missing_out_of_workspace_path() {
    // Counterpart to the oracle-closing canonicalize test: a missing path
    // outside the workspace must surface "outside the workspace" (not
    // "not-found"), so both missing AND existing out-of-workspace probes
    // return the same error and can't be used as an existence oracle.
    let root = tempdir().expect("tempdir");
    let outside = tempdir().expect("outside");

    let state = managed_workspace_state(root.path());
    let result = path_exists_with_workspace_state(
        &state,
        outside.path().to_string_lossy().into_owned(),
        vec!["never-created.dtx".to_string()],
    )
    .await;

    assert!(!result.exists);
    assert!(
        result
            .error
            .as_deref()
            .is_some_and(|error| error.contains("outside the workspace")),
        "missing out-of-workspace path must surface 'outside the workspace', got: {:?}",
        result.error
    );
}

#[tokio::test]
async fn inspect_tree_folder_detects_dtx_files_and_set_def_title() {
    // A folder with a .dtx file plus a SET.def containing #TITLE should
    // report both contains_dtx_files=true and the parsed song_title.
    let root = tempdir().expect("tempdir");
    fs::write(root.path().join("chart.dtx"), "#TITLE: Ping\n#BPM: 120\n")
        .await
        .expect("write dtx");
    fs::write(root.path().join("SET.def"), "#TITLE: Real Song\n")
        .await
        .expect("write setdef");

    let info = inspect_tree_folder(root.path()).await;
    assert!(info.contains_dtx_files);
    assert_eq!(info.song_title.as_deref(), Some("Real Song"));
}

#[tokio::test]
async fn inspect_tree_folder_reports_has_children_for_subdirectories() {
    // A folder with no dtx files but with subdirectories is still listed
    // (the renderer may navigate into it to find nested chart folders).
    let root = tempdir().expect("tempdir");
    fs::create_dir(root.path().join("subfolder"))
        .await
        .expect("mkdir");

    let info = inspect_tree_folder(root.path()).await;
    assert!(info.has_children);
    assert!(!info.contains_dtx_files);
    assert!(info.song_title.is_none());
}

#[tokio::test]
async fn inspect_tree_folder_returns_default_when_directory_unreadable() {
    // A missing/unreadable folder must produce a safe default rather than
    // panicking — load_tree_structure_path relies on this to skip unreadable
    // entries silently.
    let info = inspect_tree_folder(std::path::Path::new("/this/does/not/exist/xyz")).await;
    assert!(!info.has_children);
    assert!(!info.contains_dtx_files);
    assert!(info.song_title.is_none());
}

#[tokio::test]
async fn inspect_tree_folder_skips_set_def_title_when_no_dtx_files() {
    // SET.def title is only meaningful when there are .dtx files to chart;
    // a folder with only SET.def (no charts) must not be reported as a song.
    let root = tempdir().expect("tempdir");
    fs::write(root.path().join("SET.def"), "#TITLE: Lonely\n")
        .await
        .expect("write setdef");

    let info = inspect_tree_folder(root.path()).await;
    assert!(!info.contains_dtx_files);
    assert!(info.song_title.is_none());
}

#[tokio::test]
async fn format_modified_time_returns_iso_rfc3339_for_real_file() {
    // The renderer parses the timestamp as ISO UTC; the format must round-trip
    // through OffsetDateTime's RFC3339 parser without manual string surgery.
    let root = tempdir().expect("tempdir");
    let file_path = root.path().join("note.dtx");
    fs::write(&file_path, "#TITLE: t\n").await.expect("write");

    let metadata = std::fs::metadata(&file_path).expect("metadata");
    let formatted = format_modified_time(&metadata).expect("formatted timestamp");

    // Round-trip: the formatted string must be a valid RFC3339 timestamp.
    let parsed =
        time::OffsetDateTime::parse(&formatted, &time::format_description::well_known::Rfc3339);
    assert!(parsed.is_ok(), "formatted timestamp was {formatted}");
}

#[test]
fn decode_with_encoding_strips_leading_bom_character() {
    // encoding_rs emits a U+FEFF BOM character at the start of UTF-16/UTF-8
    // decoded text when the input didn't include a BOM byte sequence. The
    // helper trims it so the renderer never sees a stray BOM in content.
    let bytes = "x"
        .encode_utf16()
        .flat_map(|u| u.to_le_bytes())
        .collect::<Vec<_>>();
    let decoded = decode_with_encoding(&bytes, UTF_16LE);
    assert!(!decoded.starts_with('\u{feff}'));
    assert_eq!(decoded, "x");
}

// ---------------------------------------------------------------------------
// File too large check
// ---------------------------------------------------------------------------

#[tokio::test]
async fn read_file_path_rejects_file_exceeding_text_limit() {
    let dir = tempdir().unwrap();
    let file_path = dir.path().join("big.dtx");
    // Write a file just over 1 MiB (TEXT_FILE_SIZE_LIMIT)
    let big_content = vec![b'x'; (TEXT_FILE_SIZE_LIMIT + 1) as usize];
    fs::write(&file_path, &big_content).await.unwrap();

    let result = read_file_path(&file_path, Some(dir.path())).await;

    match result {
        ReadFileResult::Error { error, .. } => {
            assert_eq!(error, "File too large");
        }
        other => panic!("expected Error, got {other:?}"),
    }
}

#[tokio::test]
async fn read_file_path_rejects_audio_file_exceeding_audio_limit() {
    let dir = tempdir().unwrap();
    let file_path = dir.path().join("big.mp3");
    // Write a file just over 10 MiB (AUDIO_FILE_SIZE_LIMIT)
    let big_content = vec![b'x'; (AUDIO_FILE_SIZE_LIMIT + 1) as usize];
    fs::write(&file_path, &big_content).await.unwrap();

    let result = read_file_path(&file_path, Some(dir.path())).await;

    match result {
        ReadFileResult::Error { error, .. } => {
            assert_eq!(error, "File too large");
        }
        other => panic!("expected Error, got {other:?}"),
    }
}

// ---------------------------------------------------------------------------
// Encoding detection: decode_text_content fallback path (def-only today)
// ---------------------------------------------------------------------------

#[test]
fn decode_text_content_falls_back_to_utf8_for_content_with_all_nulls() {
    let bytes = [0x00u8; 64];
    let result = decode_text_content(&bytes);
    // All-null bytes fail every candidate validation, so the UTF-8
    // fallback's null chars survive.
    assert!(result.contains('\0'));
}

#[test]
fn decode_text_content_strips_utf8_bom_before_decoding() {
    let mut bytes = vec![0xef, 0xbb, 0xbf]; // UTF-8 BOM
    bytes.extend_from_slice(b"#TITLE: Test");
    let result = decode_text_content(&bytes);
    assert!(result.starts_with("#TITLE: Test"));
}

// ---------------------------------------------------------------------------
// join_path_parts
// ---------------------------------------------------------------------------

#[test]
fn join_path_parts_joins_base_with_parts() {
    let result = join_path_parts(
        "/base".to_string(),
        vec!["sub".to_string(), "file.dtx".to_string()],
    );
    assert_eq!(result, PathBuf::from("/base/sub/file.dtx"));
}

#[test]
fn join_path_parts_returns_base_when_no_parts() {
    let result = join_path_parts("/base".to_string(), vec![]);
    assert_eq!(result, PathBuf::from("/base"));
}

// ---------------------------------------------------------------------------
// file_path_to_string
// ---------------------------------------------------------------------------

#[test]
fn file_path_to_string_converts_path_to_string() {
    let file_path = FilePath::Path("/some/path/to/file.dtx".into());
    let result = file_path_to_string(file_path).unwrap();
    assert_eq!(result, "/some/path/to/file.dtx");
}

// ---------------------------------------------------------------------------
// list_directory / list_files: read_dir fails after successful canonicalize
// ---------------------------------------------------------------------------

#[tokio::test]
async fn list_directory_returns_error_envelope_when_path_is_a_file() {
    // canonicalize_within_workspace succeeds for an existing file inside the
    // workspace, but read_dir on a file (not a directory) fails — the error
    // must surface in the envelope rather than panicking.
    let root = tempdir().expect("tempdir");
    let file = root.path().join("song.dtx");
    fs::write(&file, "#TITLE: Song").await.expect("write");

    let state = managed_workspace_state(root.path());
    let result = list_directory_with_workspace_state(&state, file.to_string_lossy().into_owned())
        .await
        .expect("envelope");

    assert_eq!(result["files"], serde_json::json!([]));
    assert!(result["error"]
        .as_str()
        .is_some_and(|error| !error.is_empty()));
}

#[tokio::test]
async fn list_files_returns_error_envelope_when_path_is_a_file() {
    // Same containment-pass / read_dir-fails path for list_files: passing a
    // file (not a directory) canonicalizes cleanly but read_dir errors.
    let root = tempdir().expect("tempdir");
    let file = root.path().join("song.dtx");
    fs::write(&file, "#TITLE: Song").await.expect("write");

    let state = managed_workspace_state(root.path());
    let result = list_files_with_workspace_state(&state, file.to_string_lossy().into_owned())
        .await
        .expect("envelope");

    assert!(result.files.is_empty());
    assert!(result.error.as_ref().is_some_and(|error| !error.is_empty()));
}

// ---------------------------------------------------------------------------
// directive_value: separator handling
// ---------------------------------------------------------------------------

#[test]
fn directive_value_returns_none_when_rest_has_no_separator() {
    // "#TITLEX" shares the "#TITLE" prefix, but the remaining character is
    // neither ':' nor whitespace, so it must not be mistaken for a value.
    assert_eq!(directive_value("#TITLEX", "#TITLE"), None);
}

#[test]
fn directive_value_returns_none_when_line_shorter_than_directive() {
    assert_eq!(directive_value("#T", "#TITLE"), None);
}

#[test]
fn directive_value_extracts_value_after_whitespace_separator() {
    // The whitespace-separated form ("#TITLE Song") is used by some SET.def
    // files; the first whitespace char is consumed as the separator.
    assert_eq!(directive_value("#TITLE My Song", "#TITLE"), Some("My Song"));
}

#[test]
fn directive_value_extracts_value_after_colon_separator() {
    assert_eq!(
        directive_value("#TITLE: My Song", "#TITLE"),
        Some(" My Song")
    );
}

// ---------------------------------------------------------------------------
// canonicalize_existing_ancestor: no parent exists
// ---------------------------------------------------------------------------

#[tokio::test]
async fn canonicalize_existing_ancestor_returns_not_found_when_path_has_no_parent() {
    // An empty path does not canonicalize and has no parent, so the helper
    // must surface NotFound (via the `parent() == None` branch) rather than
    // looping forever.
    let result = canonicalize_existing_ancestor("").await;
    assert!(
        matches!(result, Err(DesktopError::Io(ref io)) if io.kind() == std::io::ErrorKind::NotFound),
        "expected NotFound, got {result:?}"
    );
}

// ---------------------------------------------------------------------------
// #[tauri::command] wrappers — exercise the State<'_, WorkspaceRootState>
// extraction path via tauri::test::mock_app(). The underlying
// *_with_workspace_state functions are already tested above; these tests
// cover the thin wrapper bodies (State deref + return wrapping).
// ---------------------------------------------------------------------------

fn mock_app_with_workspace(root: &std::path::Path) -> tauri::App<tauri::test::MockRuntime> {
    let app = tauri::test::mock_app();
    app.manage(managed_workspace_state(root));
    app
}

#[tokio::test]
async fn path_exists_command_wrapper_confirms_existing_file() {
    let root = tempdir().expect("tempdir");
    fs::write(root.path().join("song.dtx"), "#TITLE: Song")
        .await
        .expect("write");
    let app = mock_app_with_workspace(root.path());
    let state = app.state::<WorkspaceRootState>();
    let root_path = root.path().to_string_lossy().into_owned();

    let result = path_exists(state, root_path, vec!["song.dtx".to_string()])
        .await
        .expect("command result");

    assert!(result.exists);
    assert_eq!(result.error, None);
}

#[tokio::test]
async fn list_directories_command_wrapper_returns_sorted_names() {
    let root = tempdir().expect("tempdir");
    fs::create_dir(root.path().join("b"))
        .await
        .expect("mkdir b");
    fs::create_dir(root.path().join("a"))
        .await
        .expect("mkdir a");
    let app = mock_app_with_workspace(root.path());
    let state = app.state::<WorkspaceRootState>();
    let root_path = root.path().to_string_lossy().into_owned();

    let result = list_directories(state, root_path)
        .await
        .expect("directories");

    assert_eq!(result, vec!["a".to_string(), "b".to_string()]);
}

#[tokio::test]
async fn list_directory_command_wrapper_returns_entries_envelope() {
    let root = tempdir().expect("tempdir");
    fs::create_dir(root.path().join("sub"))
        .await
        .expect("mkdir");
    fs::write(root.path().join("a.dtx"), "#TITLE: A")
        .await
        .expect("write");
    let app = mock_app_with_workspace(root.path());
    let state = app.state::<WorkspaceRootState>();
    let root_path = root.path().to_string_lossy().into_owned();

    let result = list_directory(state, root_path)
        .await
        .expect("directory envelope");

    let files = result["files"].as_array().expect("files array");
    assert_eq!(files.len(), 2);
    assert_eq!(result["error"], serde_json::Value::Null);
}

#[tokio::test]
async fn list_files_command_wrapper_returns_files_envelope() {
    let root = tempdir().expect("tempdir");
    fs::write(root.path().join("song.dtx"), "#TITLE: Song")
        .await
        .expect("write");
    let app = mock_app_with_workspace(root.path());
    let state = app.state::<WorkspaceRootState>();
    let root_path = root.path().to_string_lossy().into_owned();

    let result = list_files(state, root_path).await.expect("files envelope");

    assert_eq!(result.files.len(), 1);
    assert_eq!(result.files[0].file_name, "song.dtx");
    assert_eq!(result.error, None);
}

#[tokio::test]
async fn read_file_command_wrapper_returns_raw_bytes_for_dtx_file() {
    let root = tempdir().expect("tempdir");
    let file = root.path().join("song.dtx");
    let (bytes, _, _) = encoding_rs::SHIFT_JIS.encode("#TITLE: Test Song\n#BPM: 120\n");
    fs::write(&file, &bytes).await.expect("write");
    let app = mock_app_with_workspace(root.path());
    let state = app.state::<WorkspaceRootState>();

    let result = read_file(state, file.to_string_lossy().into_owned())
        .await
        .expect("command result");

    match result {
        ReadFileResult::Binary { content } => assert_eq!(content, bytes.to_vec()),
        other => panic!("expected raw binary result, got {other:?}"),
    }
}

#[tokio::test]
async fn load_tree_structure_command_wrapper_returns_dtx_folders() {
    let root = tempdir().expect("tempdir");
    let song = root.path().join("DTXFiles.Test");
    fs::create_dir(&song).await.expect("mkdir");
    fs::write(song.join("main.dtx"), "#TITLE: Chart")
        .await
        .expect("dtx");
    let app = mock_app_with_workspace(root.path());
    let state = app.state::<WorkspaceRootState>();
    let root_path = root.path().to_string_lossy().into_owned();

    let result = load_tree_structure(state, root_path, vec![])
        .await
        .expect("tree");

    assert_eq!(result.len(), 1);
    assert_eq!(result[0].name, "DTXFiles.Test");
    assert!(result[0].contains_dtx_files);
}

#[test]
fn strip_windows_verbatim_prefix_normalizes_drive_and_unc_paths() {
    assert_eq!(
        strip_windows_verbatim_prefix(r"\\?\C:\Users\runneradmin\AppData\Local\Temp\ws"),
        r"C:\Users\runneradmin\AppData\Local\Temp\ws"
    );
    assert_eq!(
        strip_windows_verbatim_prefix(r"\\?\UNC\server\share\workspace"),
        r"\\server\share\workspace"
    );
    assert_eq!(
        strip_windows_verbatim_prefix(r"C:\Users\runneradmin\ws"),
        r"C:\Users\runneradmin\ws"
    );
    assert_eq!(
        strip_windows_verbatim_prefix(r"\\?\Volume{1234}\foo"),
        r"\\?\Volume{1234}\foo"
    );
    let long_tail = format!(r"C:\{}", "a".repeat(260));
    let long_verbatim = format!(r"\\?\{long_tail}");
    assert_eq!(strip_windows_verbatim_prefix(&long_verbatim), long_verbatim);
}

#[test]
fn strip_windows_verbatim_prefix_preserves_normalization_sensitive_paths() {
    // Win32 resolves non-verbatim paths through normalization that strips
    // trailing periods/spaces and redirects DOS device names, so dropping
    // `\\?\` would silently retarget these paths.
    for verbatim in [
        r"\\?\C:\music\song.",
        r"\\?\C:\music\trailing ",
        r"\\?\C:\music\a.dtx\song.",
        r"\\?\C:\devices\NUL",
        r"\\?\C:\devices\nul.txt",
        r"\\?\C:\devices\COM1",
        r"\\?\UNC\server\share\song.",
    ] {
        assert_eq!(strip_windows_verbatim_prefix(verbatim), verbatim);
    }
    // Interior periods/spaces that Win32 preserves still simplify.
    assert_eq!(
        strip_windows_verbatim_prefix(r"\\?\C:\music\song.dtx"),
        r"C:\music\song.dtx"
    );
    assert_eq!(
        strip_windows_verbatim_prefix(r"\\?\C:\music\my song"),
        r"C:\music\my song"
    );
}
