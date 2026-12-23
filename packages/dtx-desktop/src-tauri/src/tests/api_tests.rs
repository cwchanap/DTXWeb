use super::*;
use crate::workspace::{test_support::managed_workspace_state, WorkspaceRootState};
use std::fs;
use std::sync::{Mutex, OnceLock};
use wiremock::matchers::{body_partial_json, header, method, path};
use wiremock::{Mock, MockServer, ResponseTemplate};

/// Singleton mutex serializing tests that mutate process-global env vars
/// (PUBLIC_SIMFILE_BUCKET_URL). Without this, parallel test runs race: one
/// test's `set_var` is visible to another test's `remove_var`, producing
/// flaky failures. Each env-mutating test acquires this lock for its full
/// duration.
fn bucket_env_lock() -> &'static Mutex<()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
}

fn owner_drive_simfile() -> Value {
    json!({
        "id": "42",
        "title": "Song",
        "userId": "user-1",
        "googleDriveFileId": "drive-file-42",
        "downloadUrl": "https://drive.google.com/uc?id=drive-file-42"
    })
}

#[test]
fn api_base_url_trims_whitespace_and_trailing_slash() {
    let base = api_base_url_from_values(Some(" https://api.example.com/ ")).expect("base url");

    assert_eq!(base, "https://api.example.com");
}

#[test]
fn api_base_url_rejects_empty_value() {
    let result = api_base_url_from_values(Some(""));

    assert!(result.is_err());
}

#[test]
fn asset_file_query_uses_moved_full_simfile_fragment_name() {
    assert!(GET_SIMFILE_WITH_FILES_QUERY.contains("...DesktopSimfileFull"));
}

#[tokio::test]
async fn google_drive_fetch_owner_simfile_returns_fresh_owner_metadata() {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/graphql"))
        .and(header("authorization", "Bearer token-1"))
        .and(body_partial_json(json!({ "variables": { "id": "42" } })))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "data": { "simfile": owner_drive_simfile() }
        })))
        .mount(&server)
        .await;

    let result = fetch_owner_drive_simfile_impl(&server.uri(), "token-1", "42", "user-1")
        .await
        .expect("fresh owner simfile");

    assert_eq!(result.id, "42");
    assert_eq!(result.title, "Song");
    assert_eq!(
        result.google_drive_file_id.as_deref(),
        Some("drive-file-42")
    );
    assert_eq!(
        result.download_url.as_deref(),
        Some("https://drive.google.com/uc?id=drive-file-42")
    );

    let requests = server.received_requests().await.expect("received request");
    let body: Value = serde_json::from_slice(&requests[0].body).expect("GraphQL JSON body");
    assert!(body["query"].as_str().expect("query").contains("userId"));
}

#[tokio::test]
async fn google_drive_fetch_owner_simfile_sanitizes_missing_or_null_records() {
    for (simfile, expected) in [
        (
            Value::Null,
            crate::google_drive::DriveMetadataError::DefinitiveUnavailable,
        ),
        (
            json!({}),
            crate::google_drive::DriveMetadataError::InvalidResponse,
        ),
    ] {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/graphql"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "data": { "simfile": simfile }
            })))
            .mount(&server)
            .await;

        let error = fetch_owner_drive_simfile_impl(&server.uri(), "token-1", "42", "user-1")
            .await
            .expect_err("missing owner simfile must be unavailable");

        assert_eq!(error, expected);
    }
}

#[tokio::test]
async fn google_drive_fetch_owner_simfile_sanitizes_graphql_auth_errors() {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/graphql"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "errors": [{ "message": "owner account 123 is forbidden", "extensions": { "code": "FORBIDDEN" } }]
        })))
        .mount(&server)
        .await;

    let error = fetch_owner_drive_simfile_impl(&server.uri(), "token-1", "42", "user-1")
        .await
        .expect_err("auth details must not cross the native boundary");

    assert_eq!(
        error,
        crate::google_drive::DriveMetadataError::Authentication
    );
}

#[tokio::test]
async fn google_drive_fetch_owner_simfile_rejects_a_published_row_owned_by_another_user() {
    let server = MockServer::start().await;
    let mut published_other_users_simfile = owner_drive_simfile();
    published_other_users_simfile["userId"] = json!("other-user");
    published_other_users_simfile["googleDriveFileId"] = Value::Null;
    published_other_users_simfile["downloadUrl"] = json!("https://public.example/song.zip");
    Mock::given(method("POST"))
        .and(path("/graphql"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "data": { "simfile": published_other_users_simfile }
        })))
        .mount(&server)
        .await;

    let error = fetch_owner_drive_simfile_impl(&server.uri(), "token-1", "42", "user-1")
        .await
        .expect_err("a published cross-user row must not become a Drive upload target");

    assert_eq!(error.to_string(), "SIMFILE_UNAVAILABLE");
}

#[tokio::test]
async fn google_drive_owner_parser_validates_expected_id_before_foreign_owner() {
    let mut wrong_record = owner_drive_simfile();
    wrong_record["id"] = json!("wrong-simfile");
    wrong_record["userId"] = json!("other-user");
    let mut malformed_foreign_record = owner_drive_simfile();
    malformed_foreign_record["userId"] = json!("other-user");
    malformed_foreign_record
        .as_object_mut()
        .expect("owner object")
        .remove("downloadUrl");

    for record in [wrong_record, malformed_foreign_record] {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/graphql"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "data": { "simfile": record }
            })))
            .mount(&server)
            .await;

        let error = fetch_owner_drive_simfile_impl(&server.uri(), "token-1", "42", "user-1")
            .await
            .expect_err("malformed foreign record is not definitive loss");

        assert_eq!(
            error,
            crate::google_drive::DriveMetadataError::InvalidResponse
        );
    }
}

#[tokio::test]
async fn google_drive_owner_parser_rejects_whitespace_only_owner_id_as_invalid() {
    let server = MockServer::start().await;
    let mut malformed = owner_drive_simfile();
    malformed["userId"] = json!(" \t ");
    Mock::given(method("POST"))
        .and(path("/graphql"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "data": { "simfile": malformed }
        })))
        .mount(&server)
        .await;

    let error = fetch_owner_drive_simfile_impl(&server.uri(), "token-1", "42", "user-1")
        .await
        .expect_err("blank owner ID is malformed, not definitive loss");

    assert_eq!(
        error,
        crate::google_drive::DriveMetadataError::InvalidResponse
    );
}

#[tokio::test]
async fn google_drive_owner_parser_requires_typed_nullable_binding_fields() {
    for field in ["googleDriveFileId", "downloadUrl"] {
        for invalid in [
            None,
            Some(json!({ "unexpected": "object" })),
            Some(json!(42)),
            Some(json!(true)),
        ] {
            let server = MockServer::start().await;
            let mut malformed = owner_drive_simfile();
            match invalid {
                Some(value) => malformed[field] = value,
                None => {
                    malformed
                        .as_object_mut()
                        .expect("owner object")
                        .remove(field);
                }
            }
            Mock::given(method("POST"))
                .and(path("/graphql"))
                .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                    "data": { "simfile": malformed }
                })))
                .mount(&server)
                .await;

            let error = fetch_owner_drive_simfile_impl(&server.uri(), "token-1", "42", "user-1")
                .await
                .expect_err("nullable fields must be present as null or string");

            assert_eq!(
                error,
                crate::google_drive::DriveMetadataError::InvalidResponse,
                "{field} accepted an invalid shape"
            );
        }
    }
}

#[tokio::test]
async fn google_drive_owner_metadata_classifies_ambiguous_failures_without_claiming_absence() {
    // Break caught: collapsing auth, service, malformed-response, and network
    // failures into definitive absence, which lets reconciliation delete a
    // recoverable Drive object.
    for (template, expected) in [
        (
            ResponseTemplate::new(401).set_body_json(json!({
                "error": "expired session"
            })),
            crate::google_drive::DriveMetadataError::Authentication,
        ),
        (
            ResponseTemplate::new(500).set_body_json(json!({
                "error": "temporary outage"
            })),
            crate::google_drive::DriveMetadataError::ServiceUnavailable,
        ),
        (
            ResponseTemplate::new(200).set_body_string("not-json"),
            crate::google_drive::DriveMetadataError::InvalidResponse,
        ),
        (
            ResponseTemplate::new(200).set_body_json(json!({
                "errors": [{
                    "message": "owner forbidden",
                    "extensions": { "code": "FORBIDDEN" }
                }]
            })),
            crate::google_drive::DriveMetadataError::Authentication,
        ),
    ] {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/graphql"))
            .respond_with(template)
            .mount(&server)
            .await;

        assert_eq!(
            fetch_owner_drive_simfile_impl(&server.uri(), "token-1", "42", "user-1")
                .await
                .expect_err("typed metadata failure"),
            expected
        );
    }

    assert_eq!(
        fetch_owner_drive_simfile_impl("http://127.0.0.1:9", "token-1", "42", "user-1",)
            .await
            .expect_err("connection refusal"),
        crate::google_drive::DriveMetadataError::Network
    );
}

#[tokio::test]
async fn google_drive_update_sends_only_the_drive_binding_values() {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/graphql"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "data": { "updateSimfileDriveFileGuarded": owner_drive_simfile() }
        })))
        .mount(&server)
        .await;

    let result = update_drive_file_impl(
        &server.uri(),
        "token-1",
        "42",
        "drive-file-42",
        "https://drive.google.com/uc?id=drive-file-42",
        "user-1",
        None,
    )
    .await
    .expect("updated drive metadata");

    assert_eq!(result.id, "42");
    assert_eq!(
        result.google_drive_file_id.as_deref(),
        Some("drive-file-42")
    );

    let requests = server.received_requests().await.expect("received request");
    assert_eq!(requests.len(), 1);
    let body: Value = serde_json::from_slice(&requests[0].body).expect("GraphQL JSON body");
    assert_eq!(
        body["variables"],
        json!({
            "id": "42",
            "googleDriveFileId": "drive-file-42",
            "downloadUrl": "https://drive.google.com/uc?id=drive-file-42",
            "expectedPreviousDriveFileId": null,
            "expectNoExistingDriveFile": null
        })
    );
    assert!(body["query"]
        .as_str()
        .expect("query")
        .contains("updateSimfileDriveFileGuarded"));
}

#[tokio::test]
async fn google_drive_update_rejects_a_mismatched_server_binding_response() {
    for changed_response in [
        json!({
            "id": "99",
            "title": "Song",
            "googleDriveFileId": "drive-file-42",
            "downloadUrl": "https://drive.google.com/uc?id=drive-file-42"
        }),
        json!({
            "id": "42",
            "title": "Song",
            "googleDriveFileId": "drive-file-99",
            "downloadUrl": "https://drive.google.com/uc?id=drive-file-42"
        }),
        json!({
            "id": "42",
            "title": "Song",
            "googleDriveFileId": "drive-file-42",
            "downloadUrl": "https://drive.google.com/uc?id=drive-file-99"
        }),
    ] {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/graphql"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "data": { "updateSimfileDriveFileGuarded": changed_response }
            })))
            .mount(&server)
            .await;

        let error = update_drive_file_impl(
            &server.uri(),
            "token-1",
            "42",
            "drive-file-42",
            "https://drive.google.com/uc?id=drive-file-42",
            "user-1",
            None,
        )
        .await
        .expect_err("server response must match the requested Drive binding");

        assert_eq!(
            error,
            crate::google_drive::DriveMetadataError::InvalidResponse
        );
    }
}

#[tokio::test]
async fn run_graphql_value_returns_data_for_successful_response() {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/graphql"))
        .and(header("authorization", "Bearer token-1"))
        .and(header("user-agent", "DTXDesktopApp"))
        .and(header("x-requested-with", "DTXDesktopApp"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "data": { "nextDisplayId": 99 }
        })))
        .mount(&server)
        .await;

    let result = run_graphql_value(&server.uri(), "token-1", "query Test { ok }", json!({})).await;

    assert_eq!(
        result,
        ApiResultValue::Success {
            data: json!({ "nextDisplayId": 99 })
        }
    );
}

#[tokio::test]
async fn run_graphql_value_extracts_first_graphql_error_code() {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/graphql"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "errors": [
                { "message": "nope", "extensions": { "code": "FORBIDDEN" } }
            ]
        })))
        .mount(&server)
        .await;

    let result = run_graphql_value(&server.uri(), "token-1", "query Test { ok }", json!({})).await;

    assert_eq!(
        result,
        ApiResultValue::Failure {
            error: "FORBIDDEN: nope".to_string(),
            code: Some("FORBIDDEN".to_string()),
            existing_simfile_id: None
        }
    );
}

