use crate::api::{
    api_base_url_from_env, current_session_token, graphql_data_with_url, graphql_document,
    graphql_result_with_url, run_graphql_value, ApiResultValue,
};
use crate::api_contracts::{
    CreateSimfileRecordInput, CreateSimfileRecordResult, FetchCloudSongResult,
    FetchUserSimfilesResult, NativeSimfile, NativeSimfileDtxFile, UpdateSimfileRecordInput,
    UpdateSimfileRecordResult,
};
use crate::auth::AuthState;
use crate::error::{DesktopError, Result};
use serde_json::{json, Value};
use tauri::{AppHandle, Manager};

const LIST_SIMFILES_QUERY: &str = include_str!("../graphql/simfiles/list-simfiles.graphql");

const GET_SIMFILE_QUERY: &str = include_str!("../graphql/simfiles/get-simfile.graphql");

const NEXT_DISPLAY_ID_QUERY: &str = include_str!("../graphql/simfiles/next-display-id.graphql");

const CREATE_SIMFILE_MUTATION: &str = include_str!("../graphql/simfiles/create-simfile.graphql");

const UPDATE_SIMFILE_MUTATION: &str = include_str!("../graphql/simfiles/update-simfile.graphql");

fn number_id(value: &Value) -> Result<i64> {
    if let Some(id) = value.as_i64() {
        return Ok(id);
    }
    if let Some(id) = value.as_u64().and_then(|id| i64::try_from(id).ok()) {
        return Ok(id);
    }
    if let Some(id) = value.as_str().and_then(|id| id.parse::<i64>().ok()) {
        return Ok(id);
    }
    Err(DesktopError::Message(format!(
        "Invalid simfile id: {value}"
    )))
}

fn field_error(value: &Value, field: &str) -> DesktopError {
    DesktopError::Message(format!(
        "Invalid simfile field {field}: {}",
        value.get(field).unwrap_or(&Value::Null)
    ))
}

fn required_string(value: &Value, field: &str) -> Result<String> {
    value
        .get(field)
        .and_then(Value::as_str)
        .map(str::to_owned)
        .ok_or_else(|| field_error(value, field))
}

fn nullable_string(value: &Value, field: &str) -> Result<Option<String>> {
    match value.get(field) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(value)) => Ok(Some(value.clone())),
        Some(_) => Err(field_error(value, field)),
    }
}

fn nullable_i64(value: &Value, field: &str) -> Result<Option<i64>> {
    match value.get(field) {
        None | Some(Value::Null) => Ok(None),
        Some(field_value) => field_value
            .as_i64()
            .map(Some)
            .ok_or_else(|| field_error(value, field)),
    }
}

fn required_f64(value: &Value, field: &str) -> Result<f64> {
    value
        .get(field)
        .and_then(Value::as_f64)
        .ok_or_else(|| field_error(value, field))
}

fn required_bool(value: &Value, field: &str) -> Result<bool> {
    value
        .get(field)
        .and_then(Value::as_bool)
        .ok_or_else(|| field_error(value, field))
}

pub fn native_simfile_from_graphql(simfile: &Value) -> Result<NativeSimfile> {
    let dtx_files = simfile
        .get("dtxFiles")
        .and_then(Value::as_array)
        .ok_or_else(|| field_error(simfile, "dtxFiles"))?
        .iter()
        .map(|file| {
            Ok(NativeSimfileDtxFile {
                id: number_id(&file["id"])?,
                label: required_string(file, "label")?,
                level: required_f64(file, "level")?,
            })
        })
        .collect::<Result<Vec<_>>>()?;

    Ok(NativeSimfile {
        id: number_id(&simfile["id"])?,
        display_id: nullable_i64(simfile, "displayId")?,
        title: required_string(simfile, "title")?,
        artist: required_string(simfile, "artist")?,
        bpm: required_f64(simfile, "bpm")?,
        user_id: nullable_string(simfile, "userId")?,
        google_drive_file_id: nullable_string(simfile, "googleDriveFileId")?,
        is_published: required_bool(simfile, "isPublished")?,
        download_url: nullable_string(simfile, "downloadUrl")?,
        preview_url: nullable_string(simfile, "previewUrl")?,
        video_preview_url: nullable_string(simfile, "videoPreviewUrl")?,
        publish_date: required_string(simfile, "publishDate")?,
        created_at: required_string(simfile, "createdAt")?,
        updated_at: required_string(simfile, "updatedAt")?,
        dtx_files,
    })
}

pub(crate) async fn fetch_user_simfiles_impl(
    base_url: &str,
    token: &str,
) -> Result<FetchUserSimfilesResult> {
    let mut all_data: Vec<NativeSimfile> = Vec::new();
    let page_size = 100;
    let mut page = 1;

    loop {
        let result = graphql_result_with_url(
            base_url,
            token,
            &graphql_document(LIST_SIMFILES_QUERY),
            json!({ "scope": "MINE", "page": page, "pageSize": page_size }),
        )
        .await;

        let data = match result {
            Ok(ApiResultValue::Success { data }) => data,
            Ok(ApiResultValue::Failure { error, .. }) => {
                return Ok(FetchUserSimfilesResult {
                    success: false,
                    data: all_data,
                    from_cache: false,
                    error: Some(error),
                });
            }
            Err(error) => {
                return Ok(FetchUserSimfilesResult {
                    success: false,
                    data: all_data,
                    from_cache: false,
                    error: Some(error.to_string()),
                });
            }
        };

        let simfiles = &data["simfiles"];
        let page_data = simfiles
            .get("data")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        for simfile in page_data {
            all_data.push(native_simfile_from_graphql(&simfile)?);
        }

        let count = simfiles.get("count").and_then(Value::as_i64).unwrap_or(0);
        let total_pages = ((count + page_size - 1) / page_size).max(1);
        if page >= total_pages {
            break;
        }
        page += 1;
    }

    Ok(FetchUserSimfilesResult {
        success: true,
        data: all_data,
        from_cache: false,
        error: None,
    })
}

