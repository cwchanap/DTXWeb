use crate::api_contracts::{
    CreateLinkedDraftInput, CreateLinkedDraftResult, DriveBackupDiscoveryResult,
    DriveBackupStatusInfo, DriveFolderCandidate, DrivePublishArchive, LinkBackupFolderResult,
    SimfileDriveBackupInfo, SimfilePublicationInfo, SimfilePublicationResult,
};
use crate::auth::AuthState;
pub(crate) use crate::device_auth::api_base_url_from_values;
use crate::error::{DesktopError, Result};
use crate::google_drive::{DriveMetadataError, ExpectedPreviousDriveFile, OwnerDriveSimfile};
use crate::workspace::WorkspaceRootState;
use reqwest::multipart::{Form, Part};
use serde_json::{json, Value};
use std::time::Duration;
use tauri::{AppHandle, Manager, Runtime, State};
use tokio::fs;

const API_REQUEST_TIMEOUT_MS: u64 = 30_000;

const SIMFILE_FULL_FRAGMENT: &str = include_str!("../graphql/simfiles/simfile-full.graphql");

const GET_SIMFILE_WITH_FILES_QUERY: &str = r#"
query GetSimfileWithFiles($id: ID!) {
  simfile(id: $id) {
    ...DesktopSimfileFull
    files {
      key
      size
      uploaded
    }
  }
}
"#;

const SIMFILE_SEARCH_QUERY: &str = r#"
query SimfileSearch($query: String!, $excludeIds: [ID!], $limit: Int) {
  simfileSearch(query: $query, excludeIds: $excludeIds, limit: $limit) {
    id
    title
    artist
    bpm
    isPublished
  }
}
"#;

const OWNER_DRIVE_SIMFILE_QUERY: &str = r#"
query OwnerDriveSimfile($id: ID!) {
  simfile(id: $id) {
    id
    title
    userId
    googleDriveFileId
    downloadUrl
  }
}
"#;

const UPDATE_SIMFILE_DRIVE_FILE_MUTATION: &str = r#"
mutation UpdateSimfileDriveFileGuarded($id: ID!, $googleDriveFileId: String!, $downloadUrl: String!, $expectedPreviousDriveFileId: String, $expectNoExistingDriveFile: Boolean) {
  updateSimfileDriveFileGuarded(
    id: $id
    googleDriveFileId: $googleDriveFileId
    downloadUrl: $downloadUrl
    expectedPreviousDriveFileId: $expectedPreviousDriveFileId
    expectNoExistingDriveFile: $expectNoExistingDriveFile
  ) {
    id
    title
    userId
    googleDriveFileId
    downloadUrl
  }
}
"#;

const SIMFILE_CHARTS_QUERY: &str = r#"
query SimfileCharts($id: ID!) {
  simfile(id: $id) {
    dtxFiles {
      id
      label
      level
    }
  }
}
"#;

const UPLOAD_SCORES_MUTATION: &str = r#"
mutation UploadScores($input: UploadScoresInput!) {
  uploadScores(input: $input) {
    updatedCharts
    insertedScores
    skipped {
      chartId
      reason
    }
  }
}
"#;

const DRIVE_BACKUP_STATUS_QUERY: &str =
    include_str!("../graphql/drive-backup/drive-backup-status.graphql");

const DISCOVER_BACKUP_FOLDERS_QUERY: &str =
    include_str!("../graphql/drive-backup/discover-backup-folders.graphql");

const SIMFILE_DRIVE_BACKUP_QUERY: &str =
    include_str!("../graphql/drive-backup/simfile-drive-backup.graphql");

/// API-side discovery path cap mirrored natively: larger batches are sent
/// as sequential chunks, which must not mix server setting snapshots. The
/// bound keeps one Worker invocation's folder listings well below the
/// Workers subrequest limit even for deep, mostly-unique path prefixes.
const DISCOVERY_CHUNK_SIZE: usize = 100;

const LINK_BACKUP_FOLDER_MUTATION: &str =
    include_str!("../graphql/drive-backup/link-backup-folder.graphql");

const UNLINK_BACKUP_FOLDER_MUTATION: &str =
    include_str!("../graphql/drive-backup/unlink-backup-folder.graphql");

const CREATE_LINKED_DRAFT_MUTATION: &str =
    include_str!("../graphql/drive-backup/create-linked-draft.graphql");

const PUBLISH_SIMFILE_MUTATION: &str =
    include_str!("../graphql/drive-backup/publish-simfile.graphql");

const SIMFILE_PUBLICATION_QUERY: &str =
    include_str!("../graphql/drive-backup/simfile-publication.graphql");

#[derive(Debug, Clone, PartialEq)]
pub enum ApiResultValue {
    Success {
        data: Value,
    },
    Failure {
        error: String,
        code: Option<String>,
        /// GraphQL `extensions.existingSimfileId` when the server sent one
        /// (HPA-1191 structured CONFLICTs name an owned holder row).
        existing_simfile_id: Option<String>,
    },
}

impl ApiResultValue {
    pub(crate) fn success_data(self) -> std::result::Result<Value, (String, Option<String>)> {
        match self {
            ApiResultValue::Success { data } => Ok(data),
            ApiResultValue::Failure { error, code, .. } => Err((error, code)),
        }
    }
}

pub(crate) fn api_base_url_from_env() -> Result<String> {
    api_base_url_from_values(config_env!("VITE_DTX_API_URL").as_deref())
}

fn bucket_base_url_from_env() -> Result<String> {
    let url = config_env!("PUBLIC_SIMFILE_BUCKET_URL").ok_or_else(|| {
        DesktopError::Message(
            "PUBLIC_SIMFILE_BUCKET_URL environment variable is not set".to_string(),
        )
    })?;
    Ok(url.trim().trim_end_matches('/').to_string())
}

pub(crate) async fn current_session_token(state: &AuthState) -> Result<String> {
    state.current_session_token().await
}

pub(crate) fn graphql_document(operation: &str) -> String {
    format!("{SIMFILE_FULL_FRAGMENT}\n{operation}")
}

fn api_failure(error: impl Into<String>) -> Value {
    json!({ "success": false, "error": error.into() })
}

fn api_success(data: Value) -> Value {
    json!({ "success": true, "data": data })
}

fn reqwest_client() -> std::result::Result<reqwest::Client, reqwest::Error> {
    reqwest::Client::builder()
        .timeout(Duration::from_millis(API_REQUEST_TIMEOUT_MS))
        .build()
}

pub async fn run_graphql_value(
    base_url: &str,
    token: &str,
    query: &str,
    variables: Value,
) -> ApiResultValue {
    let client = match reqwest_client() {
        Ok(client) => client,
        Err(error) => {
            return ApiResultValue::Failure {
                error: error.to_string(),
                code: None,
                existing_simfile_id: None,
            }
        }
    };

    run_graphql_value_with_client(client, base_url, token, query, variables).await
}