#[tokio::test]
async fn upload_file_to_api_posts_multipart_with_desktop_headers_and_strips_first_directory() {
    let temp = tempfile::tempdir().expect("tempdir");
    let song_folder = temp.path().join("song");
    fs::create_dir(&song_folder).expect("song dir");
    fs::create_dir(song_folder.join("dir")).expect("nested dir");
    fs::write(song_folder.join("dir").join("EXT.DTX"), b"audio").expect("audio file");

    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/upload"))
        .and(header("authorization", "Bearer token-1"))
        .and(header("user-agent", "DTXDesktopApp"))
        .and(header("x-requested-with", "DTXDesktopApp"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "message": "File uploaded successfully",
            "file": {
                "fileName": "EXT.DTX",
                "key": "42/EXT.DTX",
                "size": 5,
                "contentType": "application/octet-stream",
                "status": "Uploaded"
            }
        })))
        .mount(&server)
        .await;

    let state = managed_workspace_state(temp.path());
    let result = upload_file_with_workspace_state(
        &server.uri(),
        "token-1",
        "dir/EXT.DTX".to_string(),
        song_folder.to_str().expect("utf8 path").to_string(),
        "42".to_string(),
        &state,
    )
    .await
    .expect("managed workspace upload");

    assert_eq!(result["success"], true);
    assert_eq!(result["data"]["file"]["fileName"], "EXT.DTX");
    let requests = server.received_requests().await.expect("received requests");
    let body = String::from_utf8_lossy(&requests[0].body);
    assert!(
        body.contains("filename=\"EXT.DTX\""),
        "multipart body must preserve the mixed-case filename: {body}"
    );
}

#[tokio::test]
async fn upload_file_to_api_uses_target_file_name_without_changing_the_source_path() {
    let temp = tempfile::tempdir().expect("tempdir");
    let song_folder = temp.path().join("song");
    fs::create_dir(&song_folder).expect("song dir");
    fs::write(song_folder.join("EXT.DTX"), b"chart").expect("chart file");

    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/upload"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "message": "File uploaded successfully",
            "file": { "fileName": "ext.dtx", "key": "42/ext.dtx" }
        })))
        .mount(&server)
        .await;

    let result = upload_file_to_api(
        &server.uri(),
        "token-1",
        "EXT.DTX",
        song_folder.to_str().expect("utf8 path"),
        temp.path().to_str().expect("utf8 workspace"),
        "42",
        Some("ext.dtx"),
    )
    .await;

    assert_eq!(result["success"], true);
    let requests = server.received_requests().await.expect("received requests");
    let body = String::from_utf8_lossy(&requests[0].body);
    assert!(
        body.contains("filename=\"ext.dtx\""),
        "multipart body must use the existing cloud filename: {body}"
    );
}

#[tokio::test]
async fn upload_file_to_api_falls_back_to_source_name_for_whitespace_target_file_name() {
    let temp = tempfile::tempdir().expect("tempdir");
    let song_folder = temp.path().join("song");
    fs::create_dir(&song_folder).expect("song dir");
    fs::write(song_folder.join("EXT.DTX"), b"chart").expect("chart file");

    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/upload"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "message": "File uploaded successfully",
            "file": { "fileName": "EXT.DTX", "key": "42/EXT.DTX" }
        })))
        .mount(&server)
        .await;

    let result = upload_file_to_api(
        &server.uri(),
        "token-1",
        "EXT.DTX",
        song_folder.to_str().expect("utf8 path"),
        temp.path().to_str().expect("utf8 workspace"),
        "42",
        Some("   "),
    )
    .await;

    assert_eq!(result["success"], true);
    let requests = server.received_requests().await.expect("received requests");
    let body = String::from_utf8_lossy(&requests[0].body);
    assert!(
        body.contains("filename=\"EXT.DTX\""),
        "whitespace target must fall back to the source filename: {body}"
    );
}

#[tokio::test]
async fn upload_file_to_api_preserves_leading_whitespace_in_target_file_name() {
    let temp = tempfile::tempdir().expect("tempdir");
    let song_folder = temp.path().join("song");
    fs::create_dir(&song_folder).expect("song dir");
    fs::write(song_folder.join("EXT.DTX"), b"chart").expect("chart file");

    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/upload"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "message": "File uploaded successfully",
            "file": { "fileName": " EXT.DTX", "key": "42/ EXT.DTX" }
        })))
        .mount(&server)
        .await;

    let result = upload_file_to_api(
        &server.uri(),
        "token-1",
        "EXT.DTX",
        song_folder.to_str().expect("utf8 path"),
        temp.path().to_str().expect("utf8 workspace"),
        "42",
        Some(" EXT.DTX"),
    )
    .await;

    assert_eq!(result["success"], true);
    let requests = server.received_requests().await.expect("received requests");
    let body = String::from_utf8_lossy(&requests[0].body);
    assert!(
        body.contains("filename=\" EXT.DTX\""),
        "leading-whitespace target must be preserved verbatim: {body}"
    );
}

#[tokio::test]
async fn upload_file_to_api_rejects_paths_outside_song_folder() {
    let temp = tempfile::tempdir().expect("tempdir");
    let song_folder = temp.path().join("song");
    fs::create_dir(&song_folder).expect("song dir");
    fs::write(temp.path().join("secret.wav"), b"audio").expect("secret file");

    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/upload"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "message": "should not upload",
            "file": { "fileName": "secret.wav" }
        })))
        .mount(&server)
        .await;

    let result = upload_file_to_api(
        &server.uri(),
        "token-1",
        "../secret.wav",
        song_folder.to_str().expect("utf8 path"),
        temp.path().to_str().expect("utf8 workspace"),
        "42",
        None,
    )
    .await;

    assert_eq!(result["success"], false);
    assert_eq!(result["error"], "File path is outside song folder");
}

#[test]
fn upload_name_from_file_name_strips_only_the_leading_segment() {
    assert_eq!(upload_name_from_file_name("kick.wav"), "kick.wav");
    assert_eq!(upload_name_from_file_name("EXT.DTX"), "EXT.DTX");
    assert_eq!(upload_name_from_file_name("drums/kick.wav"), "kick.wav");
    assert_eq!(upload_name_from_file_name("a/b/c.wav"), "b/c.wav");
    assert_eq!(upload_name_from_file_name("/foo.wav"), "foo.wav");
}

#[tokio::test]
async fn run_graphql_value_extracts_error_field_on_non_success_status() {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/graphql"))
        .respond_with(ResponseTemplate::new(502).set_body_json(json!({ "error": "boom" })))
        .mount(&server)
        .await;

    let result = run_graphql_value_with_client(
        reqwest::Client::new(),
        &server.uri(),
        "token-1",
        "query Test { ok }",
        json!({}),
    )
    .await;

    assert!(
        matches!(result, ApiResultValue::Failure { ref error, code: None, .. } if error.contains("boom"))
    );
}

#[tokio::test]
async fn run_graphql_value_extracts_message_field_when_error_absent() {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/graphql"))
        .respond_with(ResponseTemplate::new(502).set_body_json(json!({ "message": "failed" })))
        .mount(&server)
        .await;

    let result = run_graphql_value_with_client(
        reqwest::Client::new(),
        &server.uri(),
        "token-1",
        "query Test { ok }",
        json!({}),
    )
    .await;

    assert!(
        matches!(result, ApiResultValue::Failure { ref error, code: None, .. } if error.contains("failed"))
    );
}

#[tokio::test]
async fn run_graphql_value_falls_back_to_http_status_without_error_fields() {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/graphql"))
        .respond_with(ResponseTemplate::new(502).set_body_json(json!({})))
        .mount(&server)
        .await;

    let result = run_graphql_value_with_client(
        reqwest::Client::new(),
        &server.uri(),
        "token-1",
        "query Test { ok }",
        json!({}),
    )
    .await;

    assert!(
        matches!(result, ApiResultValue::Failure { ref error, code: None, .. } if error.contains("502"))
    );
}

#[tokio::test]
async fn run_graphql_value_fails_when_success_body_is_not_json() {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/graphql"))
        .respond_with(ResponseTemplate::new(200).set_body_string("not json"))
        .mount(&server)
        .await;

    let result = run_graphql_value_with_client(
        reqwest::Client::new(),
        &server.uri(),
        "token-1",
        "query Test { ok }",
        json!({}),
    )
    .await;

    assert!(matches!(result, ApiResultValue::Failure { .. }));
}

#[tokio::test]
async fn run_graphql_value_returns_status_text_for_non_success_non_json_body() {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/graphql"))
        .respond_with(ResponseTemplate::new(500).set_body_string("server error"))
        .mount(&server)
        .await;

    let result = run_graphql_value_with_client(
        reqwest::Client::new(),
        &server.uri(),
        "token-1",
        "query Test { ok }",
        json!({}),
    )
    .await;

    assert!(
        matches!(result, ApiResultValue::Failure { ref error, code: None, .. } if error.contains("Server"))
    );
}

#[tokio::test]
async fn run_graphql_value_surfaces_graphql_error_without_extensions_code() {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/graphql"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "errors": [{ "message": "Something went wrong" }]
        })))
        .mount(&server)
        .await;

    let result = run_graphql_value_with_client(
        reqwest::Client::new(),
        &server.uri(),
        "token-1",
        "query Test { ok }",
        json!({}),
    )
    .await;

    assert!(
        matches!(result, ApiResultValue::Failure { ref error, code: None, .. } if error.contains("Something went wrong"))
    );
}

#[tokio::test]
async fn run_graphql_value_falls_back_when_graphql_error_has_no_message() {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/graphql"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({ "errors": [{}] })))
        .mount(&server)
        .await;

    let result = run_graphql_value_with_client(
        reqwest::Client::new(),
        &server.uri(),
        "token-1",
        "query Test { ok }",
        json!({}),
    )
    .await;

    assert!(
        matches!(result, ApiResultValue::Failure { ref error, code: None, .. } if error.contains("GraphQL"))
    );
}

#[tokio::test]
async fn run_graphql_value_fails_on_network_error() {
    let result = run_graphql_value_with_client(
        reqwest::Client::new(),
        "http://127.0.0.1:1",
        "token-1",
        "query Test { ok }",
        json!({}),
    )
    .await;

    assert!(matches!(result, ApiResultValue::Failure { code: None, .. }));
}

#[tokio::test]
async fn upload_form_to_api_extracts_error_field_on_non_success_status() {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/upload"))
        .respond_with(ResponseTemplate::new(403).set_body_json(json!({ "error": "forbidden" })))
        .mount(&server)
        .await;

    let form = reqwest::multipart::Form::new().text("field", "value");
    let result = upload_form_to_api(&server.uri(), "token-1", form).await;

    assert_eq!(result["success"], false);
    assert_eq!(result["error"], "forbidden");
}

#[tokio::test]
async fn upload_form_to_api_returns_status_text_for_non_success_non_json_body() {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/upload"))
        .respond_with(ResponseTemplate::new(500).set_body_string("crash"))
        .mount(&server)
        .await;

    let form = reqwest::multipart::Form::new().text("field", "value");
    let result = upload_form_to_api(&server.uri(), "token-1", form).await;

    assert_eq!(result["success"], false);
    assert!(result["error"].as_str().unwrap().contains("Server"));
}

#[tokio::test]
async fn upload_form_to_api_fails_when_success_body_is_not_json() {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/upload"))
        .respond_with(ResponseTemplate::new(200).set_body_string("ok"))
        .mount(&server)
        .await;

    let form = reqwest::multipart::Form::new().text("field", "value");
    let result = upload_form_to_api(&server.uri(), "token-1", form).await;

    assert_eq!(result["success"], false);
}

#[tokio::test]
async fn upload_form_to_api_fails_on_network_error() {
    let form = reqwest::multipart::Form::new().text("field", "value");
    let result = upload_form_to_api("http://127.0.0.1:1", "token-1", form).await;

    assert_eq!(result["success"], false);
}

#[tokio::test]
async fn upload_file_to_api_fails_when_song_folder_is_missing() {
    let workspace = tempfile::tempdir().expect("workspace");
    let result = upload_file_to_api(
        "https://api.example.com",
        "token-1",
        "kick.wav",
        "/this/path/does/not/exist",
        workspace.path().to_str().expect("utf8 workspace"),
        "42",
        None,
    )
    .await;

    assert_eq!(result["success"], false);
    assert!(result["error"]
        .as_str()
        .is_some_and(|error| !error.is_empty()));
}

#[tokio::test]
async fn upload_file_rejects_when_managed_workspace_is_unset_before_request() {
    // Moving the root lookup after upload_file_to_api would allow an HTTP
    // upload attempt even though the desktop has no trusted workspace.
    let server = MockServer::start().await;
    let state = WorkspaceRootState::default();

    let result = upload_file_with_workspace_state(
        &server.uri(),
        "token-1",
        "kick.wav".to_string(),
        "/untrusted/song".to_string(),
        "42".to_string(),
        &state,
    )
    .await;

    assert!(result.is_err());
    assert!(result
        .expect_err("managed workspace is required")
        .to_string()
        .contains("workspace root is required"));
    assert!(server
        .received_requests()
        .await
        .expect("received requests")
        .is_empty());
}