#[tauri::command]
pub async fn fetch_user_simfiles(app: AppHandle) -> Result<FetchUserSimfilesResult> {
    let base_url = api_base_url_from_env()?;
    let token = current_session_token(&app.state::<AuthState>()).await?;
    fetch_user_simfiles_impl(&base_url, &token).await
}

pub(crate) async fn get_next_display_id_impl(base_url: &str, token: &str) -> Result<i64> {
    let data = graphql_data_with_url(base_url, token, NEXT_DISPLAY_ID_QUERY, json!({})).await?;
    data.get("nextDisplayId")
        .and_then(Value::as_i64)
        .ok_or_else(|| DesktopError::Message("Invalid nextDisplayId in API response".to_string()))
}

#[tauri::command]
pub async fn get_next_display_id(app: AppHandle) -> Result<i64> {
    let base_url = api_base_url_from_env()?;
    let token = current_session_token(&app.state::<AuthState>()).await?;
    get_next_display_id_impl(&base_url, &token).await
}

pub(crate) async fn fetch_cloud_song_impl(
    base_url: &str,
    token: &str,
    cloud_song_id: String,
) -> Result<FetchCloudSongResult> {
    let result = graphql_result_with_url(
        base_url,
        token,
        &graphql_document(GET_SIMFILE_QUERY),
        json!({ "id": cloud_song_id }),
    )
    .await?;
    let data = match result.success_data() {
        Ok(data) => data,
        Err((error, _)) => {
            return Ok(FetchCloudSongResult {
                success: false,
                cloud_song_data: None,
                error: Some(error),
            });
        }
    };
    let Some(simfile) = data.get("simfile").filter(|simfile| !simfile.is_null()) else {
        return Ok(FetchCloudSongResult {
            success: false,
            cloud_song_data: None,
            error: Some("Simfile not found".to_string()),
        });
    };

    Ok(FetchCloudSongResult {
        success: true,
        cloud_song_data: Some(native_simfile_from_graphql(simfile)?),
        error: None,
    })
}

#[tauri::command]
pub async fn fetch_cloud_song(
    app: AppHandle,
    cloud_song_id: String,
) -> Result<FetchCloudSongResult> {
    let base_url = api_base_url_from_env()?;
    let token = current_session_token(&app.state::<AuthState>()).await?;
    fetch_cloud_song_impl(&base_url, &token, cloud_song_id).await
}

pub(crate) async fn update_simfile_record_impl(
    base_url: &str,
    token: &str,
    simfile_id: String,
    update_data: UpdateSimfileRecordInput,
) -> Result<UpdateSimfileRecordResult> {
    let input = serde_json::to_value(&update_data)?;
    let result = graphql_result_with_url(
        base_url,
        token,
        &graphql_document(UPDATE_SIMFILE_MUTATION),
        json!({
            "id": simfile_id,
            "input": input,
        }),
    )
    .await?;
    let data = match result.success_data() {
        Ok(data) => data,
        Err((error, _)) => {
            return Ok(UpdateSimfileRecordResult {
                success: false,
                data: None,
                error: Some(error),
            });
        }
    };

    Ok(UpdateSimfileRecordResult {
        success: true,
        data: Some(native_simfile_from_graphql(&data["updateSimfile"])?),
        error: None,
    })
}

#[tauri::command]
pub async fn update_simfile_record(
    app: AppHandle,
    simfile_id: String,
    update_data: UpdateSimfileRecordInput,
) -> Result<UpdateSimfileRecordResult> {
    let base_url = api_base_url_from_env()?;
    let token = current_session_token(&app.state::<AuthState>()).await?;
    update_simfile_record_impl(&base_url, &token, simfile_id, update_data).await
}

/// Metadata-only catalog create. Local song files are never read and no
/// previews are uploaded, so this works without a trusted workspace root.
pub(crate) async fn create_simfile_record_impl(
    base_url: &str,
    token: &str,
    simfile_data: CreateSimfileRecordInput,
) -> Result<CreateSimfileRecordResult> {
    let mut input = serde_json::to_value(&simfile_data)?;
    if let Value::Object(input) = &mut input {
        if let Some(levels) = input.remove("levels") {
            input.insert("dtxFiles".to_string(), levels);
        }
    }
    let result = run_graphql_value(
        base_url,
        token,
        &graphql_document(CREATE_SIMFILE_MUTATION),
        json!({ "input": input }),
    )
    .await;
    let data = match result.success_data() {
        Ok(data) => data,
        Err((error, _)) => {
            return Ok(CreateSimfileRecordResult {
                success: false,
                simfile_id: None,
                data: None,
                error: Some(error),
            });
        }
    };

    let simfile = &data["createSimfile"];
    let simfile_id = number_id(&simfile["id"])?.to_string();

    Ok(CreateSimfileRecordResult {
        success: true,
        simfile_id: Some(simfile_id),
        data: Some(native_simfile_from_graphql(simfile)?),
        error: None,
    })
}

#[tauri::command]
pub async fn create_simfile_record(
    app: AppHandle,
    simfile_data: CreateSimfileRecordInput,
) -> Result<CreateSimfileRecordResult> {
    let base_url = api_base_url_from_env()?;
    let token = current_session_token(&app.state::<AuthState>()).await?;
    create_simfile_record_impl(&base_url, &token, simfile_data).await
}

#[cfg(test)]
#[path = "tests/simfile_tests.rs"]
mod tests;