async fn run_graphql_value_with_client(
    client: reqwest::Client,
    base_url: &str,
    token: &str,
    query: &str,
    variables: Value,
) -> ApiResultValue {
    let endpoint = format!("{}/graphql", base_url.trim_end_matches('/'));
    let response = client
        .post(endpoint)
        .bearer_auth(token)
        .header(reqwest::header::USER_AGENT, "DTXDesktopApp")
        .header("X-Requested-With", "DTXDesktopApp")
        .json(&json!({ "query": query, "variables": variables }))
        .send()
        .await;

    let response = match response {
        Ok(response) => response,
        Err(error) if error.is_timeout() => {
            return ApiResultValue::Failure {
                error: format!("Request timed out after {API_REQUEST_TIMEOUT_MS}ms"),
                code: None,
                existing_simfile_id: None,
            }
        }
        Err(error) => {
            return ApiResultValue::Failure {
                error: error.to_string(),
                code: None,
                existing_simfile_id: None,
            }
        }
    };

    let status = response.status();
    let status_text = status
        .canonical_reason()
        .map(str::to_string)
        .unwrap_or_else(|| format!("HTTP {}", status.as_u16()));

    let body = match response.json::<Value>().await {
        Ok(body) => body,
        Err(_) if !status.is_success() => {
            return ApiResultValue::Failure {
                error: status_text,
                code: None,
                existing_simfile_id: None,
            }
        }
        Err(error) => {
            return ApiResultValue::Failure {
                error: error.to_string(),
                code: None,
                existing_simfile_id: None,
            }
        }
    };

    if !status.is_success() {
        let error = body
            .get("error")
            .and_then(Value::as_str)
            .or_else(|| body.get("message").and_then(Value::as_str))
            .map(str::to_string)
            .unwrap_or_else(|| format!("HTTP {}", status.as_u16()));
        return ApiResultValue::Failure {
            error,
            code: None,
            existing_simfile_id: None,
        };
    }

    if let Some(error) = body
        .get("errors")
        .and_then(Value::as_array)
        .and_then(|errors| errors.first())
    {
        let message = error
            .get("message")
            .and_then(Value::as_str)
            .unwrap_or("GraphQL error");
        let code = error
            .pointer("/extensions/code")
            .and_then(Value::as_str)
            .map(str::to_string);
        let formatted = code
            .as_ref()
            .map(|code| format!("{code}: {message}"))
            .unwrap_or_else(|| message.to_string());
        let existing_simfile_id = error
            .pointer("/extensions/existingSimfileId")
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
            .map(str::to_string);
        return ApiResultValue::Failure {
            error: formatted,
            code,
            existing_simfile_id,
        };
    }

    ApiResultValue::Success {
        data: body.get("data").cloned().unwrap_or(Value::Null),
    }
}

fn owner_drive_simfile_from_graphql(
    simfile: &Value,
    expected_simfile_id: &str,
    authenticated_user_id: &str,
) -> std::result::Result<OwnerDriveSimfile, DriveMetadataError> {
    let id = simfile
        .get("id")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .ok_or(DriveMetadataError::InvalidResponse)?;
    let title = simfile
        .get("title")
        .and_then(Value::as_str)
        .ok_or(DriveMetadataError::InvalidResponse)?;
    let owner_id = simfile
        .get("userId")
        .and_then(Value::as_str)
        .filter(|value| !value.trim().is_empty())
        .ok_or(DriveMetadataError::InvalidResponse)?;
    let google_drive_file_id = required_nullable_owner_string(simfile, "googleDriveFileId")?;
    let download_url = required_nullable_owner_string(simfile, "downloadUrl")?;

    if id != expected_simfile_id {
        return Err(DriveMetadataError::InvalidResponse);
    }
    if owner_id != authenticated_user_id {
        return Err(DriveMetadataError::DefinitiveUnavailable);
    }

    Ok(OwnerDriveSimfile {
        id: id.to_string(),
        title: title.to_string(),
        google_drive_file_id,
        download_url,
    })
}

fn required_nullable_owner_string(
    simfile: &Value,
    field: &str,
) -> std::result::Result<Option<String>, DriveMetadataError> {
    match simfile.get(field) {
        Some(Value::Null) => Ok(None),
        Some(Value::String(value)) => Ok(Some(value.clone())),
        Some(_) | None => Err(DriveMetadataError::InvalidResponse),
    }
}

pub(crate) async fn fetch_owner_drive_simfile_impl(
    base_url: &str,
    token: &str,
    simfile_id: &str,
    authenticated_user_id: &str,
) -> std::result::Result<OwnerDriveSimfile, DriveMetadataError> {
    let data = drive_metadata_graphql_data(
        base_url,
        token,
        OWNER_DRIVE_SIMFILE_QUERY,
        json!({ "id": simfile_id }),
    )
    .await?;
    let simfile = data
        .get("simfile")
        .ok_or(DriveMetadataError::InvalidResponse)?;
    if simfile.is_null() {
        return Err(DriveMetadataError::DefinitiveUnavailable);
    }
    owner_drive_simfile_from_graphql(simfile, simfile_id, authenticated_user_id)
}

pub(crate) async fn update_drive_file_impl(
    base_url: &str,
    token: &str,
    simfile_id: &str,
    drive_file_id: &str,
    download_url: &str,
    authenticated_user_id: &str,
    expected_previous: Option<&ExpectedPreviousDriveFile>,
) -> std::result::Result<OwnerDriveSimfile, DriveMetadataError> {
    let (expected_previous_drive_file_id, expect_no_existing_drive_file) = match expected_previous {
        Some(ExpectedPreviousDriveFile::None) => (None, Some(true)),
        Some(ExpectedPreviousDriveFile::DriveFile(id)) => (Some(id.as_str()), None),
        None => (None, None),
    };
    let data = drive_metadata_graphql_data(
        base_url,
        token,
        UPDATE_SIMFILE_DRIVE_FILE_MUTATION,
        json!({
            "id": simfile_id,
            "googleDriveFileId": drive_file_id,
            "downloadUrl": download_url,
            "expectedPreviousDriveFileId": expected_previous_drive_file_id,
            "expectNoExistingDriveFile": expect_no_existing_drive_file,
        }),
    )
    .await?;
    let value = data
        .get("updateSimfileDriveFileGuarded")
        .ok_or(DriveMetadataError::InvalidResponse)?;
    if value.is_null() {
        return Err(DriveMetadataError::DefinitiveUnavailable);
    }
    let simfile = owner_drive_simfile_from_graphql(value, simfile_id, authenticated_user_id)?;

    if simfile.id != simfile_id
        || simfile.google_drive_file_id.as_deref() != Some(drive_file_id)
        || simfile.download_url.as_deref() != Some(download_url)
    {
        return Err(DriveMetadataError::InvalidResponse);
    }

    Ok(simfile)
}

async fn authenticated_user_id(
    auth: &AuthState,
) -> std::result::Result<String, DriveMetadataError> {
    auth.current_user_id()
        .await
        .filter(|user_id| !user_id.is_empty())
        .ok_or(DriveMetadataError::Authentication)
}

pub(crate) async fn fetch_owner_drive_simfile<R: Runtime>(
    auth: &AuthState,
    _app: &AppHandle<R>,
    simfile_id: &str,
) -> std::result::Result<OwnerDriveSimfile, DriveMetadataError> {
    let base_url = api_base_url_from_env().map_err(|_| DriveMetadataError::LocalState)?;
    let token = current_session_token(auth)
        .await
        .map_err(classify_metadata_auth_error)?;
    let user_id = authenticated_user_id(auth).await?;
    fetch_owner_drive_simfile_impl(&base_url, &token, simfile_id, &user_id).await
}