#[tokio::test]
async fn upload_file_to_api_fails_when_file_missing_within_folder() {
    let temp = tempfile::tempdir().expect("tempdir");

    let result = upload_file_to_api(
        "https://api.example.com",
        "token-1",
        "missing.wav",
        temp.path().to_str().expect("utf8 path"),
        temp.path().to_str().expect("utf8 workspace"),
        "42",
        None,
    )
    .await;

    assert_eq!(result["success"], false);
    assert!(result["error"].as_str().unwrap().contains("File not found"));
}

#[tokio::test]
async fn get_preview_url_rejects_non_positive_ids() {
    assert!(get_preview_url(0).await.is_err());
    assert!(get_preview_url(-1).await.is_err());
}

#[tokio::test]
#[allow(clippy::await_holding_lock)]
async fn get_preview_urls_build_paths_from_bucket_env() {
    // Holds the env lock across `.await`. Safe here because the lock is only
    // contended by other env-mutating tests (which block on this test's
    // completion before reading), and the awaited future (get_preview_url)
    // never tries to re-acquire the same lock — no deadlock risk.
    let _guard = bucket_env_lock().lock().unwrap();
    std::env::set_var("PUBLIC_SIMFILE_BUCKET_URL", "https://bucket.example.com");
    let preview = get_preview_url(42).await.expect("preview url");
    let sound = get_sound_preview_url(42).await.expect("sound preview url");
    std::env::remove_var("PUBLIC_SIMFILE_BUCKET_URL");

    assert!(preview.contains("/42/preview.jpg"));
    assert!(sound.contains("/42/preview.mp3"));
}

#[tokio::test]
async fn current_session_token_errors_without_session() {
    let state = AuthState::default();

    assert!(current_session_token(&state).await.is_err());
}

#[tokio::test]
async fn current_session_token_returns_opaque_token_from_session() {
    let state = AuthState::default();
    state
        .set_current_session(Some(
            json!({ "sessionToken": "tok-1", "user": { "id": "user-1" } }),
        ))
        .await;

    let token = current_session_token(&state).await.expect("token");

    assert_eq!(token, "tok-1");
}

#[tokio::test]
async fn search_cloud_songs_impl_returns_mapped_rows() {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/graphql"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "data": {
                "simfileSearch": [
                    {
                        "id": 1,
                        "title": "Song",
                        "artist": "Artist",
                        "bpm": 180,
                        "isPublished": true
                    }
                ]
            }
        })))
        .mount(&server)
        .await;

    let result = search_cloud_songs_impl(&server.uri(), "token-1", "Song".to_string(), None, None)
        .await
        .expect("result");

    assert_eq!(result["success"], true);
    assert_eq!(result["data"].as_array().unwrap().len(), 1);
    assert_eq!(result["data"][0]["id"], 1);
    assert_eq!(result["data"][0]["title"], "Song");
    assert_eq!(result["data"][0]["isPublished"], true);
}

#[tokio::test]
async fn search_cloud_songs_impl_returns_empty_array_for_no_results() {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/graphql"))
        .respond_with(
            ResponseTemplate::new(200).set_body_json(json!({ "data": { "simfileSearch": [] } })),
        )
        .mount(&server)
        .await;

    let result =
        search_cloud_songs_impl(&server.uri(), "token-1", "nothing".to_string(), None, None)
            .await
            .expect("result");

    assert_eq!(result["success"], true);
    assert_eq!(result["data"].as_array().unwrap().len(), 0);
}

#[tokio::test]
async fn search_cloud_songs_impl_returns_failure_on_graphql_error() {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/graphql"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "errors": [{ "message": "boom" }]
        })))
        .mount(&server)
        .await;

    let result = search_cloud_songs_impl(&server.uri(), "token-1", "Song".to_string(), None, None)
        .await
        .expect("result");

    assert_eq!(result["success"], false);
}

#[tokio::test]
async fn load_asset_files_impl_short_circuits_for_zero_or_empty_id() {
    let server = MockServer::start().await;

    for id in ["0", ""] {
        let result = load_asset_files_impl(&server.uri(), "token-1", id.to_string())
            .await
            .expect("result");

        assert_eq!(result["success"], true);
        assert_eq!(result["data"].as_array().unwrap().len(), 0);
    }

    assert_eq!(server.received_requests().await.unwrap().len(), 0);
}

#[tokio::test]
async fn load_asset_files_impl_strips_id_prefix_from_file_keys() {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/graphql"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "data": {
                "simfile": {
                    "id": "42",
                    "files": [
                        { "key": "42/kick.wav", "size": 100, "uploaded": "2024-01-01" },
                        { "key": "42/dir/snare.wav", "size": 200, "uploaded": "2024-01-02" }
                    ]
                }
            }
        })))
        .mount(&server)
        .await;

    let result = load_asset_files_impl(&server.uri(), "token-1", "42".to_string())
        .await
        .expect("result");

    assert_eq!(result["success"], true);
    let files = result["data"].as_array().unwrap();
    assert_eq!(files.len(), 2);
    assert_eq!(files[0]["fileName"], "kick.wav");
    assert_eq!(files[0]["key"], "42/kick.wav");
    assert_eq!(files[0]["size"], 100);
    assert_eq!(files[1]["fileName"], "dir/snare.wav");
}

#[tokio::test]
async fn load_asset_files_impl_returns_empty_for_not_found_code() {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/graphql"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "errors": [{ "message": "not found", "extensions": { "code": "NOT_FOUND" } }]
        })))
        .mount(&server)
        .await;

    let result = load_asset_files_impl(&server.uri(), "token-1", "42".to_string())
        .await
        .expect("result");

    assert_eq!(result["success"], true);
    assert_eq!(result["data"].as_array().unwrap().len(), 0);
}

#[tokio::test]
async fn load_asset_files_impl_returns_empty_when_no_files_array() {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/graphql"))
        .respond_with(
            ResponseTemplate::new(200).set_body_json(json!({ "data": { "simfile": {} } })),
        )
        .mount(&server)
        .await;

    let result = load_asset_files_impl(&server.uri(), "token-1", "42".to_string())
        .await
        .expect("result");

    assert_eq!(result["success"], true);
    assert_eq!(result["data"].as_array().unwrap().len(), 0);
}

#[tokio::test]
async fn get_sound_preview_url_rejects_non_positive_ids() {
    // Symmetric with get_preview_url: an invalid id must surface as an error
    // rather than producing a malformed bucket URL.
    assert!(get_sound_preview_url(0).await.is_err());
    assert!(get_sound_preview_url(-5).await.is_err());
}

#[test]
fn bucket_base_url_from_env_errors_when_unset() {
    // The CI/test environment does not bake in PUBLIC_SIMFILE_BUCKET_URL, so
    // the resolver must surface a clear error rather than silently producing
    // a malformed URL. Synchronous test (no await) so the env lock can be
    // held cleanly without tripping clippy::await_holding_lock.
    let _guard = bucket_env_lock().lock().unwrap();
    std::env::remove_var("PUBLIC_SIMFILE_BUCKET_URL");
    let result = std::thread::spawn(bucket_base_url_from_env)
        .join()
        .expect("thread");
    assert!(result.is_err());
}

#[test]
fn bucket_base_url_from_env_trims_whitespace_and_trailing_slash() {
    // The renderer concatenates the bucket base with `/{id}/preview.{ext}`;
    // a stray trailing slash would yield `//42/preview.jpg`, so the resolver
    // must normalize. Sync test for the same reason as above.
    let _guard = bucket_env_lock().lock().unwrap();
    std::env::set_var(
        "PUBLIC_SIMFILE_BUCKET_URL",
        "  https://bucket.example.com/  ",
    );
    let url = bucket_base_url_from_env().expect("bucket url");
    std::env::remove_var("PUBLIC_SIMFILE_BUCKET_URL");

    assert_eq!(url, "https://bucket.example.com");
}

#[test]
fn api_failure_envelope_carries_success_false_and_error_message() {
    let value = api_failure("something went wrong");

    assert_eq!(value["success"], false);
    assert_eq!(value["error"], "something went wrong");
}

#[test]
fn api_success_envelope_wraps_payload_under_data_key() {
    let value = api_success(json!({ "count": 3 }));

    assert_eq!(value["success"], true);
    assert_eq!(value["data"]["count"], 3);
}

#[test]
fn graphql_document_prefixes_operation_with_desktop_simfile_full_fragment() {
    // The fragment defines the field set the renderer depends on; omitting it
    // would make the GraphQL request fail with "Cannot query field on type
    // Simfile".
    let document = graphql_document("query Foo { simfile { id } }");

    assert!(document.contains("fragment DesktopSimfileFull on Simfile"));
    assert!(document.contains("query Foo { simfile { id } }"));
    // Fragment comes first so subsequent spreads resolve.
    assert!(
        document.find("fragment DesktopSimfileFull").unwrap() < document.find("query Foo").unwrap()
    );
}

#[test]
fn reqwest_client_builder_produces_usable_client() {
    // Sanity: the helper must succeed in constructing a client — failures
    // here would indicate a TLS/build configuration issue.
    let client = reqwest_client();
    assert!(client.is_ok());
}

#[test]
fn api_result_value_success_data_returns_ok_for_success() {
    let result = ApiResultValue::Success {
        data: json!({ "ok": true }),
    };

    assert_eq!(result.success_data().unwrap(), json!({ "ok": true }));
}

#[test]
fn api_result_value_success_data_returns_error_tuple_for_failure() {
    let result = ApiResultValue::Failure {
        error: "boom".to_string(),
        code: Some("INTERNAL".to_string()),
        existing_simfile_id: None,
    };

    let (error, code) = result.success_data().unwrap_err();
    assert_eq!(error, "boom");
    assert_eq!(code.as_deref(), Some("INTERNAL"));
}

// ---------------------------------------------------------------------------
// upload_name_from_file_name
// ---------------------------------------------------------------------------
#[test]
fn upload_name_from_file_name_strips_leading_slash_prefix() {
    let name = upload_name_from_file_name("subfolder/song.dtx");
    assert_eq!(name, "song.dtx");
}

#[test]
fn upload_name_from_file_name_preserves_deep_subfolder() {
    let name = upload_name_from_file_name("a/b/c.dtx");
    assert_eq!(name, "b/c.dtx");
}

#[test]
fn upload_name_from_file_name_returns_original_when_no_slash() {
    assert_eq!(upload_name_from_file_name("song.dtx"), "song.dtx");
}

#[test]
fn upload_name_from_file_name_falls_back_when_only_slash() {
    assert_eq!(upload_name_from_file_name("/song.dtx"), "song.dtx");
}

// ---------------------------------------------------------------------------
// upload_file_to_api error paths (temp-file based, no wiremock needed)
// ---------------------------------------------------------------------------
#[tokio::test]
async fn upload_file_to_api_fails_when_song_folder_missing() {
    let workspace = tempfile::tempdir().unwrap();
    let result = upload_file_to_api(
        "https://example.com",
        "token",
        "song.dtx",
        "/nonexistent-folder-12345",
        workspace.path().to_str().unwrap(),
        "sim-1",
        None,
    )
    .await;

    assert_eq!(result["success"], false);
    assert!(result["error"]
        .as_str()
        .is_some_and(|error| !error.is_empty()));
}

#[tokio::test]
async fn upload_file_to_api_fails_when_file_missing() {
    let dir = tempfile::tempdir().unwrap();

    let result = upload_file_to_api(
        "https://example.com",
        "token",
        "nonexistent.dtx",
        dir.path().to_str().unwrap(),
        dir.path().to_str().unwrap(),
        "sim-1",
        None,
    )
    .await;

    assert_eq!(result["success"], false);
    assert!(result["error"].as_str().unwrap().contains("File not found"));
}

#[tokio::test]
async fn upload_file_to_api_rejects_path_outside_song_folder() {
    let song_dir = tempfile::tempdir().unwrap();
    let outside_dir = tempfile::tempdir().unwrap();
    let outside_file = outside_dir.path().join("secret.dtx");
    fs::write(&outside_file, b"#TITLE: Test").unwrap();

    let result = upload_file_to_api(
        "https://example.com",
        "token",
        // Simulate a path-traversal attempt
        &format!(
            "../{}/secret.dtx",
            outside_dir.path().file_name().unwrap().to_string_lossy()
        ),
        song_dir.path().to_str().unwrap(),
        song_dir.path().to_str().unwrap(),
        "sim-1",
        None,
    )
    .await;

    assert_eq!(result["success"], false);
    assert_eq!(result["error"], "File path is outside song folder");
}

