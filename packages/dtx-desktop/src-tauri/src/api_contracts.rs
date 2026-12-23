use serde::{Deserialize, Serialize};
use ts_rs::TS;

/// The Better Auth user fields that cross the native/renderer boundary.
///
/// Better Auth always returns these core fields for a session user. Defaults
/// keep the native decoder tolerant of older/local test fixtures while the
/// generated contract remains the stable renderer-facing shape.
#[derive(Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(
    export,
    export_to = "../../src/renderer/src/lib/generated/native-api-contracts.ts"
)]
pub struct DesktopAuthUser {
    pub id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub email: String,
    #[serde(default)]
    pub email_verified: bool,
    #[serde(default)]
    pub image: Option<String>,
    #[serde(default)]
    pub created_at: String,
    #[serde(default)]
    pub updated_at: String,
}

impl std::fmt::Debug for DesktopAuthUser {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("DesktopAuthUser")
            .field("id", &self.id)
            .field("name", &self.name)
            .field("email", &self.email)
            .field("email_verified", &self.email_verified)
            .field("image", &self.image)
            .field("created_at", &self.created_at)
            .field("updated_at", &self.updated_at)
            .finish()
    }
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(
    export,
    export_to = "../../src/renderer/src/lib/generated/native-api-contracts.ts"
)]
pub struct DesktopAuthSession {
    #[serde(default)]
    pub session_token: String,
    pub user: DesktopAuthUser,
}

impl std::fmt::Debug for DesktopAuthSession {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("DesktopAuthSession")
            .field("session_token", &"<redacted>")
            .field("user", &self.user)
            .finish()
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(
    export,
    export_to = "../../src/renderer/src/lib/generated/native-api-contracts.ts"
)]
pub struct DeviceAuthorizationAttempt {
    pub user_code: String,
    pub verification_uri: String,
    pub verification_uri_complete: String,
    pub expires_at: String,
}

/// Result of a single device authorization poll, as delivered over IPC.
/// Kept beside the other auth DTOs so the generated renderer contract stays
/// the single source of truth for the poll wire shape.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[serde(tag = "status", rename_all = "camelCase")]
#[ts(
    export,
    export_to = "../../src/renderer/src/lib/generated/native-api-contracts.ts"
)]
pub enum DeviceAuthorizationPoll {
    Pending {
        // Explicit rename keeps the IPC wire shape and the generated contract
        // aligned; ts-rs does not forward this enum's container-level
        // camelCase renaming to variant fields.
        #[serde(rename = "retryAfterMs")]
        #[ts(type = "number")]
        retry_after_ms: u64,
    },
    Approved {
        session: DesktopAuthSession,
    },
    Denied,
    Expired,
    InvalidGrant,
}

mod f64_as_number {
    use serde::Serializer;

    pub fn serialize<S>(value: &f64, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: Serializer,
    {
        if value.is_finite()
            && value.fract() == 0.0
            && *value >= i64::MIN as f64
            && *value < i64::MAX as f64
        {
            serializer.serialize_i64(*value as i64)
        } else {
            serializer.serialize_f64(*value)
        }
    }
}

/// Tri-state deserializer for `Option<Option<T>>` that distinguishes an
/// absent field from an explicit `null`.
///
/// The GraphQL `updateSimfile` resolver applies `displayId`, `downloadUrl`,
/// `previewUrl`, and `videoPreviewUrl` only when the input property is
/// `!== undefined`, so an explicit `null` is a valid request to clear the
/// stored value while an omitted property means "leave unchanged". serde's
/// default `Option<Option<T>>` deserialization collapses both `null` and a
/// missing field into `None`, which would silently turn a clear request into
/// a no-op. This module maps:
///
/// - missing field (handled via `#[serde(default)]`) -> `None` (omit)
/// - `null` -> `Some(None)` (clear)
/// - value -> `Some(Some(value))` (set)
///
/// Serialization is left to serde's default `Option` impl, which emits
/// `Some(None)` as `null` and `Some(Some(v))` as `v`; the outer `None` is
/// dropped by `skip_serializing_if = "Option::is_none"`.
mod double_option {
    use serde::{Deserialize, Deserializer};