pub(crate) async fn update_drive_file<R: Runtime>(
    auth: &AuthState,
    _app: &AppHandle<R>,
    simfile_id: &str,
    drive_file_id: &str,
    download_url: &str,
    expected_previous: Option<&ExpectedPreviousDriveFile>,
) -> std::result::Result<OwnerDriveSimfile, DriveMetadataError> {
    let base_url = api_base_url_from_env().map_err(|_| DriveMetadataError::LocalState)?;
    let token = current_session_token(auth)
        .await
        .map_err(classify_metadata_auth_error)?;
    let user_id = authenticated_user_id(auth).await?;
    update_drive_file_impl(
        &base_url,
        &token,
        simfile_id,
        drive_file_id,
        download_url,
        &user_id,
        expected_previous,
    )
    .await
}

fn classify_metadata_auth_error(error: DesktopError) -> DriveMetadataError {
    let message = error.to_string().to_ascii_lowercase();
    if message.contains("network") || message.contains("timed out") || message.contains("timeout") {
        DriveMetadataError::Network
    } else {
        DriveMetadataError::Authentication
    }
}

async fn drive_metadata_graphql_data(
    base_url: &str,
    token: &str,
    query: &str,
    variables: Value,
) -> std::result::Result<Value, DriveMetadataError> {
    let client = reqwest_client().map_err(|_| DriveMetadataError::LocalState)?;
    let endpoint = format!("{}/graphql", base_url.trim_end_matches('/'));
    let response = client
        .post(endpoint)
        .bearer_auth(token)
        .header(reqwest::header::USER_AGENT, "DTXDesktopApp")
        .header("X-Requested-With", "DTXDesktopApp")
        .json(&json!({ "query": query, "variables": variables }))
        .send()
        .await
        .map_err(|_| DriveMetadataError::Network)?;
    let status = response.status();
    if matches!(status.as_u16(), 401 | 403) {
        return Err(DriveMetadataError::Authentication);
    }
    if status.is_server_error() {
        return Err(DriveMetadataError::ServiceUnavailable);
    }
    if matches!(status.as_u16(), 429 | 408) {
        return Err(DriveMetadataError::ServiceUnavailable);
    }
    if !status.is_success() {
        return Err(DriveMetadataError::InvalidResponse);
    }
    let body = response
        .json::<Value>()
        .await
        .map_err(|_| DriveMetadataError::InvalidResponse)?;
    if let Some(error) = body
        .get("errors")
        .and_then(Value::as_array)
        .and_then(|errors| errors.first())
    {
        let code = error
            .pointer("/extensions/code")
            .and_then(Value::as_str)
            .unwrap_or_default();
        return Err(match code {
            "NOT_FOUND" => DriveMetadataError::DefinitiveUnavailable,
            "DRIVE_BINDING_MISMATCH" => DriveMetadataError::BindingMismatch,
            "FORBIDDEN" | "UNAUTHENTICATED" => DriveMetadataError::Authentication,
            "INTERNAL_SERVER_ERROR" | "SERVICE_UNAVAILABLE" => {
                DriveMetadataError::ServiceUnavailable
            }
            _ => DriveMetadataError::InvalidResponse,
        });
    }
    body.get("data")
        .cloned()
        .filter(Value::is_object)
        .ok_or(DriveMetadataError::InvalidResponse)
}

pub(crate) async fn graphql_data_with_url(
    base_url: &str,
    token: &str,
    query: &str,
    variables: Value,
) -> Result<Value> {
    run_graphql_value(base_url, token, query, variables)
        .await
        .success_data()
        .map_err(|(error, _)| DesktopError::Message(error))
}

pub(crate) async fn graphql_result_with_url(
    base_url: &str,
    token: &str,
    query: &str,
    variables: Value,
) -> Result<ApiResultValue> {
    Ok(run_graphql_value(base_url, token, query, variables).await)
}

pub(crate) async fn upload_bytes_to_api(
    base_url: &str,
    token: &str,
    bytes: Vec<u8>,
    upload_name: &str,
    simfile_id: &str,
    content_type: Option<&str>,
) -> Value {
    let mut part = Part::bytes(bytes).file_name(upload_name.to_string());
    if let Some(content_type) = content_type {
        match part.mime_str(content_type) {
            Ok(typed_part) => part = typed_part,
            Err(error) => return api_failure(error.to_string()),
        }
    }

    let form = Form::new()
        .part("file", part)
        .text("simFileId", simfile_id.to_string());

    upload_form_to_api(base_url, token, form).await
}

async fn upload_form_to_api(base_url: &str, token: &str, form: Form) -> Value {
    let client = match reqwest_client() {
        Ok(client) => client,
        Err(error) => return api_failure(error.to_string()),
    };
    upload_form_to_api_with_client(client, base_url, token, form).await
}

/// Injectable-client variant of `upload_form_to_api` — mirrors the
/// `run_graphql_value` / `run_graphql_value_with_client` split so timeout
/// tests can pass a short-timeout client instead of waiting the full
/// production `API_REQUEST_TIMEOUT_MS`.
async fn upload_form_to_api_with_client(
    client: reqwest::Client,
    base_url: &str,
    token: &str,
    form: Form,
) -> Value {
    let endpoint = format!("{}/upload", base_url.trim_end_matches('/'));
    let response = client
        .post(endpoint)
        .bearer_auth(token)
        .header(reqwest::header::USER_AGENT, "DTXDesktopApp")
        .header("X-Requested-With", "DTXDesktopApp")
        .multipart(form)
        .send()
        .await;

    let response = match response {
        Ok(response) => response,
        Err(error) if error.is_timeout() => {
            return api_failure(format!(
                "Request timed out after {API_REQUEST_TIMEOUT_MS}ms"
            ));
        }
        Err(error) => return api_failure(error.to_string()),
    };

    let status = response.status();
    let status_text = status
        .canonical_reason()
        .map(str::to_string)
        .unwrap_or_else(|| format!("HTTP {}", status.as_u16()));

    if !status.is_success() {
        let error = match response.json::<Value>().await {
            Ok(body) => body
                .get("error")
                .and_then(Value::as_str)
                .map(str::to_string)
                .unwrap_or_else(|| format!("HTTP {}", status.as_u16())),
            Err(_) => status_text,
        };
        return api_failure(error);
    }

    match response.json::<Value>().await {
        Ok(data) => api_success(data),
        Err(error) => api_failure(error.to_string()),
    }
}

fn upload_name_from_file_name(file_name: &str) -> String {
    if file_name.contains('/') {
        let stripped = file_name.split('/').skip(1).collect::<Vec<_>>().join("/");
        if !stripped.is_empty() {
            return stripped;
        }
    }
    file_name.to_string()
}