#[tokio::test]
async fn upload_file_to_api_rejects_song_folder_outside_workspace() {
    // A compromised renderer passing song_folder_path outside the workspace
    // must be rejected before any file is read or uploaded.
    let workspace = tempfile::tempdir().unwrap();
    let outside = tempfile::tempdir().unwrap();
    let outside_song = outside.path().join("song");
    fs::create_dir(&outside_song).unwrap();
    fs::write(outside_song.join("main.dtx"), b"#TITLE: Test").unwrap();

    let result = upload_file_to_api(
        "https://example.com",
        "token",
        "main.dtx",
        outside_song.to_str().unwrap(),
        workspace.path().to_str().unwrap(),
        "sim-1",
        None,
    )
    .await;

    assert_eq!(result["success"], false);
    assert!(result["error"]
        .as_str()
        .is_some_and(|error| error.contains("outside the workspace")));
}

// ---------------------------------------------------------------------------
// Wiremock-based: timeouts and NOT_FOUND paths
// ---------------------------------------------------------------------------
#[tokio::test]
async fn run_graphql_value_times_out_on_slow_server() {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/graphql"))
        .respond_with(ResponseTemplate::new(200).set_delay(std::time::Duration::from_secs(5)))
        .mount(&server)
        .await;

    // Use a client with a short timeout so the test doesn't wait 30s.
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_millis(100))
        .build()
        .unwrap();

    let result = run_graphql_value_with_client(client, &server.uri(), "tok", "q", json!({})).await;

    match result {
        ApiResultValue::Failure { error, .. } => {
            assert!(error.contains("timed out"), "got: {error}");
        }
        other => panic!("expected Failure, got {other:?}"),
    }
}

#[tokio::test]
async fn upload_form_to_api_times_out_on_slow_server() {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/upload"))
        // The mock outlasts any plausible client timeout, so the injected
        // short-timeout client (below) is what actually triggers the failure.
        .respond_with(ResponseTemplate::new(200).set_delay(std::time::Duration::from_secs(5)))
        .mount(&server)
        .await;

    // Use a client with a short timeout so the test doesn't wait the full
    // production API_REQUEST_TIMEOUT_MS. Mirrors run_graphql_value_times_out.
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_millis(100))
        .build()
        .unwrap();

    let form = Form::new().text("data", "test");
    let result = upload_form_to_api_with_client(client, &server.uri(), "tok", form).await;

    assert_eq!(result["success"], false);
    assert!(result["error"].as_str().unwrap().contains("timed out"));
}

#[tokio::test]
async fn load_asset_files_impl_returns_empty_for_not_found() {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/graphql"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "errors": [{
                "message": "Record not found",
                "extensions": { "code": "NOT_FOUND" }
            }]
        })))
        .mount(&server)
        .await;

    let result = load_asset_files_impl(&server.uri(), "tok", "999".to_string())
        .await
        .unwrap();

    assert_eq!(result["success"], true);
    assert_eq!(result["data"], json!([]));
}

#[tokio::test]
async fn load_asset_files_impl_returns_empty_for_simfile_id_zero() {
    let result = load_asset_files_impl("https://unused.com", "tok", "0".to_string())
        .await
        .unwrap();

    assert_eq!(result["success"], true);
    assert_eq!(result["data"], json!([]));
}

#[tokio::test]
async fn load_asset_files_impl_returns_failure_for_general_graphql_error() {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/graphql"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "errors": [{
                "message": "Internal server error",
                "extensions": { "code": "INTERNAL" }
            }]
        })))
        .mount(&server)
        .await;

    let result = load_asset_files_impl(&server.uri(), "tok", "42".to_string())
        .await
        .unwrap();

    assert_eq!(result["success"], false);
    assert_eq!(result["error"], "INTERNAL: Internal server error");
}

#[tokio::test]
async fn fetch_cloud_song_charts_returns_real_ids() {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/graphql"))
        .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({
            "data": { "simfile": { "dtxFiles": [
                { "id": "10", "label": "BASIC", "level": 5.5 },
                { "id": "11", "label": "EXTREME", "level": 8.8 }
            ] } }
        })))
        .mount(&server)
        .await;

    let result = fetch_cloud_song_charts_impl(&server.uri(), "token", serde_json::json!("42"))
        .await
        .expect("charts");

    assert_eq!(result["success"], serde_json::json!(true));
    let charts = result["data"].as_array().expect("data array");
    assert_eq!(charts.len(), 2);
    assert_eq!(charts[0]["id"], serde_json::json!("10"));
    assert_eq!(charts[0]["level"], serde_json::json!(5.5));
    assert_eq!(charts[1]["id"], serde_json::json!("11"));
}

#[tokio::test]
async fn fetch_cloud_song_charts_returns_failure_when_simfile_null() {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/graphql"))
        .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({
            "data": { "simfile": null }
        })))
        .mount(&server)
        .await;

    let result = fetch_cloud_song_charts_impl(&server.uri(), "token", serde_json::json!("42"))
        .await
        .expect("charts");

    assert_eq!(result["success"], serde_json::json!(false));
    assert_eq!(result["error"], serde_json::json!("Simfile not found"));
}

#[tokio::test]
async fn upload_scores_returns_result() {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/graphql"))
        .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({
            "data": { "uploadScores": {
                "updatedCharts": 1, "insertedScores": 3,
                "skipped": [ { "chartId": "99", "reason": "Chart not visible" } ]
            } }
        })))
        .mount(&server)
        .await;

    let payload = serde_json::json!({ "charts": [
        { "chartId": "10", "playCount": 7, "clearCount": 5, "scores": [
            { "isBest": true, "cleared": true, "fullCombo": false, "score": 950000 }
        ] }
    ] });
    let result = upload_scores_impl(&server.uri(), "token", payload)
        .await
        .expect("upload");

    assert_eq!(result["success"], serde_json::json!(true));
    assert_eq!(result["data"]["updatedCharts"], serde_json::json!(1));
    assert_eq!(result["data"]["insertedScores"], serde_json::json!(3));
    assert_eq!(
        result["data"]["skipped"][0]["chartId"],
        serde_json::json!("99")
    );
}

#[tokio::test]
async fn upload_scores_wraps_payload_as_graphql_input_variable() {
    // Pin the request body shape: upload_scores_impl must wrap the IPC
    // payload as { "variables": { "input": { "charts": [...] } } } — the
    // GraphQL mutation variable is `input`, not the bare payload. A
    // regression that drops the wrapping (e.g. sending { "variables": {
    // "charts": [...] } }) would silently send an empty/null input to the
    // server and produce confusing "no scores" skips.
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/graphql"))
        .and(body_partial_json(serde_json::json!({
            "variables": {
                "input": {
                    "charts": [
                        { "chartId": "10", "playCount": 7, "clearCount": 5 }
                    ]
                }
            }
        })))
        .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({
            "data": { "uploadScores": { "updatedCharts": 1, "insertedScores": 1, "skipped": [] } }
        })))
        .mount(&server)
        .await;

    let payload = serde_json::json!({ "charts": [
        { "chartId": "10", "playCount": 7, "clearCount": 5, "scores": [
            { "isBest": true, "cleared": true, "fullCombo": false, "score": 950000 }
        ] }
    ] });
    let result = upload_scores_impl(&server.uri(), "token", payload)
        .await
        .expect("upload");

    assert_eq!(result["success"], serde_json::json!(true));
    assert_eq!(result["data"]["updatedCharts"], serde_json::json!(1));
}

#[tokio::test]
async fn upload_scores_surfaces_graphql_error() {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/graphql"))
        .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({
            "errors": [ { "message": "Not authenticated", "extensions": { "code": "FORBIDDEN" } } ]
        })))
        .mount(&server)
        .await;

    let result = upload_scores_impl(&server.uri(), "token", serde_json::json!({ "charts": [] }))
        .await
        .expect("upload");

    assert_eq!(result["success"], serde_json::json!(false));
    assert!(result["error"]
        .as_str()
        .unwrap()
        .contains("Not authenticated"));
}

#[tokio::test]
async fn upload_scores_rejects_payload_missing_charts_array() {
    // No mock server needed — validation short-circuits before the network call.
    let result = upload_scores_impl("http://unused", "token", serde_json::json!({}))
        .await
        .expect("upload");
    assert_eq!(result["success"], serde_json::json!(false));
    assert!(result["error"]
        .as_str()
        .unwrap()
        .contains("missing 'charts'"));
}

#[tokio::test]
async fn upload_scores_rejects_payload_with_non_array_charts() {
    let result = upload_scores_impl(
        "http://unused",
        "token",
        serde_json::json!({ "charts": "not-an-array" }),
    )
    .await
    .expect("upload");
    assert_eq!(result["success"], serde_json::json!(false));
    assert!(result["error"]
        .as_str()
        .unwrap()
        .contains("missing 'charts'"));
}

#[tokio::test]
async fn upload_scores_rejects_chart_missing_chart_id() {
    let result = upload_scores_impl(
        "http://unused",
        "token",
        serde_json::json!({ "charts": [
            { "playCount": 1, "clearCount": 0, "scores": [] }
        ] }),
    )
    .await
    .expect("upload");
    assert_eq!(result["success"], serde_json::json!(false));
    assert!(result["error"].as_str().unwrap().contains("chartId"));
}

#[tokio::test]
async fn upload_scores_rejects_negative_play_count() {
    let result = upload_scores_impl(
        "http://unused",
        "token",
        serde_json::json!({ "charts": [
            { "chartId": "10", "playCount": -1, "clearCount": 0, "scores": [] }
        ] }),
    )
    .await
    .expect("upload");
    assert_eq!(result["success"], serde_json::json!(false));
    assert!(result["error"].as_str().unwrap().contains("non-negative"));
}

#[tokio::test]
async fn upload_scores_rejects_chart_missing_scores_array() {
    let result = upload_scores_impl(
        "http://unused",
        "token",
        serde_json::json!({ "charts": [
            { "chartId": "10", "playCount": 1, "clearCount": 0 }
        ] }),
    )
    .await
    .expect("upload");
    assert_eq!(result["success"], serde_json::json!(false));
    assert!(result["error"].as_str().unwrap().contains("scores"));
}

#[tokio::test]
async fn upload_scores_rejects_chart_with_excessive_scores() {
    // 1001 score entries on a single chart exceeds the IPC sanity cap
    // (IPC_MAX_SCORES_PER_CHART). No mock needed.
    let scores: Vec<serde_json::Value> = (0..1001)
        .map(|_| {
            serde_json::json!({
                "score": 800000,
                "isBest": 0,
                "cleared": 1,
                "fullCombo": 0
            })
        })
        .collect();
    let result = upload_scores_impl(
        "http://unused",
        "token",
        serde_json::json!({ "charts": [
            { "chartId": "10", "playCount": 1, "clearCount": 0, "scores": scores }
        ] }),
    )
    .await
    .expect("upload");
    assert_eq!(result["success"], serde_json::json!(false));
    assert!(result["error"]
        .as_str()
        .unwrap()
        .contains("too many scores"));
}

#[tokio::test]
async fn upload_scores_rejects_excessive_chart_count() {
    // 1001 charts exceeds the IPC sanity cap (1000). No mock needed.
    let charts: Vec<serde_json::Value> = (0..1001)
        .map(|i| {
            serde_json::json!({
                "chartId": i.to_string(),
                "playCount": 1,
                "clearCount": 0,
                "scores": []
            })
        })
        .collect();
    let result = upload_scores_impl(
        "http://unused",
        "token",
        serde_json::json!({ "charts": charts }),
    )
    .await
    .expect("upload");
    assert_eq!(result["success"], serde_json::json!(false));
    assert!(result["error"]
        .as_str()
        .unwrap()
        .contains("too many charts"));
}

#[tokio::test]
async fn upload_scores_rejects_chart_id_with_invalid_type() {
    // chartId must be a string or number. A boolean is neither, so the
    // defense-in-depth guard rejects it before the network round-trip.
    let result = upload_scores_impl(
        "http://unused",
        "token",
        serde_json::json!({ "charts": [
            { "chartId": true, "playCount": 1, "clearCount": 0, "scores": [] }
        ] }),
    )
    .await
    .expect("upload");
    assert_eq!(result["success"], serde_json::json!(false));
    assert!(result["error"]
        .as_str()
        .unwrap()
        .contains("chartId' must be a string or number"));
}