    pub fn deserialize<'de, T, D>(deserializer: D) -> Result<Option<Option<T>>, D::Error>
    where
        T: Deserialize<'de>,
        D: Deserializer<'de>,
    {
        Option::<T>::deserialize(deserializer).map(Some)
    }
}

#[derive(Debug, Clone, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(
    export,
    export_to = "../../src/renderer/src/lib/generated/native-api-contracts.ts"
)]
pub struct NativeSimfileDtxFile {
    #[ts(type = "number")]
    pub id: i64,
    pub label: String,
    #[serde(with = "f64_as_number")]
    #[ts(type = "number")]
    pub level: f64,
}

#[derive(Debug, Clone, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(
    export,
    export_to = "../../src/renderer/src/lib/generated/native-api-contracts.ts"
)]
pub struct NativeSimfile {
    #[ts(type = "number")]
    pub id: i64,
    #[ts(type = "number | null")]
    pub display_id: Option<i64>,
    pub title: String,
    pub artist: String,
    #[serde(with = "f64_as_number")]
    #[ts(type = "number")]
    pub bpm: f64,
    pub user_id: Option<String>,
    pub google_drive_file_id: Option<String>,
    pub is_published: bool,
    pub download_url: Option<String>,
    pub preview_url: Option<String>,
    pub video_preview_url: Option<String>,
    pub publish_date: String,
    pub created_at: String,
    pub updated_at: String,
    pub dtx_files: Vec<NativeSimfileDtxFile>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(
    export,
    export_to = "../../src/renderer/src/lib/generated/native-api-contracts.ts"
)]
pub struct CreateSimfileLevelInput {
    pub label: String,
    pub level: f64,
    // Exact parsed top-level basename sent as `DtxFileInput.fileName`.
    pub file_name: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(
    export,
    export_to = "../../src/renderer/src/lib/generated/native-api-contracts.ts"
)]
pub struct CreateSimfileRecordInput {
    pub title: String,
    pub artist: String,
    pub bpm: f64,
    #[ts(type = "number | null")]
    pub display_id: Option<i64>,
    pub publish_date: String,
    pub download_url: String,
    pub video_preview_url: String,
    pub levels: Vec<CreateSimfileLevelInput>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(
    export,
    export_to = "../../src/renderer/src/lib/generated/native-api-contracts.ts"
)]
pub struct UpdateSimfileRecordInput {
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub artist: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub bpm: Option<f64>,
    // Tri-state: None = omit (leave unchanged), Some(None) = clear, Some(Some(_)) = set.
    // The GraphQL `updateSimfile` resolver applies displayId only when
    // `!== undefined`, so an explicit null must reach GraphQL as `null`
    // rather than being silently dropped.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "double_option::deserialize"
    )]
    #[ts(optional, type = "number | null")]
    pub display_id: Option<Option<i64>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub is_published: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub publish_date: Option<String>,
    // Tri-state: see `display_id`. downloadUrl is Drive-owned when
    // `google_drive_file_id` is set, but for non-Drive records a null here
    // is a valid request to clear the stored URL.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "double_option::deserialize"
    )]
    #[ts(optional, type = "string | null")]
    pub download_url: Option<Option<String>>,
    // Tri-state: see `display_id`.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "double_option::deserialize"
    )]
    #[ts(optional, type = "string | null")]
    pub video_preview_url: Option<Option<String>>,
}

#[derive(Debug, Clone, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(
    export,
    export_to = "../../src/renderer/src/lib/generated/native-api-contracts.ts"
)]
pub struct FetchUserSimfilesResult {
    pub success: bool,
    pub data: Vec<NativeSimfile>,
    pub from_cache: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(
    export,
    export_to = "../../src/renderer/src/lib/generated/native-api-contracts.ts"
)]
pub struct FetchCloudSongResult {
    pub success: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub cloud_song_data: Option<NativeSimfile>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(
    export,
    export_to = "../../src/renderer/src/lib/generated/native-api-contracts.ts"
)]
pub struct CreateSimfileRecordResult {
    pub success: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub simfile_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub data: Option<NativeSimfile>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub error: Option<String>,
}

/// HPA-1191 owner-only Drive backup status, as returned by the
/// `driveBackupStatus` GraphQL operation. Contains no credentials.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(
    export,
    export_to = "../../src/renderer/src/lib/generated/native-api-contracts.ts"
)]
pub struct DriveBackupStatusInfo {
    pub status: String,
    pub has_google_account: bool,
    pub has_drive_readonly_scope: bool,
    pub has_refresh_token: bool,
    pub has_usable_access_token: bool,
    pub google_account_row_id: Option<String>,
    pub backup_root_folder_id: Option<String>,
    pub backup_root_folder_name: Option<String>,
}