pub async fn upload_file_to_api(
    base_url: &str,
    token: &str,
    file_name: &str,
    song_folder_path: &str,
    workspace_root: &str,
    simfile_id: &str,
    target_file_name: Option<&str>,
) -> Value {
    // Enforce song-folder-within-workspace before any file access. Without
    // this, a compromised renderer could pass song_folder_path=/etc and
    // exfiltrate arbitrary readable files to the Drumery API. Routes through
    // the canonical containment primitive so the symlink-safe invariant lives
    // in one tested place.
    let canonical_song_folder = match crate::filesystem::canonicalize_within_workspace(
        song_folder_path,
        Some(workspace_root),
    )
    .await
    {
        Ok(path) => path,
        Err(error) => return api_failure(error.to_string()),
    };
    let containment_song_folder = match fs::canonicalize(&canonical_song_folder).await {
        Ok(path) => path,
        Err(error) => return api_failure(error.to_string()),
    };
    let file_path = canonical_song_folder.join(file_name);
    let canonical_file_path = match fs::canonicalize(&file_path).await {
        Ok(path) => path,
        Err(_) => {
            return api_failure(format!("File not found: {}", file_path.display()));
        }
    };
    if !canonical_file_path.starts_with(&containment_song_folder) {
        return api_failure("File path is outside song folder");
    }

    let bytes = match fs::read(&canonical_file_path).await {
        Ok(bytes) => bytes,
        Err(_) => {
            return api_failure(format!("File not found: {}", file_path.display()));
        }
    };
    // Fall back only for an all-whitespace target; otherwise keep the target
    // verbatim (e.g. a leading-space cloud basename) so the upload lands on
    // the exact object existing references point at.
    let upload_name = target_file_name
        .filter(|name| !name.trim().is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| upload_name_from_file_name(file_name));
    upload_bytes_to_api(base_url, token, bytes, &upload_name, simfile_id, None).await
}