#[tokio::test]
async fn upload_scores_rejects_chart_missing_play_count() {
    let result = upload_scores_impl(
        "http://unused",
        "token",
        serde_json::json!({ "charts": [
            { "chartId": "10", "clearCount": 0, "scores": [] }
        ] }),
    )
    .await
    .expect("upload");
    assert_eq!(result["success"], serde_json::json!(false));
    assert!(result["error"]
        .as_str()
        .unwrap()
        .contains("missing 'playCount'"));
}

#[tokio::test]
async fn upload_scores_rejects_non_integer_play_count() {
    // A non-numeric string can't be parsed as an integer.
    let result = upload_scores_impl(
        "http://unused",
        "token",
        serde_json::json!({ "charts": [
            { "chartId": "10", "playCount": "abc", "clearCount": 0, "scores": [] }
        ] }),
    )
    .await
    .expect("upload");
    assert_eq!(result["success"], serde_json::json!(false));
    assert!(result["error"]
        .as_str()
        .unwrap()
        .contains("playCount' must be an integer"));
}

#[tokio::test]
async fn upload_scores_rejects_negative_clear_count() {
    // The negative-check runs for both playCount and clearCount. playCount=0
    // passes, so the loop reaches clearCount=-1 and rejects it — covering
    // the clearCount half of the non-negative guard.
    let result = upload_scores_impl(
        "http://unused",
        "token",
        serde_json::json!({ "charts": [
            { "chartId": "10", "playCount": 0, "clearCount": -1, "scores": [] }
        ] }),
    )
    .await
    .expect("upload");
    assert_eq!(result["success"], serde_json::json!(false));
    assert!(result["error"]
        .as_str()
        .unwrap()
        .contains("clearCount' must be non-negative"));
}

#[tokio::test]
async fn fetch_cloud_song_charts_returns_empty_when_dtx_files_absent() {
    // A simfile whose `dtxFiles` field is missing or non-array degrades to an
    // empty chart list (success, not an error) rather than aborting the parse.
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/graphql"))
        .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({
            "data": { "simfile": {} }
        })))
        .mount(&server)
        .await;

    let result = fetch_cloud_song_charts_impl(&server.uri(), "token", serde_json::json!("42"))
        .await
        .expect("charts");

    assert_eq!(result["success"], serde_json::json!(true));
    assert_eq!(result["data"], serde_json::json!([]));
}

// ---------------------------------------------------------------------------
// classify_metadata_auth_error — maps DesktopError messages to the
// coarse-grained DriveMetadataError categories reconciliation acts on.
// ---------------------------------------------------------------------------
#[test]
fn classify_metadata_auth_error_maps_network_messages_to_network() {
    for message in [
        "Network error: connection refused",
        "Request timed out after 30000ms",
        "timeout contacting auth server",
    ] {
        assert_eq!(
            classify_metadata_auth_error(DesktopError::Message(message.to_string())),
            crate::google_drive::DriveMetadataError::Network,
            "expected Network for message: {message}"
        );
    }
}

#[test]
fn classify_metadata_auth_error_maps_other_messages_to_authentication() {
    // A non-network failure (e.g. a missing session) is an auth problem, not a
    // transient outage — collapsing it into Network would let reconciliation
    // retry forever instead of prompting re-authentication.
    assert_eq!(
        classify_metadata_auth_error(DesktopError::Message("No active session".to_string())),
        crate::google_drive::DriveMetadataError::Authentication
    );
}

// ---------------------------------------------------------------------------
// search_cloud_songs_impl — exclude_ids coercion of non-string values.
// ---------------------------------------------------------------------------
#[tokio::test]
async fn search_cloud_songs_impl_coerces_numeric_exclude_ids_to_strings() {
    // The renderer may send exclude ids as numbers; the GraphQL variable is
    // [ID!] (strings), so numeric ids must be stringified rather than dropped.
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/graphql"))
        .and(body_partial_json(serde_json::json!({
            "variables": {
                "query": "Song",
                "limit": 8,
                "excludeIds": ["1", "2"]
            }
        })))
        .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({
            "data": { "simfileSearch": [] }
        })))
        .mount(&server)
        .await;

    let result = search_cloud_songs_impl(
        &server.uri(),
        "token-1",
        "Song".to_string(),
        None,
        Some(vec![serde_json::json!(1), serde_json::json!(2)]),
    )
    .await
    .expect("result");

    assert_eq!(result["success"], serde_json::json!(true));
}

// ---------------------------------------------------------------------------
// update_drive_file_impl — null mutation response.
// ---------------------------------------------------------------------------
#[tokio::test]
async fn update_drive_file_impl_returns_definitive_unavailable_for_null_response() {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/graphql"))
        .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({
            "data": { "updateSimfileDriveFileGuarded": null }
        })))
        .mount(&server)
        .await;

    let error = update_drive_file_impl(
        &server.uri(),
        "token-1",
        "42",
        "drive-file-42",
        "https://drive.google.com/uc?id=drive-file-42",
        "user-1",
        None,
    )
    .await
    .expect_err("null mutation response is definitive loss");

    assert_eq!(
        error,
        crate::google_drive::DriveMetadataError::DefinitiveUnavailable
    );
}

// ---------------------------------------------------------------------------
// fetch_cloud_song_charts_impl — GraphQL error branch.
// ---------------------------------------------------------------------------
#[tokio::test]
async fn fetch_cloud_song_charts_impl_returns_failure_on_graphql_error() {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/graphql"))
        .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({
            "errors": [{ "message": "forbidden", "extensions": { "code": "FORBIDDEN" } }]
        })))
        .mount(&server)
        .await;

    let result = fetch_cloud_song_charts_impl(&server.uri(), "token-1", serde_json::json!("42"))
        .await
        .expect("result");

    assert_eq!(result["success"], serde_json::json!(false));
    assert!(result["error"].as_str().unwrap().contains("forbidden"));
}

// ---------------------------------------------------------------------------
// drive_metadata_graphql_data error-code classification (via
// fetch_owner_drive_simfile_impl). Each GraphQL error code maps to a
// coarse-grained category so reconciliation never deletes a recoverable
// Drive object.
// ---------------------------------------------------------------------------
#[tokio::test]
async fn drive_metadata_classifies_not_found_code_as_definitive_unavailable() {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/graphql"))
        .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({
            "errors": [{ "message": "not found", "extensions": { "code": "NOT_FOUND" } }]
        })))
        .mount(&server)
        .await;

    let error = fetch_owner_drive_simfile_impl(&server.uri(), "token-1", "42", "user-1")
        .await
        .expect_err("NOT_FOUND is definitive loss");

    assert_eq!(
        error,
        crate::google_drive::DriveMetadataError::DefinitiveUnavailable
    );
}

#[tokio::test]
async fn drive_metadata_classifies_binding_mismatch_code_as_binding_mismatch() {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/graphql"))
        .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({
            "errors": [{
                "message": "Simfile Drive binding changed since the expected previous value",
                "extensions": { "code": "DRIVE_BINDING_MISMATCH" }
            }]
        })))
        .mount(&server)
        .await;

    let error = fetch_owner_drive_simfile_impl(&server.uri(), "token-1", "42", "user-1")
        .await
        .expect_err("DRIVE_BINDING_MISMATCH is a guard failure, not deletion");

    assert_eq!(
        error,
        crate::google_drive::DriveMetadataError::BindingMismatch
    );
}

#[tokio::test]
async fn drive_metadata_classifies_internal_server_error_code_as_service_unavailable() {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/graphql"))
        .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({
            "errors": [{
                "message": "boom",
                "extensions": { "code": "INTERNAL_SERVER_ERROR" }
            }]
        })))
        .mount(&server)
        .await;

    let error = fetch_owner_drive_simfile_impl(&server.uri(), "token-1", "42", "user-1")
        .await
        .expect_err("INTERNAL_SERVER_ERROR is transient");

    assert_eq!(
        error,
        crate::google_drive::DriveMetadataError::ServiceUnavailable
    );
}

#[tokio::test]
async fn drive_metadata_classifies_service_unavailable_code_as_service_unavailable() {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/graphql"))
        .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({
            "errors": [{
                "message": "down",
                "extensions": { "code": "SERVICE_UNAVAILABLE" }
            }]
        })))
        .mount(&server)
        .await;

    let error = fetch_owner_drive_simfile_impl(&server.uri(), "token-1", "42", "user-1")
        .await
        .expect_err("SERVICE_UNAVAILABLE is transient");

    assert_eq!(
        error,
        crate::google_drive::DriveMetadataError::ServiceUnavailable
    );
}

#[tokio::test]
async fn drive_metadata_classifies_unauthenticated_code_as_authentication() {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/graphql"))
        .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({
            "errors": [{
                "message": "log in",
                "extensions": { "code": "UNAUTHENTICATED" }
            }]
        })))
        .mount(&server)
        .await;

    let error = fetch_owner_drive_simfile_impl(&server.uri(), "token-1", "42", "user-1")
        .await
        .expect_err("UNAUTHENTICATED requires re-auth");

    assert_eq!(
        error,
        crate::google_drive::DriveMetadataError::Authentication
    );
}

#[tokio::test]
async fn drive_metadata_classifies_unknown_error_code_as_invalid_response() {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/graphql"))
        .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({
            "errors": [{
                "message": "weird",
                "extensions": { "code": "SOMETHING_UNEXPECTED" }
            }]
        })))
        .mount(&server)
        .await;

    let error = fetch_owner_drive_simfile_impl(&server.uri(), "token-1", "42", "user-1")
        .await
        .expect_err("unknown code is malformed, not absence");

    assert_eq!(
        error,
        crate::google_drive::DriveMetadataError::InvalidResponse
    );
}

#[tokio::test]
async fn drive_metadata_classifies_4xx_non_auth_status_as_invalid_response() {
    // A 404/422 is neither an auth failure (401/403) nor a server outage
    // (5xx); it surfaces as InvalidResponse so reconciliation leaves the
    // Drive object intact rather than claiming absence.
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/graphql"))
        .respond_with(ResponseTemplate::new(404).set_body_json(serde_json::json!({
            "error": "not found"
        })))
        .mount(&server)
        .await;

    let error = fetch_owner_drive_simfile_impl(&server.uri(), "token-1", "42", "user-1")
        .await
        .expect_err("4xx non-auth is invalid response");

    assert_eq!(
        error,
        crate::google_drive::DriveMetadataError::InvalidResponse
    );
}

#[tokio::test]
async fn drive_metadata_classifies_403_status_as_authentication() {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/graphql"))
        .respond_with(ResponseTemplate::new(403).set_body_json(serde_json::json!({
            "error": "forbidden"
        })))
        .mount(&server)
        .await;

    let error = fetch_owner_drive_simfile_impl(&server.uri(), "token-1", "42", "user-1")
        .await
        .expect_err("403 is auth failure");

    assert_eq!(
        error,
        crate::google_drive::DriveMetadataError::Authentication
    );
}

// ---------------------------------------------------------------------------
// upload_bytes_to_api — invalid content-type short-circuits before the POST.
// ---------------------------------------------------------------------------
#[tokio::test]
async fn upload_bytes_to_api_returns_failure_for_invalid_content_type() {
    // A malformed MIME string (containing a space) is rejected by
    // Part::mime_str before any network call. No mock server is consulted.
    let result = upload_bytes_to_api(
        "https://unused.example.com",
        "token-1",
        b"bytes".to_vec(),
        "preview.jpg",
        "42",
        Some("not a valid mime"),
    )
    .await;

    assert_eq!(result["success"], serde_json::json!(false));
    assert!(result["error"].as_str().is_some_and(|e| !e.is_empty()));
}

// ---------------------------------------------------------------------------
// upload_name_from_file_name — trailing-slash fallback.
// ---------------------------------------------------------------------------
#[test]
fn upload_name_from_file_name_falls_back_when_stripped_segment_is_empty() {
    // "song/" splits to ["song", ""] → stripped is "" → fall back to the
    // original so we don't upload under an empty name.
    assert_eq!(upload_name_from_file_name("song/"), "song/");
}

// ---------------------------------------------------------------------------
// update_drive_file_impl — ExpectedPreviousDriveFile variants (patch lines
// 529-533). Each variant must serialize the correct optimistic-concurrency
// variables so the server can reject stale cross-device overwrites.
// ---------------------------------------------------------------------------
#[tokio::test]
async fn update_drive_file_impl_sends_expect_no_existing_drive_file_for_none_variant() {
    // ExpectedPreviousDriveFile::None → expectNoExistingDriveFile: true,
    // expectedPreviousDriveFileId: null. This guards FirstUpload against
    // racing with another device that already bound a Drive file.
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/graphql"))
        .and(body_partial_json(serde_json::json!({
            "variables": {
                "expectNoExistingDriveFile": true,
                "expectedPreviousDriveFileId": null
            }
        })))
        .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({
            "data": { "updateSimfileDriveFileGuarded": owner_drive_simfile() }
        })))
        .mount(&server)
        .await;

    let result = update_drive_file_impl(
        &server.uri(),
        "token-1",
        "42",
        "drive-file-42",
        "https://drive.google.com/uc?id=drive-file-42",
        "user-1",
        Some(&ExpectedPreviousDriveFile::None),
    )
    .await
    .expect("updated drive metadata");

    assert_eq!(result.id, "42");

    let requests = server.received_requests().await.expect("received request");
    assert_eq!(requests.len(), 1);
    let body: Value = serde_json::from_slice(&requests[0].body).expect("GraphQL JSON body");
    assert_eq!(body["variables"]["expectNoExistingDriveFile"], true);
    assert!(body["variables"]["expectedPreviousDriveFileId"].is_null());
}