/// One ambiguous Drive folder candidate from backup discovery.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(
    export,
    export_to = "../../src/renderer/src/lib/generated/native-api-contracts.ts"
)]
pub struct DriveFolderCandidate {
    pub folder_id: String,
    pub folder_name: String,
    pub linked_simfile_id: Option<String>,
}

/// Per-path backup discovery result. `path` is the POSIX relative path that
/// was sent to the API (native-computed against the trusted workspace root).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(
    export,
    export_to = "../../src/renderer/src/lib/generated/native-api-contracts.ts"
)]
pub struct DriveBackupDiscoveryResult {
    pub path: String,
    pub status: String,
    pub folder_id: Option<String>,
    pub folder_name: Option<String>,
    pub linked_simfile_id: Option<String>,
    pub candidates: Vec<DriveFolderCandidate>,
}

/// Dedicated owner-only backup linkage for one simfile.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(
    export,
    export_to = "../../src/renderer/src/lib/generated/native-api-contracts.ts"
)]
pub struct SimfileDriveBackupInfo {
    #[ts(type = "string")]
    pub simfile_id: String,
    pub folder_id: String,
    pub folder_name: Option<String>,
    pub status: String,
}

/// Envelope for `link_backup_folder`: structured failures carry the GraphQL
/// error code and, for owned-holder CONFLICTs, the existing simfile id so the
/// renderer can reload/discover and retry explicitly.
#[derive(Debug, Clone, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(
    export,
    export_to = "../../src/renderer/src/lib/generated/native-api-contracts.ts"
)]
pub struct LinkBackupFolderResult {
    pub success: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub data: Option<SimfileDriveBackupInfo>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub existing_simfile_id: Option<String>,
}

/// Metadata-only draft input. Deliberately has no song path: creating a
/// linked draft never reads local files or uploads previews.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(
    export,
    export_to = "../../src/renderer/src/lib/generated/native-api-contracts.ts"
)]
pub struct CreateLinkedDraftInput {
    pub title: String,
    pub artist: String,
    pub bpm: f64,
    #[ts(type = "number | null")]
    pub display_id: Option<i64>,
    pub folder_id: String,
    pub levels: Vec<CreateSimfileLevelInput>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub publish_date: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub download_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub video_preview_url: Option<String>,
}

/// Archive choice for `publishSimfile`, sent as the GraphQL enum name.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
#[ts(
    export,
    export_to = "../../src/renderer/src/lib/generated/native-api-contracts.ts"
)]
pub enum DrivePublishArchive {
    CreateNew,
    ReplaceLinked,
}

/// Owner-only publication state of one song. Status and error codes are the
/// server's enum names, passed through as strings like the other Drive backup
/// envelopes.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(
    export,
    export_to = "../../src/renderer/src/lib/generated/native-api-contracts.ts"
)]
pub struct SimfilePublicationInfo {
    pub status: Option<String>,
    pub error_code: Option<String>,
    pub error_paths: Vec<String>,
    pub error_path_count: u32,
    pub published_at: Option<String>,
    pub archive_file_id: Option<String>,
    pub can_publish: bool,
    pub is_republish: bool,
}

/// Envelope for `publish_simfile` and `simfile_publication`. Failures carry
/// the GraphQL `extensions.code` (for example `TARGET_CHANGED`) in `code`.
/// `data` is null on failure, and `simfile_publication` answers null when the
/// song has no publication yet.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(
    export,
    export_to = "../../src/renderer/src/lib/generated/native-api-contracts.ts"
)]
pub struct SimfilePublicationResult {
    pub success: bool,
    pub data: Option<SimfilePublicationInfo>,
    pub error: Option<String>,
    pub code: Option<String>,
}

/// Envelope for `create_linked_draft`, mirroring `CreateSimfileRecordResult`
/// plus the structured CONFLICT fields.
#[derive(Debug, Clone, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(
    export,
    export_to = "../../src/renderer/src/lib/generated/native-api-contracts.ts"
)]
pub struct CreateLinkedDraftResult {
    pub success: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub simfile_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub data: Option<NativeSimfile>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub existing_simfile_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(
    export,
    export_to = "../../src/renderer/src/lib/generated/native-api-contracts.ts"
)]
pub struct UpdateSimfileRecordResult {
    pub success: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub data: Option<NativeSimfile>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub error: Option<String>,
}