pub(crate) async fn search_cloud_songs_impl(
    base_url: &str,
    token: &str,
    query: String,
    limit: Option<i64>,
    exclude_linked_song_ids: Option<Vec<Value>>,
) -> Result<Value> {
    let exclude_ids = exclude_linked_song_ids
        .unwrap_or_default()
        .into_iter()
        .map(|id| {
            id.as_str()
                .map(str::to_string)
                .unwrap_or_else(|| id.to_string())
        })
        .collect::<Vec<_>>();
    let variables = json!({
        "query": query,
        "limit": limit.unwrap_or(8),
        "excludeIds": if exclude_ids.is_empty() { Value::Null } else { json!(exclude_ids) },
    });

    let result = graphql_result_with_url(base_url, token, SIMFILE_SEARCH_QUERY, variables).await?;
    let data = match result.success_data() {
        Ok(data) => data,
        Err((error, _)) => return Ok(api_failure(error)),
    };

    let rows = data
        .get("simfileSearch")
        .and_then(Value::as_array)
        .map(|songs| {
            songs
                .iter()
                .map(|song| {
                    json!({
                        "id": song["id"],
                        "title": song["title"],
                        "artist": song["artist"],
                        "bpm": song["bpm"],
                        "isPublished": song["isPublished"],
                    })
                })
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();

    Ok(api_success(Value::Array(rows)))
}

#[tauri::command]
pub async fn search_cloud_songs(
    app: AppHandle,
    query: String,
    limit: Option<i64>,
    exclude_linked_song_ids: Option<Vec<Value>>,
) -> Result<Value> {
    let base_url = api_base_url_from_env()?;
    let token = current_session_token(&app.state::<AuthState>()).await?;
    search_cloud_songs_impl(&base_url, &token, query, limit, exclude_linked_song_ids).await
}

pub(crate) async fn fetch_cloud_song_charts_impl(
    base_url: &str,
    token: &str,
    cloud_song_id: Value,
) -> Result<Value> {
    let result = graphql_result_with_url(
        base_url,
        token,
        SIMFILE_CHARTS_QUERY,
        json!({ "id": cloud_song_id.to_string().trim_matches('"') }),
    )
    .await?;
    let data = match result.success_data() {
        Ok(data) => data,
        Err((error, _)) => return Ok(api_failure(error)),
    };
    let Some(simfile) = data.get("simfile").filter(|simfile| !simfile.is_null()) else {
        return Ok(api_failure("Simfile not found"));
    };

    let charts = simfile
        .get("dtxFiles")
        .and_then(Value::as_array)
        .map(|files| {
            files
                .iter()
                .map(|file| {
                    json!({
                        "id": file["id"],
                        "label": file["label"],
                        "level": file["level"],
                    })
                })
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();

    Ok(api_success(Value::Array(charts)))
}

#[tauri::command]
pub async fn fetch_cloud_song_charts(app: AppHandle, cloud_song_id: Value) -> Result<Value> {
    let base_url = api_base_url_from_env()?;
    let token = current_session_token(&app.state::<AuthState>()).await?;
    fetch_cloud_song_charts_impl(&base_url, &token, cloud_song_id).await
}

// ---------------------------------------------------------------------------
// HPA-1191 Drive backup linkage (owner-only GraphQL operations over the
// existing Bearer helpers; no direct renderer fetch, no CORS surface).
// `setDriveBackupRoot` deliberately stays web-only — no command here sets it.
// ---------------------------------------------------------------------------

fn drive_field_error(value: &Value, field: &str) -> DesktopError {
    DesktopError::Message(format!(
        "Invalid Drive backup field {field}: {}",
        value.get(field).unwrap_or(&Value::Null)
    ))
}

fn drive_required_string(value: &Value, field: &str) -> Result<String> {
    value
        .get(field)
        .and_then(Value::as_str)
        .map(str::to_owned)
        .ok_or_else(|| drive_field_error(value, field))
}

fn drive_nullable_string(value: &Value, field: &str) -> Result<Option<String>> {
    match value.get(field) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(text)) => Ok(Some(text.clone())),
        Some(_) => Err(drive_field_error(value, field)),
    }
}

fn drive_required_bool(value: &Value, field: &str) -> Result<bool> {
    value
        .get(field)
        .and_then(Value::as_bool)
        .ok_or_else(|| drive_field_error(value, field))
}

pub(crate) fn drive_backup_status_from_graphql(value: &Value) -> Result<DriveBackupStatusInfo> {
    Ok(DriveBackupStatusInfo {
        status: drive_required_string(value, "status")?,
        has_google_account: drive_required_bool(value, "hasGoogleAccount")?,
        has_drive_readonly_scope: drive_required_bool(value, "hasDriveReadonlyScope")?,
        has_refresh_token: drive_required_bool(value, "hasRefreshToken")?,
        has_usable_access_token: drive_required_bool(value, "hasUsableAccessToken")?,
        google_account_row_id: drive_nullable_string(value, "googleAccountRowId")?,
        backup_root_folder_id: drive_nullable_string(value, "backupRootFolderId")?,
        backup_root_folder_name: drive_nullable_string(value, "backupRootFolderName")?,
    })
}

pub(crate) fn simfile_drive_backup_from_graphql(value: &Value) -> Result<SimfileDriveBackupInfo> {
    Ok(SimfileDriveBackupInfo {
        simfile_id: drive_required_string(value, "simfileId")?,
        folder_id: drive_required_string(value, "folderId")?,
        folder_name: drive_nullable_string(value, "folderName")?,
        status: drive_required_string(value, "status")?,
    })
}

fn discovery_result_from_graphql(value: &Value) -> Result<DriveBackupDiscoveryResult> {
    let candidates = value
        .get("candidates")
        .and_then(Value::as_array)
        .ok_or_else(|| drive_field_error(value, "candidates"))?
        .iter()
        .map(|candidate| {
            Ok(DriveFolderCandidate {
                folder_id: drive_required_string(candidate, "folderId")?,
                folder_name: drive_required_string(candidate, "folderName")?,
                linked_simfile_id: drive_nullable_string(candidate, "linkedSimfileId")?,
            })
        })
        .collect::<Result<Vec<_>>>()?;
    Ok(DriveBackupDiscoveryResult {
        path: drive_required_string(value, "path")?,
        status: drive_required_string(value, "status")?,
        folder_id: drive_nullable_string(value, "folderId")?,
        folder_name: drive_nullable_string(value, "folderName")?,
        linked_simfile_id: drive_nullable_string(value, "linkedSimfileId")?,
        candidates,
    })
}

pub(crate) async fn drive_backup_status_impl(
    base_url: &str,
    token: &str,
    account_id: Option<String>,
) -> Result<DriveBackupStatusInfo> {
    let data = graphql_data_with_url(
        base_url,
        token,
        DRIVE_BACKUP_STATUS_QUERY,
        json!({ "accountId": account_id }),
    )
    .await?;
    let status = data
        .get("driveBackupStatus")
        .filter(|status| !status.is_null())
        .ok_or_else(|| {
            DesktopError::Message("Invalid driveBackupStatus in API response".to_string())
        })?;
    drive_backup_status_from_graphql(status)
}

#[tauri::command]
pub async fn drive_backup_status(
    app: AppHandle,
    account_id: Option<String>,
) -> Result<DriveBackupStatusInfo> {
    let base_url = api_base_url_from_env()?;
    let token = current_session_token(&app.state::<AuthState>()).await?;
    drive_backup_status_impl(&base_url, &token, account_id).await
}

pub(crate) async fn simfile_drive_backup_impl(
    base_url: &str,
    token: &str,
    simfile_id: &str,
) -> Result<Option<SimfileDriveBackupInfo>> {
    let data = graphql_data_with_url(
        base_url,
        token,
        SIMFILE_DRIVE_BACKUP_QUERY,
        json!({ "simfileId": simfile_id }),
    )
    .await?;
    match data.get("simfileDriveBackup") {
        // Explicit JSON null is the API's "no backup linkage" answer.
        Some(Value::Null) => Ok(None),
        // A missing field means server/schema/proxy drift: ownership
        // validation must never read it as "no server link".
        None => Err(DesktopError::Message(
            "Missing simfileDriveBackup in API response".to_string(),
        )),
        Some(backup) => Ok(Some(simfile_drive_backup_from_graphql(backup)?)),
    }
}

#[tauri::command]
pub async fn simfile_drive_backup(
    app: AppHandle,
    simfile_id: String,
) -> Result<Option<SimfileDriveBackupInfo>> {
    let base_url = api_base_url_from_env()?;
    let token = current_session_token(&app.state::<AuthState>()).await?;
    simfile_drive_backup_impl(&base_url, &token, &simfile_id).await
}

/// Computes the POSIX relative path of a local song folder against the native
/// trusted workspace root. The path is canonicalized inside the workspace in
/// Rust (never substring math on renderer input), so traversal/symlink
/// escapes are rejected before anything reaches the API. Only the relative
/// POSIX path is ever sent; absolute paths stay on this machine.
pub(crate) async fn relative_posix_path_within_workspace(
    song_path: &str,
    workspace_root: &std::path::Path,
) -> Result<String> {
    let root_string = workspace_root.to_string_lossy().into_owned();
    let canonical_target =
        crate::filesystem::canonicalize_within_workspace(song_path, Some(&root_string)).await?;
    let canonical_root =
        crate::filesystem::simplify_canonical_path(fs::canonicalize(workspace_root).await?);
    let relative = canonical_target
        .strip_prefix(&canonical_root)
        .map_err(|_| DesktopError::Message("Path is outside the workspace".to_string()))?;
    if relative.as_os_str().is_empty() {
        return Err(DesktopError::Message(
            "Song path is the workspace root itself".to_string(),
        ));
    }
    let mut segments = Vec::new();
    for component in relative.components() {
        let segment = component
            .as_os_str()
            .to_str()
            .ok_or_else(|| DesktopError::Message("Song path is not valid UTF-8".to_string()))?;
        if segment.is_empty() || segment == ".." {
            return Err(DesktopError::Message(
                "Path is outside the workspace".to_string(),
            ));
        }
        segments.push(segment);
    }
    Ok(segments.join("/"))
}

/// Test-only convenience wrapper (the command passes its trusted
/// account/workspace snapshot to the guarded variant directly).
#[cfg(test)]
pub(crate) async fn discover_backup_folders_impl(
    base_url: &str,
    token: &str,
    song_paths: &[String],
    workspace_root: &std::path::Path,
) -> Result<Vec<DriveBackupDiscoveryResult>> {
    discover_backup_folders_impl_guarded(base_url, token, song_paths, workspace_root, None, None)
        .await
}

/// Chunk-guarded discovery: `guard` (when present) is re-evaluated before
/// EVERY chunk against the account/workspace snapshot captured at command
/// start. A change mid-batch aborts with an error instead of merging
/// chunks issued under different roots/accounts into one result set —
/// callers must rediscover under the new snapshot.
///
/// Each chunk response carries the server-side account+root snapshot it was
/// computed against (`discoverBackupFolders` page). The first observed
/// snapshot becomes the reference; every later chunk must match it exactly.
/// A missing/malformed snapshot is treated as a mismatch, never as a
/// disabled guard, so callers rediscover.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn discover_backup_folders_impl_guarded(
    base_url: &str,
    token: &str,
    song_paths: &[String],
    workspace_root: &std::path::Path,
    guard: Option<&(dyn Fn() -> bool + Send + Sync)>,
    settings_snapshot: Option<(&str, &str)>,
) -> Result<Vec<DriveBackupDiscoveryResult>> {
    // Paths that fail native containment never reach the API; they come back
    // per-path INVALID (echoing the local input) so one bad entry cannot
    // poison the whole loaded-library batch.
    let mut results: Vec<Option<DriveBackupDiscoveryResult>> = vec![None; song_paths.len()];
    let mut valid: Vec<(usize, String)> = Vec::new();
    for (index, song_path) in song_paths.iter().enumerate() {
        match relative_posix_path_within_workspace(song_path, workspace_root).await {
            Ok(relative) => valid.push((index, relative)),
            Err(_) => {
                results[index] = Some(DriveBackupDiscoveryResult {
                    path: song_path.clone(),
                    status: "INVALID".to_string(),
                    folder_id: None,
                    folder_name: None,
                    linked_simfile_id: None,
                    candidates: Vec::new(),
                });
            }
        }
    }
    // The API rejects batches over 100 paths (DISCOVERY_MAX_PATHS), so
    // large libraries are sent as sequential chunks of at most that many —
    // one batched GraphQL request per chunk — and merged back by input index.
    // Reference snapshot: the optional expected pair is a strict lower
    // bound; otherwise the first chunk's server snapshot becomes the
    // reference. Later chunks must match exactly.
    let mut reference_snapshot: Option<(String, String)> =
        settings_snapshot.map(|(account, root)| (account.to_string(), root.to_string()));
    for chunk in valid.chunks(DISCOVERY_CHUNK_SIZE) {
        if let Some(guard) = guard {
            if !guard() {
                return Err(DesktopError::Message(
                    "Drive backup account or workspace changed during discovery; retry".to_string(),
                ));
            }
        }
        let paths: Vec<&str> = chunk
            .iter()
            .map(|(_, relative)| relative.as_str())
            .collect();
        let result = graphql_result_with_url(
            base_url,
            token,
            DISCOVER_BACKUP_FOLDERS_QUERY,
            json!({ "paths": paths }),
        )
        .await?;
        let data = match result {
            ApiResultValue::Success { data } => data,
            ApiResultValue::Failure { error, .. } => {
                return Err(DesktopError::Message(error));
            }
        };
        let page = data
            .get("discoverBackupFolders")
            .and_then(Value::as_object)
            .ok_or_else(|| {
                DesktopError::Message("Invalid discoverBackupFolders in API response".to_string())
            })?;
        let chunk_account = page
            .get("googleAccountRowId")
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty());
        let chunk_root = page
            .get("backupRootFolderId")
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty());
        let (Some(chunk_account), Some(chunk_root)) = (chunk_account, chunk_root) else {
            // Missing snapshot is a mismatch: never merge unbound chunks.
            return Err(DesktopError::Message(
                "Drive backup configuration unavailable during discovery; retry".to_string(),
            ));
        };
        match &reference_snapshot {
            Some((expected_account, expected_root))
                if expected_account == chunk_account && expected_root == chunk_root => {}
            Some(_) => {
                return Err(DesktopError::Message(
                    "Drive backup configuration changed during discovery; retry".to_string(),
                ));
            }
            None => {
                reference_snapshot = Some((chunk_account.to_string(), chunk_root.to_string()));
            }
        }
        let rows = page
            .get("results")
            .and_then(Value::as_array)
            .ok_or_else(|| {
                DesktopError::Message("Invalid discoverBackupFolders in API response".to_string())
            })?;
        if rows.len() != chunk.len() {
            return Err(DesktopError::Message(
                "Invalid discoverBackupFolders in API response".to_string(),
            ));
        }
        for ((index, _), row) in chunk.iter().zip(rows.iter()) {
            results[*index] = Some(discovery_result_from_graphql(row)?);
        }
    }
    Ok(results
        .into_iter()
        .map(|result| result.expect("every discovery slot filled"))
        .collect())
}