#[tokio::test]
async fn update_drive_file_impl_sends_expected_previous_drive_file_id_for_drive_file_variant() {
    // ExpectedPreviousDriveFile::DriveFile("prev-id") →
    // expectedPreviousDriveFileId: "prev-id", expectNoExistingDriveFile: null.
    // This guards ExplicitReplacement against overwriting a newer binding.
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/graphql"))
        .and(body_partial_json(serde_json::json!({
            "variables": {
                "expectedPreviousDriveFileId": "prev-drive-file",
                "expectNoExistingDriveFile": null
            }
        })))
        .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({
            "data": { "updateSimfileDriveFileGuarded": owner_drive_simfile() }
        })))
        .mount(&server)
        .await;

    let result = update_drive_file_impl(
        &server.uri(),
        "token-1",
        "42",
        "drive-file-42",
        "https://drive.google.com/uc?id=drive-file-42",
        "user-1",
        Some(&ExpectedPreviousDriveFile::DriveFile(
            "prev-drive-file".to_string(),
        )),
    )
    .await
    .expect("updated drive metadata");

    assert_eq!(result.id, "42");

    let requests = server.received_requests().await.expect("received request");
    assert_eq!(requests.len(), 1);
    let body: Value = serde_json::from_slice(&requests[0].body).expect("GraphQL JSON body");
    assert_eq!(
        body["variables"]["expectedPreviousDriveFileId"],
        "prev-drive-file"
    );
    assert!(body["variables"]["expectNoExistingDriveFile"].is_null());
}

// ---------------------------------------------------------------------------
// drive_metadata_graphql_data — HTTP status classification branches.
// `fetch_owner_drive_simfile_impl` routes through `drive_metadata_graphql_data`,
// so these tests exercise the status-code branches indirectly (as the
// production callers do) rather than touching the private helper directly.
// ---------------------------------------------------------------------------
#[tokio::test]
async fn drive_metadata_classifies_429_status_as_service_unavailable() {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/graphql"))
        .respond_with(ResponseTemplate::new(429).set_body_json(json!({ "error": "rate limited" })))
        .mount(&server)
        .await;

    let error = fetch_owner_drive_simfile_impl(&server.uri(), "token-1", "42", "user-1")
        .await
        .expect_err("429 should be service unavailable");

    assert_eq!(
        error,
        crate::google_drive::DriveMetadataError::ServiceUnavailable
    );
}

#[tokio::test]
async fn drive_metadata_classifies_408_status_as_service_unavailable() {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/graphql"))
        .respond_with(
            ResponseTemplate::new(408).set_body_json(json!({ "error": "request timeout" })),
        )
        .mount(&server)
        .await;

    let error = fetch_owner_drive_simfile_impl(&server.uri(), "token-1", "42", "user-1")
        .await
        .expect_err("408 should be service unavailable");

    assert_eq!(
        error,
        crate::google_drive::DriveMetadataError::ServiceUnavailable
    );
}

#[tokio::test]
async fn drive_metadata_classifies_400_status_as_invalid_response() {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/graphql"))
        .respond_with(ResponseTemplate::new(400).set_body_json(json!({ "error": "bad request" })))
        .mount(&server)
        .await;

    let error = fetch_owner_drive_simfile_impl(&server.uri(), "token-1", "42", "user-1")
        .await
        .expect_err("400 should be invalid response");

    assert_eq!(
        error,
        crate::google_drive::DriveMetadataError::InvalidResponse
    );
}

#[tokio::test]
async fn drive_metadata_classifies_404_status_as_invalid_response() {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/graphql"))
        .respond_with(ResponseTemplate::new(404).set_body_json(json!({ "error": "not found" })))
        .mount(&server)
        .await;

    let error = fetch_owner_drive_simfile_impl(&server.uri(), "token-1", "42", "user-1")
        .await
        .expect_err("404 should be invalid response");

    assert_eq!(
        error,
        crate::google_drive::DriveMetadataError::InvalidResponse
    );
}

#[tokio::test]
async fn drive_metadata_classifies_422_status_as_invalid_response() {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/graphql"))
        .respond_with(ResponseTemplate::new(422).set_body_json(json!({ "error": "unprocessable" })))
        .mount(&server)
        .await;

    let error = fetch_owner_drive_simfile_impl(&server.uri(), "token-1", "42", "user-1")
        .await
        .expect_err("422 should be invalid response");

    assert_eq!(
        error,
        crate::google_drive::DriveMetadataError::InvalidResponse
    );
}

// ---------------------------------------------------------------------------
// authenticated_user_id — derives the Drumery user id from the native
// AuthState session. It must surface an Authentication error whenever the
// session is missing, lacks a user id, or carries a blank id, so that Drive
// commands never operate on an unauthenticated identity.
// ---------------------------------------------------------------------------
#[tokio::test]
async fn authenticated_user_id_errors_when_session_is_absent() {
    let state = AuthState::default();

    let error = authenticated_user_id(&state)
        .await
        .expect_err("missing session is unauthenticated");

    assert_eq!(
        error,
        crate::google_drive::DriveMetadataError::Authentication
    );
}

#[tokio::test]
async fn authenticated_user_id_errors_when_session_lacks_user_id() {
    let state = AuthState::default();
    state
        .set_current_session(Some(json!({ "sessionToken": "tok-1" })))
        .await;

    let error = authenticated_user_id(&state)
        .await
        .expect_err("session without user.id is unauthenticated");

    assert_eq!(
        error,
        crate::google_drive::DriveMetadataError::Authentication
    );
}

#[tokio::test]
async fn authenticated_user_id_errors_when_user_id_is_empty() {
    let state = AuthState::default();
    state
        .set_current_session(Some(json!({
            "sessionToken": "tok-1",
            "user": { "id": "" }
        })))
        .await;

    let error = authenticated_user_id(&state)
        .await
        .expect_err("blank user id is unauthenticated");

    assert_eq!(
        error,
        crate::google_drive::DriveMetadataError::Authentication
    );
}

// ---------------------------------------------------------------------------
// HPA-1191 Drive backup linkage commands.
// ---------------------------------------------------------------------------

#[tokio::test]
async fn drive_backup_status_impl_parses_status_and_sends_bearer() {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/graphql"))
        .and(header("authorization", "Bearer token-1"))
        .and(body_partial_json(
            json!({ "variables": { "accountId": "row-1" } }),
        ))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "data": { "driveBackupStatus": {
                "status": "READY",
                "hasGoogleAccount": true,
                "hasDriveReadonlyScope": true,
                "hasRefreshToken": true,
                "hasUsableAccessToken": true,
                "googleAccountRowId": "row-1",
                "backupRootFolderId": "root-1",
                "backupRootFolderName": "Backup Root"
            } }
        })))
        .mount(&server)
        .await;

    let status = drive_backup_status_impl(&server.uri(), "token-1", Some("row-1".to_string()))
        .await
        .expect("status");
    assert_eq!(status.status, "READY");
    assert_eq!(status.backup_root_folder_id.as_deref(), Some("root-1"));
    let requests = server.received_requests().await.expect("received request");
    let body: Value = serde_json::from_slice(&requests[0].body).expect("GraphQL JSON body");
    assert!(body["query"]
        .as_str()
        .expect("query")
        .contains("driveBackupStatus"));
}

#[tokio::test]
async fn simfile_drive_backup_impl_maps_null_to_none_and_linked_row() {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/graphql"))
        .and(body_partial_json(
            json!({ "variables": { "simfileId": "42" } }),
        ))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "data": { "simfileDriveBackup": null }
        })))
        .mount(&server)
        .await;
    let none = simfile_drive_backup_impl(&server.uri(), "token-1", "42")
        .await
        .expect("unlinked");
    assert!(none.is_none());

    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/graphql"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "data": { "simfileDriveBackup": {
                "simfileId": "42", "folderId": "song-1", "folderName": "Song One", "status": "STALE"
            } }
        })))
        .mount(&server)
        .await;
    let linked = simfile_drive_backup_impl(&server.uri(), "token-1", "42")
        .await
        .expect("linked")
        .expect("some backup");
    assert_eq!(linked.folder_id, "song-1");
    assert_eq!(linked.status, "STALE");
}

#[tokio::test]
async fn simfile_drive_backup_impl_errors_on_missing_or_malformed_field() {
    // A missing simfileDriveBackup field is schema/proxy drift, not "no
    // link": ownership validation must see an error instead.
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/graphql"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "data": { "unrelatedField": null }
        })))
        .mount(&server)
        .await;
    let missing = simfile_drive_backup_impl(&server.uri(), "token-1", "42").await;
    assert!(missing.is_err(), "missing field must be an error");

    // A malformed nested payload fails the strict field parsing too.
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/graphql"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "data": { "simfileDriveBackup": { "simfileId": "42" } }
        })))
        .mount(&server)
        .await;
    let malformed = simfile_drive_backup_impl(&server.uri(), "token-1", "42").await;
    assert!(malformed.is_err(), "malformed payload must be an error");
}

#[tokio::test]
async fn link_backup_folder_impl_surfaces_structured_conflict_with_existing_id() {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/graphql"))
        .and(body_partial_json(json!({
            "variables": { "simfileId": "7", "folderId": "song-1", "replace": false }
        })))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "errors": [{
                "message": "Backup folder is already linked to another simfile",
                "extensions": { "code": "CONFLICT", "existingSimfileId": "42" }
            }]
        })))
        .mount(&server)
        .await;

    let result = link_backup_folder_impl(&server.uri(), "token-1", "7", "song-1", false)
        .await
        .expect("envelope");
    assert!(!result.success);
    assert_eq!(result.code.as_deref(), Some("CONFLICT"));
    assert_eq!(result.existing_simfile_id.as_deref(), Some("42"));
    assert!(result.data.is_none());
}

#[tokio::test]
async fn link_backup_folder_impl_parses_success_and_unlink_returns_true() {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/graphql"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "data": { "linkBackupFolder": {
                "simfileId": "7", "folderId": "song-2", "folderName": "Song Two", "status": "LINKED"
            } }
        })))
        .mount(&server)
        .await;
    let linked = link_backup_folder_impl(&server.uri(), "token-1", "7", "song-2", true)
        .await
        .expect("envelope");
    assert!(linked.success);
    assert_eq!(linked.data.expect("backup").folder_id, "song-2");

    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/graphql"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "data": { "unlinkBackupFolder": null }
        })))
        .mount(&server)
        .await;
    assert!(unlink_backup_folder_impl(&server.uri(), "token-1", "7")
        .await
        .expect("unlink"));
}

fn draft_simfile_json() -> Value {
    json!({
        "id": "99", "displayId": 3, "title": "Draft", "artist": "Artist", "bpm": 140.0,
        "userId": "user-1", "googleDriveFileId": null, "isPublished": false,
        "downloadUrl": null, "previewUrl": null, "videoPreviewUrl": null,
        "publishDate": "2026-01-01", "createdAt": "2026-01-01", "updatedAt": "2026-01-01",
        "dtxFiles": [{ "id": "5", "level": 5.5, "label": "BSC" }]
    })
}

#[tokio::test]
async fn create_linked_draft_impl_is_metadata_only_with_fragment() {
    use crate::api_contracts::{CreateLinkedDraftInput, CreateSimfileLevelInput};
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/graphql"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "data": { "createLinkedDraft": draft_simfile_json() }
        })))
        .mount(&server)
        .await;

    let result = create_linked_draft_impl(
        &server.uri(),
        "token-1",
        CreateLinkedDraftInput {
            title: "Draft".to_string(),
            artist: "Artist".to_string(),
            bpm: 140.0,
            display_id: None,
            folder_id: "song-2".to_string(),
            levels: vec![CreateSimfileLevelInput {
                label: "BSC".to_string(),
                level: 5.5,
                file_name: "basic.dtx".to_string(),
            }],
            publish_date: None,
            download_url: None,
            video_preview_url: None,
        },
    )
    .await
    .expect("draft envelope");

    assert!(result.success);
    assert_eq!(result.simfile_id.as_deref(), Some("99"));
    assert!(!result.data.expect("simfile").is_published);
    // Exactly one GraphQL request: no upload/preview calls on the draft path.
    let requests = server.received_requests().await.expect("received request");
    assert_eq!(requests.len(), 1);
    let body: Value = serde_json::from_slice(&requests[0].body).expect("GraphQL JSON body");
    let query = body["query"].as_str().expect("query");
    assert!(query.contains("createLinkedDraft"));
    assert!(query.contains("fragment DesktopSimfileFull"));
    assert_eq!(body["variables"]["folderId"], "song-2");
    assert_eq!(body["variables"]["dtxFiles"][0]["fileName"], "basic.dtx");
    assert!(body["variables"].get("songPath").is_none());
}