#[tauri::command]
pub async fn discover_backup_folders(
    app: AppHandle,
    state: State<'_, WorkspaceRootState>,
    song_paths: Vec<String>,
) -> Result<Vec<DriveBackupDiscoveryResult>> {
    let workspace_root = state.current()?;
    let base_url = api_base_url_from_env()?;
    // One locked snapshot binds the whole batch: token owner/generation
    // plus this trusted root. Re-checked before every chunk below.
    let auth_state = app.state::<AuthState>();
    let (token, epoch) = auth_state.current_session_token_and_epoch().await?;
    let generation = epoch.generation();
    let auth_snapshot = (*auth_state).clone();
    let workspace_snapshot: &WorkspaceRootState = &state;
    let root_snapshot = workspace_root.clone();
    let guard = move || {
        auth_snapshot.matches_generation(generation)
            && workspace_snapshot
                .current_optional()
                .as_deref()
                .is_some_and(|current| current == root_snapshot.as_path())
    };
    // Server-side account/root snapshots arrive in each discovery chunk
    // response; the first becomes the reference and every later chunk must
    // match exactly (missing snapshots are rejected). No separate status
    // round trip is needed.
    discover_backup_folders_impl_guarded(
        &base_url,
        &token,
        &song_paths,
        &workspace_root,
        Some(&guard),
        None,
    )
    .await
}

pub(crate) async fn link_backup_folder_impl(
    base_url: &str,
    token: &str,
    simfile_id: &str,
    folder_id: &str,
    replace: bool,
) -> Result<LinkBackupFolderResult> {
    let result = graphql_result_with_url(
        base_url,
        token,
        LINK_BACKUP_FOLDER_MUTATION,
        json!({ "simfileId": simfile_id, "folderId": folder_id, "replace": replace }),
    )
    .await?;
    let existing_simfile_id = match &result {
        ApiResultValue::Failure {
            existing_simfile_id,
            ..
        } => existing_simfile_id.clone(),
        ApiResultValue::Success { .. } => None,
    };
    match result.success_data() {
        Ok(data) => {
            let backup = data
                .get("linkBackupFolder")
                .filter(|backup| !backup.is_null())
                .ok_or_else(|| {
                    DesktopError::Message("Invalid linkBackupFolder in API response".to_string())
                })?;
            Ok(LinkBackupFolderResult {
                success: true,
                data: Some(simfile_drive_backup_from_graphql(backup)?),
                error: None,
                code: None,
                existing_simfile_id: None,
            })
        }
        Err((error, code)) => Ok(LinkBackupFolderResult {
            success: false,
            data: None,
            error: Some(error),
            code,
            existing_simfile_id,
        }),
    }
}

#[tauri::command]
pub async fn link_backup_folder(
    app: AppHandle,
    simfile_id: String,
    folder_id: String,
    replace: bool,
) -> Result<LinkBackupFolderResult> {
    let base_url = api_base_url_from_env()?;
    let token = current_session_token(&app.state::<AuthState>()).await?;
    link_backup_folder_impl(&base_url, &token, &simfile_id, &folder_id, replace).await
}

pub(crate) async fn unlink_backup_folder_impl(
    base_url: &str,
    token: &str,
    simfile_id: &str,
) -> Result<bool> {
    let data = graphql_data_with_url(
        base_url,
        token,
        UNLINK_BACKUP_FOLDER_MUTATION,
        json!({ "simfileId": simfile_id }),
    )
    .await?;
    if data.get("unlinkBackupFolder").is_none() {
        return Err(DesktopError::Message(
            "Invalid unlinkBackupFolder in API response".to_string(),
        ));
    }
    Ok(true)
}

#[tauri::command]
pub async fn unlink_backup_folder(app: AppHandle, simfile_id: String) -> Result<bool> {
    let base_url = api_base_url_from_env()?;
    let token = current_session_token(&app.state::<AuthState>()).await?;
    unlink_backup_folder_impl(&base_url, &token, &simfile_id).await
}