#[tokio::test]
async fn create_linked_draft_impl_surfaces_conflict_existing_id() {
    use crate::api_contracts::CreateLinkedDraftInput;
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/graphql"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "errors": [{
                "message": "Backup folder is already linked to another simfile",
                "extensions": { "code": "CONFLICT", "existingSimfileId": "42" }
            }]
        })))
        .mount(&server)
        .await;

    let result = create_linked_draft_impl(
        &server.uri(),
        "token-1",
        CreateLinkedDraftInput {
            title: "Draft".to_string(),
            artist: "Artist".to_string(),
            bpm: 120.0,
            display_id: None,
            folder_id: "song-1".to_string(),
            levels: vec![],
            publish_date: None,
            download_url: None,
            video_preview_url: None,
        },
    )
    .await
    .expect("draft envelope");
    assert!(!result.success);
    assert_eq!(result.code.as_deref(), Some("CONFLICT"));
    assert_eq!(result.existing_simfile_id.as_deref(), Some("42"));
}

#[tokio::test]
async fn create_linked_draft_impl_forwards_publish_date_and_links() {
    use crate::api_contracts::{CreateLinkedDraftInput, CreateSimfileLevelInput};
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/graphql"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "data": { "createLinkedDraft": draft_simfile_json() }
        })))
        .mount(&server)
        .await;

    create_linked_draft_impl(
        &server.uri(),
        "token-1",
        CreateLinkedDraftInput {
            title: "Draft".to_string(),
            artist: "Artist".to_string(),
            bpm: 140.0,
            display_id: None,
            folder_id: "song-2".to_string(),
            levels: vec![CreateSimfileLevelInput {
                label: "BSC".to_string(),
                level: 5.5,
                file_name: "basic.dtx".to_string(),
            }],
            publish_date: Some("2026-12-01".to_string()),
            download_url: Some("https://drive.google.com/uc?id=zip-1".to_string()),
            video_preview_url: Some("https://www.youtube.com/watch?v=preview".to_string()),
        },
    )
    .await
    .expect("draft envelope");

    let requests = server.received_requests().await.expect("received request");
    let body: Value = serde_json::from_slice(&requests[0].body).expect("GraphQL JSON body");
    let query = body["query"].as_str().expect("query");
    assert!(query.contains("$publishDate: String"));
    assert!(query.contains("$downloadUrl: String"));
    assert!(query.contains("$videoPreviewUrl: String"));
    assert_eq!(body["variables"]["publishDate"], "2026-12-01");
    assert_eq!(
        body["variables"]["downloadUrl"],
        "https://drive.google.com/uc?id=zip-1"
    );
    assert_eq!(
        body["variables"]["videoPreviewUrl"],
        "https://www.youtube.com/watch?v=preview"
    );
}

fn simfile_publication_json(status: &str) -> Value {
    json!({
        "status": status,
        "errorCode": null,
        "errorPaths": [],
        "errorPathCount": 0,
        "publishedAt": null,
        "archiveFileId": null,
        "canPublish": false,
        "isRepublish": false
    })
}

#[test]
fn publication_documents_request_every_simfile_publication_field() {
    let fields = [
        "status",
        "errorCode",
        "errorPaths",
        "errorPathCount",
        "publishedAt",
        "archiveFileId",
        "canPublish",
        "isRepublish",
    ];
    for document in [PUBLISH_SIMFILE_MUTATION, SIMFILE_PUBLICATION_QUERY] {
        for field in fields {
            assert!(
                document.lines().any(|line| line.trim() == field),
                "{field} missing from publication document"
            );
        }
    }
}

#[tokio::test]
async fn publish_simfile_impl_sends_explicit_null_for_absent_link_and_archive() {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/graphql"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "data": { "publishSimfile": simfile_publication_json("PREPARING") }
        })))
        .mount(&server)
        .await;

    let result = publish_simfile_impl(&server.uri(), "token-1", "42", None, None)
        .await
        .expect("publish envelope");

    assert!(result.data.is_some());
    let requests = server.received_requests().await.expect("received requests");
    assert_eq!(requests.len(), 1);
    let body: Value = serde_json::from_slice(&requests[0].body).expect("GraphQL JSON body");
    let variables = body["variables"].as_object().expect("variables object");
    // The server refuses an omitted expectedDownloadUrl, so the key must be
    // present with an explicit null when the song has no download link.
    assert_eq!(variables.get("expectedDownloadUrl"), Some(&Value::Null));
    assert_eq!(variables.get("archive"), Some(&Value::Null));
    assert_eq!(variables["id"], "42");
    let query = body["query"].as_str().expect("query");
    assert!(query.contains(
        "publishSimfile(id: $id, expectedDownloadUrl: $expectedDownloadUrl, archive: $archive)"
    ));
}

#[tokio::test]
async fn publish_simfile_impl_sends_expected_link_and_archive_choice() {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/graphql"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "data": { "publishSimfile": simfile_publication_json("PREPARING") }
        })))
        .mount(&server)
        .await;

    publish_simfile_impl(
        &server.uri(),
        "token-1",
        "42",
        Some("https://drive.google.com/uc?id=old-zip".to_string()),
        Some(DrivePublishArchive::ReplaceLinked),
    )
    .await
    .expect("publish envelope");

    let requests = server.received_requests().await.expect("received requests");
    let body: Value = serde_json::from_slice(&requests[0].body).expect("GraphQL JSON body");
    assert_eq!(
        body["variables"]["expectedDownloadUrl"],
        "https://drive.google.com/uc?id=old-zip"
    );
    assert_eq!(body["variables"]["archive"], "REPLACE_LINKED");
}

#[tokio::test]
async fn publish_simfile_impl_maps_every_publication_field() {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/graphql"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "data": { "publishSimfile": {
                "status": "FAILED",
                "errorCode": "ARCHIVE_NOT_AUTHORIZED",
                "errorPaths": ["Song/basic.dtx"],
                "errorPathCount": 3,
                "publishedAt": null,
                "archiveFileId": "drive-archive-1",
                "canPublish": false,
                "isRepublish": true
            } }
        })))
        .mount(&server)
        .await;

    let result = publish_simfile_impl(&server.uri(), "token-1", "42", None, None)
        .await
        .expect("publish envelope");
    let value = serde_json::to_value(result).expect("serializes");

    assert_eq!(value["success"], true);
    assert_eq!(value["error"], Value::Null);
    assert_eq!(value["code"], Value::Null);
    assert_eq!(value["data"]["status"], "FAILED");
    assert_eq!(value["data"]["errorCode"], "ARCHIVE_NOT_AUTHORIZED");
    assert_eq!(value["data"]["errorPaths"], json!(["Song/basic.dtx"]));
    assert_eq!(value["data"]["errorPathCount"], 3);
    assert_eq!(value["data"]["publishedAt"], Value::Null);
    assert_eq!(value["data"]["archiveFileId"], "drive-archive-1");
    assert_eq!(value["data"]["canPublish"], false);
    assert_eq!(value["data"]["isRepublish"], true);
}

#[tokio::test]
async fn publish_simfile_impl_returns_each_branchable_graphql_code_in_envelope() {
    for code in [
        "NOT_FOUND",
        "CONFLICT",
        "TARGET_CHANGED",
        "SETUP_REQUIRED",
        "PERMISSION_REQUIRED",
        "ARCHIVE_CHOICE_REQUIRED",
        "BAD_USER_INPUT",
        "FORBIDDEN",
    ] {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/graphql"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "errors": [{ "message": "refused", "extensions": { "code": code } }]
            })))
            .mount(&server)
            .await;

        let result = publish_simfile_impl(&server.uri(), "token-1", "42", None, None)
            .await
            .expect("publish envelope");
        let value = serde_json::to_value(result).expect("serializes");

        assert_eq!(value["success"], false, "{code}");
        assert_eq!(value["code"], code);
        assert_eq!(value["data"], Value::Null);
        assert!(value["error"].as_str().expect("error").contains("refused"));
    }
}

#[tokio::test]
async fn simfile_publication_impl_allows_a_null_publication() {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/graphql"))
        .and(body_partial_json(json!({ "variables": { "id": "42" } })))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "data": { "simfilePublication": null }
        })))
        .mount(&server)
        .await;

    let result = simfile_publication_impl(&server.uri(), "token-1", "42")
        .await
        .expect("publication envelope");
    let value = serde_json::to_value(result).expect("serializes");

    assert_eq!(value["success"], true);
    assert_eq!(value["data"], Value::Null);
    assert!(query_of(&server)
        .await
        .contains("simfilePublication(id: $id)"));
}

#[tokio::test]
async fn simfile_publication_impl_reports_graphql_code_on_refusal() {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/graphql"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "errors": [{ "message": "Simfile not found", "extensions": { "code": "NOT_FOUND" } }]
        })))
        .mount(&server)
        .await;

    let result = simfile_publication_impl(&server.uri(), "token-1", "42")
        .await
        .expect("publication envelope");
    let value = serde_json::to_value(result).expect("serializes");

    assert_eq!(value["success"], false);
    assert_eq!(value["code"], "NOT_FOUND");
    assert_eq!(value["data"], Value::Null);
}

async fn query_of(server: &MockServer) -> String {
    let requests = server.received_requests().await.expect("received requests");
    let body: Value = serde_json::from_slice(&requests[0].body).expect("GraphQL JSON body");
    body["query"].as_str().expect("query").to_string()
}

#[tokio::test]
async fn relative_posix_path_rejects_outside_root_and_root_itself() {
    let workspace = tempfile::tempdir().expect("workspace");
    let outside = tempfile::tempdir().expect("outside");
    let song = workspace.path().join("Artist").join("Song");
    fs::create_dir_all(&song).expect("song dir");

    let relative =
        relative_posix_path_within_workspace(song.to_str().expect("utf8"), workspace.path())
            .await
            .expect("inside path");
    assert_eq!(relative, "Artist/Song");

    assert!(
        relative_posix_path_within_workspace(
            outside.path().to_str().expect("utf8"),
            workspace.path()
        )
        .await
        .is_err(),
        "paths outside the workspace root must be rejected"
    );
    assert!(
        relative_posix_path_within_workspace(
            workspace.path().to_str().expect("utf8"),
            workspace.path()
        )
        .await
        .is_err(),
        "the workspace root itself has no relative song path"
    );
    // Traversal text must never resolve to a relative path either.
    let traversal = workspace
        .path()
        .join("Artist")
        .join("..")
        .join("..")
        .join("escape");
    assert!(
        relative_posix_path_within_workspace(traversal.to_str().expect("utf8"), workspace.path())
            .await
            .is_err(),
        "traversal escaping the root must be rejected"
    );
}

#[tokio::test]
async fn discover_sends_relative_paths_only_and_marks_outside_invalid() {
    let workspace = tempfile::tempdir().expect("workspace");
    let outside = tempfile::tempdir().expect("outside");
    let song = workspace.path().join("Artist").join("Song");
    fs::create_dir_all(&song).expect("song dir");

    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/graphql"))
        .and(body_partial_json(
            json!({ "variables": { "paths": ["Artist/Song"] } }),
        ))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "data": { "discoverBackupFolders": {
                "googleAccountRowId": "row-1",
                "backupRootFolderId": "root-1",
                "results": [{
                    "path": "Artist/Song", "status": "UNIQUE", "folderId": "song-1",
                    "folderName": "Song", "linkedSimfileId": null, "candidates": []
                }]
            } }
        })))
        .mount(&server)
        .await;

    let results = discover_backup_folders_impl(
        &server.uri(),
        "token-1",
        &[
            song.to_str().expect("utf8").to_string(),
            outside.path().to_str().expect("utf8").to_string(),
        ],
        workspace.path(),
    )
    .await
    .expect("discovery");

    assert_eq!(results.len(), 2);
    assert_eq!(results[0].status, "UNIQUE");
    assert_eq!(results[0].path, "Artist/Song");
    assert_eq!(results[1].status, "INVALID");
    // Only the relative path was sent; the absolute outside path never left native.
    let requests = server.received_requests().await.expect("received request");
    assert_eq!(requests.len(), 1);
    let body: Value = serde_json::from_slice(&requests[0].body).expect("GraphQL JSON body");
    assert_eq!(body["variables"]["paths"], json!(["Artist/Song"]));
    let raw_body = String::from_utf8_lossy(&requests[0].body);
    assert!(!raw_body.contains(workspace.path().to_str().expect("utf8")));
    assert!(!raw_body.contains(outside.path().to_str().expect("utf8")));
}