/// Metadata-only draft creation. Unlike `create_simfile_record_impl` this
/// never reads local files and never uploads previews — the input carries no
/// song path at all.
pub(crate) async fn create_linked_draft_impl(
    base_url: &str,
    token: &str,
    draft: CreateLinkedDraftInput,
) -> Result<CreateLinkedDraftResult> {
    let result = run_graphql_value(
        base_url,
        token,
        &graphql_document(CREATE_LINKED_DRAFT_MUTATION),
        json!({
            "title": draft.title,
            "artist": draft.artist,
            "bpm": draft.bpm,
            "displayId": draft.display_id,
            "folderId": draft.folder_id,
            "dtxFiles": draft.levels,
            "publishDate": draft.publish_date,
            "downloadUrl": draft.download_url,
            "videoPreviewUrl": draft.video_preview_url,
        }),
    )
    .await;
    let existing_simfile_id = match &result {
        ApiResultValue::Failure {
            existing_simfile_id,
            ..
        } => existing_simfile_id.clone(),
        ApiResultValue::Success { .. } => None,
    };
    let data = match result.success_data() {
        Ok(data) => data,
        Err((error, code)) => {
            return Ok(CreateLinkedDraftResult {
                success: false,
                simfile_id: None,
                data: None,
                error: Some(error),
                code,
                existing_simfile_id,
            });
        }
    };
    let simfile = data
        .get("createLinkedDraft")
        .filter(|simfile| !simfile.is_null())
        .ok_or_else(|| {
            DesktopError::Message("Invalid createLinkedDraft in API response".to_string())
        })?;
    let parsed = crate::simfile::native_simfile_from_graphql(simfile)?;
    let simfile_id = parsed.id.to_string();
    Ok(CreateLinkedDraftResult {
        success: true,
        simfile_id: Some(simfile_id),
        data: Some(parsed),
        error: None,
        code: None,
        existing_simfile_id: None,
    })
}

#[tauri::command]
pub async fn create_linked_draft(
    app: AppHandle,
    draft: CreateLinkedDraftInput,
    expected_owner_id: String,
) -> Result<CreateLinkedDraftResult> {
    let base_url = api_base_url_from_env()?;
    // Atomically bind the bearer to the expected owner from the same
    // native session snapshot: a switch between the renderer invoke and
    // token acquisition refuses here instead of creating under the new
    // account while pending recovery stays bound to the old one.
    let token = app
        .state::<AuthState>()
        .current_session_token_for_user(&expected_owner_id)
        .await?;
    create_linked_draft_impl(&base_url, &token, draft).await
}

fn drive_required_count(value: &Value, field: &str) -> Result<u32> {
    value
        .get(field)
        .and_then(Value::as_u64)
        .and_then(|count| u32::try_from(count).ok())
        .ok_or_else(|| drive_field_error(value, field))
}

fn drive_required_string_list(value: &Value, field: &str) -> Result<Vec<String>> {
    value
        .get(field)
        .and_then(Value::as_array)
        .ok_or_else(|| drive_field_error(value, field))?
        .iter()
        .map(|item| {
            item.as_str()
                .map(str::to_owned)
                .ok_or_else(|| drive_field_error(value, field))
        })
        .collect()
}

fn simfile_publication_from_graphql(value: &Value) -> Result<SimfilePublicationInfo> {
    Ok(SimfilePublicationInfo {
        status: drive_nullable_string(value, "status")?,
        error_code: drive_nullable_string(value, "errorCode")?,
        error_paths: drive_required_string_list(value, "errorPaths")?,
        error_path_count: drive_required_count(value, "errorPathCount")?,
        published_at: drive_nullable_string(value, "publishedAt")?,
        archive_file_id: drive_nullable_string(value, "archiveFileId")?,
        can_publish: drive_required_bool(value, "canPublish")?,
        is_republish: drive_required_bool(value, "isRepublish")?,
    })
}

fn simfile_publication_failure(error: String, code: Option<String>) -> SimfilePublicationResult {
    SimfilePublicationResult {
        success: false,
        data: None,
        error: Some(error),
        code,
    }
}

pub(crate) async fn publish_simfile_impl(
    base_url: &str,
    token: &str,
    simfile_id: &str,
    expected_download_url: Option<String>,
    archive: Option<DrivePublishArchive>,
) -> Result<SimfilePublicationResult> {
    let result = run_graphql_value(
        base_url,
        token,
        PUBLISH_SIMFILE_MUTATION,
        // The server refuses an omitted expectedDownloadUrl, so a song with no
        // link sends an explicit null instead of leaving the key out.
        json!({
            "id": simfile_id,
            "expectedDownloadUrl": expected_download_url,
            "archive": archive,
        }),
    )
    .await;
    match result.success_data() {
        Ok(data) => {
            let publication = data
                .get("publishSimfile")
                .filter(|publication| !publication.is_null())
                .ok_or_else(|| {
                    DesktopError::Message("Invalid publishSimfile in API response".to_string())
                })?;
            Ok(SimfilePublicationResult {
                success: true,
                data: Some(simfile_publication_from_graphql(publication)?),
                error: None,
                code: None,
            })
        }
        Err((error, code)) => Ok(simfile_publication_failure(error, code)),
    }
}

#[tauri::command]
pub async fn publish_simfile(
    app: AppHandle,
    simfile_id: String,
    expected_download_url: Option<String>,
    archive: Option<DrivePublishArchive>,
    expected_owner_id: String,
) -> Result<SimfilePublicationResult> {
    let base_url = api_base_url_from_env()?;
    // Bound to the expected owner exactly as create_linked_draft is: a
    // switch between the renderer invoke and token acquisition refuses here.
    let token = app
        .state::<AuthState>()
        .current_session_token_for_user(&expected_owner_id)
        .await?;
    publish_simfile_impl(
        &base_url,
        &token,
        &simfile_id,
        expected_download_url,
        archive,
    )
    .await
}

pub(crate) async fn simfile_publication_impl(
    base_url: &str,
    token: &str,
    simfile_id: &str,
) -> Result<SimfilePublicationResult> {
    let result = run_graphql_value(
        base_url,
        token,
        SIMFILE_PUBLICATION_QUERY,
        json!({ "id": simfile_id }),
    )
    .await;
    match result.success_data() {
        Ok(data) => {
            let publication = data.get("simfilePublication").ok_or_else(|| {
                DesktopError::Message("Missing simfilePublication in API response".to_string())
            })?;
            // Explicit null is the answer for a song with no publication yet.
            let publication = if publication.is_null() {
                None
            } else {
                Some(simfile_publication_from_graphql(publication)?)
            };
            Ok(SimfilePublicationResult {
                success: true,
                data: publication,
                error: None,
                code: None,
            })
        }
        Err((error, code)) => Ok(simfile_publication_failure(error, code)),
    }
}

#[tauri::command]
pub async fn simfile_publication(
    app: AppHandle,
    simfile_id: String,
    expected_owner_id: String,
) -> Result<SimfilePublicationResult> {
    let base_url = api_base_url_from_env()?;
    let token = app
        .state::<AuthState>()
        .current_session_token_for_user(&expected_owner_id)
        .await?;
    simfile_publication_impl(&base_url, &token, &simfile_id).await
}

/// Cheap defense-in-depth validation of the upload_scores payload at the IPC
/// boundary. The server (score.ts `validateChartScores`) is the real trust
/// boundary and does full validation; these checks just short-circuit obviously
/// malformed payloads before the network round-trip so a compromised renderer
/// can't send arbitrarily large or structurally broken data to the API.
///
/// Returns `Ok(api_failure(...))` (not `Err`) on validation failure so the
/// renderer sees the same `{ success: false, error }` envelope as a server-side
/// rejection — `handleUpload` already handles that shape.
fn validate_upload_payload(payload: &Value) -> Result<()> {
    let charts = payload
        .get("charts")
        .and_then(|c| c.as_array())
        .ok_or_else(|| {
            DesktopError::Message("upload payload missing 'charts' array".to_string())
        })?;

    // Sanity cap well above the server's MAX_UPLOAD_CHARTS (100). Catches a
    // runaway/compromised renderer without rejecting legitimate large imports.
    const IPC_MAX_CHARTS: usize = 1000;
    if charts.len() > IPC_MAX_CHARTS {
        return Err(DesktopError::Message(format!(
            "upload payload has too many charts ({} > {IPC_MAX_CHARTS})",
            charts.len()
        )));
    }

    // Sanity cap on per-chart score entries. The server enforces the real
    // MAX_SCORES_PER_CHART (10); this only catches a runaway/compromised
    // renderer before the network round-trip. Kept separate from
    // IPC_MAX_CHARTS so the two caps can evolve independently.
    const IPC_MAX_SCORES_PER_CHART: usize = 1000;

    for chart in charts {
        // chartId must be a string or number (the server parses it as a number).
        let chart_id = chart
            .get("chartId")
            .ok_or_else(|| DesktopError::Message("chart payload missing 'chartId'".to_string()))?;
        if chart_id.as_str().is_none() && chart_id.as_i64().is_none() && chart_id.as_u64().is_none()
        {
            return Err(DesktopError::Message(
                "chart 'chartId' must be a string or number".to_string(),
            ));
        }
        // playCount / clearCount must be non-negative integers.
        for field in &["playCount", "clearCount"] {
            let val = chart
                .get(*field)
                .ok_or_else(|| DesktopError::Message(format!("chart payload missing '{field}'")))?;
            let n = val.as_i64().ok_or_else(|| {
                DesktopError::Message(format!("chart '{field}' must be an integer"))
            })?;
            if n < 0 {
                return Err(DesktopError::Message(format!(
                    "chart '{field}' must be non-negative (got {n})"
                )));
            }
        }
        // scores must be an array (the server validates contents).
        let scores = chart
            .get("scores")
            .and_then(|s| s.as_array())
            .ok_or_else(|| {
                DesktopError::Message("chart payload missing 'scores' array".to_string())
            })?;
        // Sanity cap on per-chart score entries (IPC_MAX_SCORES_PER_CHART).
        // The server enforces the real MAX_SCORES_PER_CHART (10); this only
        // catches a runaway/compromised renderer.
        if scores.len() > IPC_MAX_SCORES_PER_CHART {
            return Err(DesktopError::Message(format!(
                "chart has too many scores ({} > {IPC_MAX_SCORES_PER_CHART})",
                scores.len()
            )));
        }
    }
    Ok(())
}

pub(crate) async fn upload_scores_impl(
    base_url: &str,
    token: &str,
    payload: Value,
) -> Result<Value> {
    // Defense-in-depth: validate the payload shape before the network
    // round-trip. The server is the real trust boundary, but cheap sanity
    // checks here catch obviously malformed data from a compromised renderer
    // without costing a round-trip.
    if let Err(error) = validate_upload_payload(&payload) {
        return Ok(api_failure(error.to_string()));
    }
    let result = graphql_result_with_url(
        base_url,
        token,
        UPLOAD_SCORES_MUTATION,
        json!({ "input": payload }),
    )
    .await?;
    let data = match result.success_data() {
        Ok(data) => data,
        Err((error, _)) => return Ok(api_failure(error)),
    };

    Ok(api_success(
        data.get("uploadScores").cloned().unwrap_or(Value::Null),
    ))
}

#[tauri::command]
pub async fn upload_scores(app: AppHandle, payload: Value) -> Result<Value> {
    let base_url = api_base_url_from_env()?;
    let token = current_session_token(&app.state::<AuthState>()).await?;
    upload_scores_impl(&base_url, &token, payload).await
}

pub(crate) async fn load_asset_files_impl(
    base_url: &str,
    token: &str,
    simfile_id: String,
) -> Result<Value> {
    if simfile_id.is_empty() || simfile_id == "0" {
        return Ok(api_success(json!([])));
    }

    let result = graphql_result_with_url(
        base_url,
        token,
        &graphql_document(GET_SIMFILE_WITH_FILES_QUERY),
        json!({ "id": simfile_id }),
    )
    .await?;
    let data = match result.success_data() {
        Ok(data) => data,
        Err((error, code)) => {
            if code.as_deref() == Some("NOT_FOUND") || error.contains("Failed to list files") {
                return Ok(api_success(json!([])));
            }
            return Ok(api_failure(error));
        }
    };

    let Some(files) = data.pointer("/simfile/files").and_then(Value::as_array) else {
        return Ok(api_success(json!([])));
    };
    let prefix = format!("{}/", simfile_id);
    let rows = files
        .iter()
        .map(|file| {
            let key = file.get("key").and_then(Value::as_str).unwrap_or_default();
            let file_name = key.strip_prefix(&prefix).unwrap_or(key);
            json!({
                "fileName": file_name,
                "size": file["size"],
                "lastModified": file["uploaded"],
                "key": file["key"],
            })
        })
        .collect::<Vec<_>>();

    Ok(api_success(Value::Array(rows)))
}

#[tauri::command]
pub async fn load_asset_files(app: AppHandle, simfile_id: String) -> Result<Value> {
    let base_url = api_base_url_from_env()?;
    let token = current_session_token(&app.state::<AuthState>()).await?;
    load_asset_files_impl(&base_url, &token, simfile_id).await
}

#[tauri::command]
pub async fn get_preview_url(simfile_id: i64) -> Result<String> {
    if simfile_id <= 0 {
        return Err(DesktopError::Message(format!(
            "Invalid simfileId: {simfile_id} must be a positive integer"
        )));
    }
    Ok(format!(
        "{}/{simfile_id}/preview.jpg",
        bucket_base_url_from_env()?
    ))
}

#[tauri::command]
pub async fn get_sound_preview_url(simfile_id: i64) -> Result<String> {
    if simfile_id <= 0 {
        return Err(DesktopError::Message(format!(
            "Invalid simfileId: {simfile_id} must be a positive integer"
        )));
    }
    Ok(format!(
        "{}/{simfile_id}/preview.mp3",
        bucket_base_url_from_env()?
    ))
}

#[tauri::command]
pub async fn upload_file(
    app: AppHandle,
    file_name: String,
    song_folder_path: String,
    simfile_id: String,
    target_file_name: Option<String>,
    state: State<'_, WorkspaceRootState>,
) -> Result<Value> {
    let workspace_root = state.current()?;
    let base_url = api_base_url_from_env()?;
    let token = current_session_token(&app.state::<AuthState>()).await?;
    Ok(upload_file_to_api(
        &base_url,
        &token,
        &file_name,
        &song_folder_path,
        &workspace_root.to_string_lossy(),
        &simfile_id,
        target_file_name.as_deref(),
    )
    .await)
}

#[cfg(test)]
pub(crate) async fn upload_file_with_workspace_state(
    base_url: &str,
    token: &str,
    file_name: String,
    song_folder_path: String,
    simfile_id: String,
    state: &WorkspaceRootState,
) -> Result<Value> {
    let workspace_root = state.current()?;
    Ok(upload_file_to_api(
        base_url,
        token,
        &file_name,
        &song_folder_path,
        &workspace_root.to_string_lossy(),
        &simfile_id,
        None,
    )
    .await)
}

#[cfg(test)]
#[path = "tests/api_tests.rs"]
mod tests;