fn account_settings_url_for(simfile_id: Option<&str>) -> String {
    let _guard = crate::logout_env_lock()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let previous_api = std::env::var("VITE_DTX_API_URL").ok();
    let previous_web = std::env::var("VITE_DTX_WEB_URL").ok();
    std::env::set_var("VITE_DTX_API_URL", "https://api.example.com");
    std::env::set_var("VITE_DTX_WEB_URL", "https://dtx.example.com");
    let url = crate::auth::account_drive_settings_url(simfile_id).expect("settings url");
    match previous_api {
        Some(value) => std::env::set_var("VITE_DTX_API_URL", value),
        None => std::env::remove_var("VITE_DTX_API_URL"),
    }
    match previous_web {
        Some(value) => std::env::set_var("VITE_DTX_WEB_URL", value),
        None => std::env::remove_var("VITE_DTX_WEB_URL"),
    }
    url
}

#[test]
fn account_drive_settings_url_is_fixed_account_route_without_token() {
    let url = account_settings_url_for(None);

    assert_eq!(url, "https://dtx.example.com/app/account");
    assert!(!url.contains("token"));
}

#[test]
fn account_drive_settings_url_names_a_digits_only_simfile_id() {
    assert_eq!(
        account_settings_url_for(Some("42")),
        "https://dtx.example.com/app/account?authorizeArchive=42"
    );
    for ignored in ["", " 7", "7 ", "../7", "7&x=1", "7#frag", "abc", "-1"] {
        assert_eq!(
            account_settings_url_for(Some(ignored)),
            "https://dtx.example.com/app/account",
            "{ignored:?} must be ignored"
        );
    }
}

/// Echoes one UNIQUE discovery row per requested path, so chunk-count and
/// ordering assertions work for batches of any size. Each response carries
/// the server account/root snapshot the chunk was computed against.
struct EchoDiscoveryResponder;

fn discovery_page(account: &str, root: &str, paths: &[Value]) -> Value {
    let rows: Vec<Value> = paths
        .iter()
        .map(|path| {
            json!({
                "path": path,
                "status": "UNIQUE",
                "folderId": "folder-1",
                "folderName": "Song",
                "linkedSimfileId": null,
                "candidates": []
            })
        })
        .collect();
    json!({
        "data": { "discoverBackupFolders": {
            "googleAccountRowId": account,
            "backupRootFolderId": root,
            "results": rows
        }}
    })
}

fn requested_paths(request: &wiremock::Request) -> Vec<Value> {
    let body: Value = serde_json::from_slice(&request.body).unwrap_or(Value::Null);
    body.pointer("/variables/paths")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default()
}

impl wiremock::Respond for EchoDiscoveryResponder {
    fn respond(&self, request: &wiremock::Request) -> ResponseTemplate {
        let paths = requested_paths(request);
        ResponseTemplate::new(200).set_body_json(discovery_page("row-1", "root-1", &paths))
    }
}

#[tokio::test]
async fn discover_chunks_batches_above_api_limit_and_merges_in_input_order() {
    let workspace = tempfile::tempdir().expect("workspace");
    let mut song_paths = Vec::new();
    for index in 0..1005 {
        let song = workspace.path().join(format!("Song{index}"));
        fs::create_dir_all(&song).expect("song dir");
        song_paths.push(song.to_str().expect("utf8").to_string());
    }

    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/graphql"))
        .respond_with(EchoDiscoveryResponder)
        .mount(&server)
        .await;

    let results =
        discover_backup_folders_impl(&server.uri(), "token-1", &song_paths, workspace.path())
            .await
            .expect("discovery across chunks");

    // Ordered merge across chunk boundaries (100-path API limit).
    assert_eq!(results.len(), 1005);
    assert_eq!(results[0].path, "Song0");
    assert_eq!(results[99].path, "Song99");
    assert_eq!(results[100].path, "Song100");
    assert_eq!(results[1000].path, "Song1000");
    assert_eq!(results[1004].path, "Song1004");
    for (index, result) in results.iter().enumerate() {
        assert_eq!(result.path, format!("Song{index}"));
        assert_eq!(result.status, "UNIQUE");
    }

    // Eleven GraphQL requests: ten chunks of 100 paths, then the
    // remaining 5 — and none carries absolute workspace paths.
    let requests = server.received_requests().await.expect("received requests");
    assert_eq!(requests.len(), 11);
    let first = requested_paths(&requests[0]);
    let second = requested_paths(&requests[1]);
    let last = requested_paths(&requests[10]);
    assert_eq!(first.len(), 100);
    assert_eq!(second.len(), 100);
    assert_eq!(last.len(), 5);
    let workspace_string = workspace.path().to_str().expect("utf8");
    for request in &requests {
        assert!(!String::from_utf8_lossy(&request.body).contains(workspace_string));
    }
}

/// Flips the local snapshot guard on the first response, simulating an
/// account/workspace switch landing between discovery chunks.
struct FlipGuardResponder {
    flipped: std::sync::Arc<std::sync::atomic::AtomicBool>,
}

impl wiremock::Respond for FlipGuardResponder {
    fn respond(&self, request: &wiremock::Request) -> ResponseTemplate {
        self.flipped
            .store(true, std::sync::atomic::Ordering::SeqCst);
        let paths = requested_paths(request);
        ResponseTemplate::new(200).set_body_json(discovery_page("row-1", "root-1", &paths))
    }
}

#[tokio::test]
async fn discover_guarded_aborts_before_second_chunk_when_snapshot_changes() {
    let workspace = tempfile::tempdir().expect("workspace");
    let mut song_paths = Vec::new();
    for index in 0..1005 {
        let song = workspace.path().join(format!("Song{index}"));
        fs::create_dir_all(&song).expect("song dir");
        song_paths.push(song.to_str().expect("utf8").to_string());
    }

    let flipped = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/graphql"))
        .respond_with(FlipGuardResponder {
            flipped: flipped.clone(),
        })
        .mount(&server)
        .await;

    let guard_flipped = flipped.clone();
    let guard = move || !guard_flipped.load(std::sync::atomic::Ordering::SeqCst);
    let result = discover_backup_folders_impl_guarded(
        &server.uri(),
        "token-1",
        &song_paths,
        workspace.path(),
        Some(&guard),
        None,
    )
    .await;

    // The second chunk is never sent: mixed-root results are rejected
    // wholesale and the caller must rediscover.
    let error = result.expect_err("mid-batch snapshot change must abort discovery");
    assert!(
        error.to_string().contains("changed during discovery"),
        "unexpected error: {error}"
    );
    let requests = server.received_requests().await.expect("received requests");
    assert_eq!(requests.len(), 1);
}

/// Serves discovery pages with a scripted server account/root snapshot per
/// chunk (the last value repeats); optionally omits the snapshot fields.
struct ChunkSnapshotResponder {
    snapshots: Mutex<Vec<(String, String)>>,
    include_snapshot: bool,
}

impl wiremock::Respond for ChunkSnapshotResponder {
    fn respond(&self, request: &wiremock::Request) -> ResponseTemplate {
        let paths = requested_paths(request);
        let mut snapshots = self.snapshots.lock().unwrap_or_else(|e| e.into_inner());
        let (account, root) = if snapshots.len() > 1 {
            snapshots.remove(0)
        } else {
            snapshots.first().cloned().unwrap_or_default()
        };
        let mut page = discovery_page(&account, &root, &paths);
        if !self.include_snapshot {
            page["data"]["discoverBackupFolders"]
                .as_object_mut()
                .expect("page object")
                .remove("googleAccountRowId");
            page["data"]["discoverBackupFolders"]
                .as_object_mut()
                .expect("page object")
                .remove("backupRootFolderId");
        }
        ResponseTemplate::new(200).set_body_json(page)
    }
}

fn chunked_discovery_paths(workspace: &std::path::Path) -> Vec<String> {
    let mut song_paths = Vec::new();
    for index in 0..1005 {
        let song = workspace.join(format!("Song{index}"));
        fs::create_dir_all(&song).expect("song dir");
        song_paths.push(song.to_str().expect("utf8").to_string());
    }
    song_paths
}

fn discovery_request_count(
    requests: &[wiremock::Request],
) -> impl Iterator<Item = &wiremock::Request> {
    requests.iter().filter(|request| {
        let body: Value = serde_json::from_slice(&request.body).unwrap_or(Value::Null);
        body.get("query")
            .and_then(Value::as_str)
            .is_some_and(|query| query.contains("discoverBackupFolders"))
    })
}

#[tokio::test]
async fn discover_server_snapshot_flip_between_chunks_rejects_mixed_results() {
    let workspace = tempfile::tempdir().expect("workspace");
    let song_paths = chunked_discovery_paths(workspace.path());
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/graphql"))
        .respond_with(ChunkSnapshotResponder {
            snapshots: Mutex::new(vec![
                ("row-1".to_string(), "root-1".to_string()),
                ("row-1".to_string(), "root-2".to_string()),
            ]),
            include_snapshot: true,
        })
        .mount(&server)
        .await;

    // No expected snapshot passed: the first chunk's server snapshot is the
    // reference; the second chunk mismatches it and the merge is rejected.
    let result = discover_backup_folders_impl_guarded(
        &server.uri(),
        "token-1",
        &song_paths,
        workspace.path(),
        None,
        None,
    )
    .await;

    let error = result.expect_err("server snapshot flip must reject mixed results");
    assert!(
        error.to_string().contains("changed during discovery"),
        "unexpected error: {error}"
    );
    let requests = server.received_requests().await.expect("received requests");
    assert_eq!(discovery_request_count(&requests).count(), 2);
}

#[tokio::test]
async fn discover_explicit_expected_snapshot_mismatch_rejects_first_chunk() {
    let workspace = tempfile::tempdir().expect("workspace");
    let song_paths = chunked_discovery_paths(workspace.path());
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/graphql"))
        .respond_with(ChunkSnapshotResponder {
            snapshots: Mutex::new(vec![("row-1".to_string(), "root-2".to_string())]),
            include_snapshot: true,
        })
        .mount(&server)
        .await;

    let result = discover_backup_folders_impl_guarded(
        &server.uri(),
        "token-1",
        &song_paths,
        workspace.path(),
        None,
        Some(("row-1", "root-1")),
    )
    .await;

    let error = result.expect_err("expected snapshot mismatch must abort");
    assert!(
        error.to_string().contains("changed during discovery"),
        "unexpected error: {error}"
    );
    let requests = server.received_requests().await.expect("received requests");
    assert_eq!(discovery_request_count(&requests).count(), 1);
}

#[tokio::test]
async fn discover_missing_server_snapshot_is_a_mismatch_not_a_disabled_guard() {
    let workspace = tempfile::tempdir().expect("workspace");
    let song_paths = chunked_discovery_paths(workspace.path());
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/graphql"))
        .respond_with(ChunkSnapshotResponder {
            snapshots: Mutex::new(vec![("row-1".to_string(), "root-1".to_string())]),
            include_snapshot: false,
        })
        .mount(&server)
        .await;

    let result = discover_backup_folders_impl_guarded(
        &server.uri(),
        "token-1",
        &song_paths,
        workspace.path(),
        None,
        None,
    )
    .await;

    let error = result.expect_err("missing snapshot must abort discovery");
    assert!(
        error.to_string().contains("unavailable during discovery"),
        "unexpected error: {error}"
    );
    let requests = server.received_requests().await.expect("received requests");
    assert_eq!(discovery_request_count(&requests).count(), 1);
}

#[tokio::test]
async fn discover_stable_server_snapshot_merges_all_chunks() {
    let workspace = tempfile::tempdir().expect("workspace");
    let song_paths = chunked_discovery_paths(workspace.path());
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/graphql"))
        .respond_with(ChunkSnapshotResponder {
            snapshots: Mutex::new(vec![("row-1".to_string(), "root-1".to_string())]),
            include_snapshot: true,
        })
        .mount(&server)
        .await;

    let results = discover_backup_folders_impl_guarded(
        &server.uri(),
        "token-1",
        &song_paths,
        workspace.path(),
        None,
        None,
    )
    .await
    .expect("stable snapshot merge");

    assert_eq!(results.len(), 1005);
    assert_eq!(results[0].path, "Song0");
    assert_eq!(results[1004].path, "Song1004");
}
