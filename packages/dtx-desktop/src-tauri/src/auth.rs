use crate::api_contracts::{
    DesktopAuthSession, DesktopAuthUser, DeviceAuthorizationAttempt, DeviceAuthorizationPoll,
};
use crate::device_auth::{
    api_base_url_from_values, infer_web_origin_from_api_url, web_origin_from_values,
    DeviceAuthClient, DeviceAuthError, DeviceAuthorizationFlow, DevicePollResult,
};
use crate::error::{DesktopError, Result};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Instant;
use tauri::{AppHandle, Manager, Runtime};
use tauri_plugin_opener::OpenerExt;
use tokio::sync::Mutex as AsyncMutex;
use url::Url;

#[derive(Debug, Clone)]
struct PendingDeviceAuthorization {
    client: DeviceAuthClient,
    flow: DeviceAuthorizationFlow,
    next_poll_at: Instant,
}

#[derive(Debug, Default)]
struct PendingDeviceState {
    generation: u64,
    pending: Option<PendingDeviceAuthorization>,
}

#[derive(Debug, Clone, Default)]
pub struct AuthState {
    current_session: Arc<AsyncMutex<Option<DesktopAuthSession>>>,
    session_generation: Arc<AtomicU64>,
    pending_device: Arc<AsyncMutex<PendingDeviceState>>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct AuthSessionEpoch {
    user_id: String,
    generation: u64,
}

impl AuthSessionEpoch {
    pub(crate) fn user_id(&self) -> &str {
        &self.user_id
    }

    pub(crate) fn generation(&self) -> u64 {
        self.generation
    }
}

impl AuthState {
    #[cfg(all(feature = "e2e", debug_assertions))]
    pub(crate) fn for_e2e_user(user_id: &str) -> Result<Self> {
        if user_id.is_empty()
            || user_id.trim() != user_id
            || user_id.len() > 512
            || !user_id
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
        {
            return Err(DesktopError::Message(
                "DTX_E2E_DRUMERY_USER_ID is invalid".to_string(),
            ));
        }

        Ok(Self {
            current_session: Arc::new(AsyncMutex::new(Some(crate::e2e::seeded_auth_session(
                user_id,
            )))),
            session_generation: Arc::new(AtomicU64::new(1)),
            pending_device: Arc::new(AsyncMutex::new(PendingDeviceState::default())),
        })
    }

    /// Returns the Better Auth-shaped session as JSON for existing native
    /// ownership helpers. The serialized credential is the opaque
    /// `sessionToken`.
    #[allow(dead_code)]
    pub async fn current_session(&self) -> Option<Value> {
        self.current_session
            .lock()
            .await
            .as_ref()
            .and_then(|session| serde_json::to_value(session).ok())
    }

    pub(crate) async fn current_session_typed(&self) -> Option<DesktopAuthSession> {
        self.current_session.lock().await.clone()
    }

    pub(crate) async fn current_session_token(&self) -> Result<String> {
        self.current_session_typed()
            .await
            .map(|session| session.session_token)
            .filter(|token| !token.trim().is_empty())
            .ok_or_else(|| DesktopError::Message("No authenticated session".to_string()))
    }

    /// Bearer token + owner identity from ONE locked session snapshot,
    /// verified against the owner the renderer captured before invoking.
    /// An account switch landing between the renderer invoke and this
    /// acquisition refuses instead of executing under the new account:
    /// the token returned here is always provably the expected owner's.
    pub(crate) async fn current_session_token_for_user(
        &self,
        expected_user_id: &str,
    ) -> Result<String> {
        let session = self.current_session.lock().await;
        let session = session
            .as_ref()
            .ok_or_else(|| DesktopError::Message("No authenticated session".to_string()))?;
        if session.user.id.trim() != expected_user_id.trim() {
            return Err(DesktopError::Message(
                "Account changed before the request could start; nothing was created".to_string(),
            ));
        }
        if session.session_token.trim().is_empty() {
            return Err(DesktopError::Message(
                "No authenticated session".to_string(),
            ));
        }
        Ok(session.session_token.clone())
    }

    /// Token + epoch from ONE locked snapshot (see
    /// `current_session_token_for_user`): discovery binds every chunk to
    /// this pair and re-checks the generation between chunks.
    pub(crate) async fn current_session_token_and_epoch(
        &self,
    ) -> Result<(String, AuthSessionEpoch)> {
        let session = self.current_session.lock().await;
        let session = session
            .as_ref()
            .ok_or_else(|| DesktopError::Message("No authenticated session".to_string()))?;
        if session.session_token.trim().is_empty() || session.user.id.trim().is_empty() {
            return Err(DesktopError::Message(
                "No authenticated session".to_string(),
            ));
        }
        Ok((
            session.session_token.clone(),
            AuthSessionEpoch {
                user_id: session.user.id.trim().to_string(),
                generation: self.session_generation.load(Ordering::SeqCst),
            },
        ))
    }

    /// Synchronous generation check for snapshot guards evaluated between
    /// awaited chunks: every session change bumps the generation, so
    /// equality proves no logout/login/switch landed since capture.
    pub(crate) fn matches_generation(&self, generation: u64) -> bool {
        self.session_generation.load(Ordering::SeqCst) == generation
    }

    /// Returns the authenticated Drumery user identifier from native state.
    #[allow(dead_code)]
    pub async fn current_user_id(&self) -> Option<String> {
        self.current_session_typed()
            .await
            .map(|session| session.user.id)
            .filter(|user_id| !user_id.trim().is_empty())
    }

    /// Compatibility setter for native ownership tests and callers that still
    /// construct a JSON value. Production authentication uses
    /// `set_current_auth_session`, which accepts only the typed Better Auth
    /// session.
    #[allow(dead_code)]
    pub async fn set_current_session(&self, session: Option<Value>) {
        let typed = session.and_then(|value| serde_json::from_value(value).ok());
        self.set_current_auth_session(typed).await;
    }

    pub(crate) async fn set_current_auth_session(&self, session: Option<DesktopAuthSession>) {
        // Hold the session lock across the generation bump so an epoch
        // reader (which loads the generation under the same lock) never
        // pairs a new session with the previous generation.
        let mut current = self.current_session.lock().await;
        *current = session;
        self.session_generation.fetch_add(1, Ordering::SeqCst);
    }

    async fn reserve_device_attempt(&self) -> u64 {
        let mut pending = self.pending_device.lock().await;
        pending.generation = pending.generation.saturating_add(1);
        pending.pending.take();
        pending.generation
    }

    async fn take_device_attempt(&self) -> Result<(u64, PendingDeviceAuthorization)> {
        let mut pending = self.pending_device.lock().await;
        let attempt = pending.pending.take().ok_or_else(|| {
            DesktopError::Message("No device authorization is pending".to_string())
        })?;
        Ok((pending.generation, attempt))
    }

    async fn replace_device_attempt_if_current(
        &self,
        generation: u64,
        pending_attempt: PendingDeviceAuthorization,
    ) -> bool {
        let mut pending = self.pending_device.lock().await;
        if pending.generation != generation {
            return false;
        }
        pending.pending = Some(pending_attempt);
        true
    }

    async fn is_current_device_attempt(&self, generation: u64) -> bool {
        self.pending_device.lock().await.generation == generation
    }

    async fn cancel_device_attempt(&self) -> bool {
        let mut pending = self.pending_device.lock().await;
        pending.generation = pending.generation.saturating_add(1);
        pending.pending.take().is_some()
    }

    pub(crate) async fn current_session_epoch(&self) -> Option<AuthSessionEpoch> {
        let current = self.current_session.lock().await;
        let user_id = current.as_ref()?.user.id.trim();
        if user_id.is_empty() {
            return None;
        }
        Some(AuthSessionEpoch {
            user_id: user_id.to_string(),
            generation: self.session_generation.load(Ordering::SeqCst),
        })
    }

    pub(crate) async fn matches_session_epoch(&self, expected: &AuthSessionEpoch) -> bool {
        let current = self.current_session.lock().await;
        self.session_generation.load(Ordering::SeqCst) == expected.generation
            && current.as_ref().map(|session| session.user.id.trim())
                == Some(expected.user_id.as_str())
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionData {
    #[serde(default, alias = "session_token")]
    pub session_token: Option<String>,
    #[serde(default)]
    pub user: Option<DesktopAuthUser>,
}

#[cfg(all(feature = "e2e", debug_assertions))]
pub(crate) fn e2e_session_matches_user(session: &SessionData, expected_user_id: &str) -> bool {
    session.user.as_ref().is_some_and(|user| {
        user.id == expected_user_id
            && session
                .session_token
                .as_deref()
                .is_some_and(|token| !token.trim().is_empty())
    })
}

#[allow(dead_code)]
#[derive(Debug, PartialEq, Eq, Serialize, Clone, Copy)]
#[serde(rename_all = "kebab-case")]
pub enum SessionValidationStatus {
    Valid,
    Invalid,
    NotConfigured,
    /// Verification could not complete (timeout, network failure, server
    /// error). The stored session is intentionally preserved so the renderer
    /// can retry later instead of signing the user out.
    RetryLater,
}

fn configured_device_auth_client() -> Result<DeviceAuthClient> {
    let base_url = api_base_url_from_values(config_env!("VITE_DTX_API_URL").as_deref())
        .map_err(|_| DesktopError::Message("Device authorization is not configured".to_string()))?;
    let trusted_origin = match config_env!("VITE_DTX_WEB_URL") {
        Some(web_url) => web_origin_from_values(Some(&web_url))?,
        None => infer_web_origin_from_api_url(&base_url)?,
    };
    DeviceAuthClient::new_with_origin(base_url, trusted_origin)
}

fn superseded_device_attempt() -> DesktopError {
    DesktopError::Message("Device authorization attempt was superseded".to_string())
}

#[tauri::command]
pub async fn begin_device_authorization(app: AppHandle) -> Result<DeviceAuthorizationAttempt> {
    begin_device_authorization_impl(app).await
}

pub(crate) async fn begin_device_authorization_impl<R: Runtime>(
    app: AppHandle<R>,
) -> Result<DeviceAuthorizationAttempt> {
    let state = app.state::<AuthState>();
    let generation = state.reserve_device_attempt().await;
    let client = configured_device_auth_client()?;
    let flow = client.begin().await;
    let mut pending = state.pending_device.lock().await;
    if pending.generation != generation {
        return Err(superseded_device_attempt());
    }
    let flow = flow.map_err(device_auth_error)?;
    let attempt = flow.attempt().clone();
    pending.pending = Some(PendingDeviceAuthorization {
        next_poll_at: Instant::now(),
        client,
        flow,
    });
    Ok(attempt)
}

#[tauri::command]
pub async fn poll_device_authorization(app: AppHandle) -> Result<DeviceAuthorizationPoll> {
    poll_device_authorization_impl(app).await
}

pub(crate) async fn poll_device_authorization_impl<R: Runtime>(
    app: AppHandle<R>,
) -> Result<DeviceAuthorizationPoll> {
    let state = app.state::<AuthState>();
    let (generation, mut pending) = state.take_device_attempt().await?;

    let now = Instant::now();
    if now < pending.next_poll_at {
        let retry_after = pending.next_poll_at.saturating_duration_since(now);
        let retry_after_ms = retry_after.as_millis().min(u128::from(u64::MAX)) as u64;
        if !state
            .replace_device_attempt_if_current(generation, pending)
            .await
        {
            return Err(superseded_device_attempt());
        }
        return Ok(DeviceAuthorizationPoll::Pending { retry_after_ms });
    }

    let poll_result = pending.client.poll(&pending.flow).await;
    let mut pending_state = state.pending_device.lock().await;
    if pending_state.generation != generation {
        return Err(superseded_device_attempt());
    }

    match poll_result {
        Ok(DevicePollResult::Approved(session)) => {
            state.set_current_auth_session(Some(session.clone())).await;
            if pending_state.generation != generation {
                return Err(superseded_device_attempt());
            }
            drop(pending_state);
            if state.is_current_device_attempt(generation).await {
                spawn_drive_reconciliation_if_available(&app);
            }
            Ok(DeviceAuthorizationPoll::Approved { session })
        }
        Err(DeviceAuthError::AuthorizationPending) => {
            pending.next_poll_at = Instant::now() + pending.flow.interval();
            let retry_after_ms = pending.flow.interval().as_millis() as u64;
            pending_state.pending = Some(pending);
            Ok(DeviceAuthorizationPoll::Pending { retry_after_ms })
        }
        Err(DeviceAuthError::SlowDown) => {
            pending.flow.increase_interval();
            pending.next_poll_at = Instant::now() + pending.flow.interval();
            let retry_after_ms = pending.flow.interval().as_millis() as u64;
            pending_state.pending = Some(pending);
            Ok(DeviceAuthorizationPoll::Pending { retry_after_ms })
        }
        Err(DeviceAuthError::AccessDenied) => Ok(DeviceAuthorizationPoll::Denied),
        Err(DeviceAuthError::ExpiredToken) => Ok(DeviceAuthorizationPoll::Expired),
        Err(DeviceAuthError::InvalidGrant) => Ok(DeviceAuthorizationPoll::InvalidGrant),
        Err(error) => {
            pending_state.pending = Some(pending);
            Err(device_auth_error(error))
        }
    }
}

#[tauri::command]
pub async fn cancel_device_authorization(app: AppHandle) -> Result<bool> {
    cancel_device_authorization_impl(app).await
}

pub(crate) async fn cancel_device_authorization_impl<R: Runtime>(
    app: AppHandle<R>,
) -> Result<bool> {
    Ok(app.state::<AuthState>().cancel_device_attempt().await)
}

#[tauri::command]
pub async fn validate_session(
    app: AppHandle,
    session_data: SessionData,
) -> Result<SessionValidationStatus> {
    validate_session_impl(app, session_data).await
}

pub(crate) async fn validate_session_impl<R: Runtime>(
    app: AppHandle<R>,
    session_data: SessionData,
) -> Result<SessionValidationStatus> {
    #[cfg(all(feature = "e2e", debug_assertions))]
    {
        let expected_user_id = std::env::var("DTX_E2E_DRUMERY_USER_ID").ok();
        let current_user_id = app.state::<AuthState>().current_user_id().await;
        let valid = expected_user_id.as_deref().is_some_and(|expected| {
            e2e_session_matches_user(&session_data, expected)
                && current_user_id.as_deref() == Some(expected)
        });
        if valid {
            spawn_drive_reconciliation_if_available(&app);
        }
        Ok(if valid {
            SessionValidationStatus::Valid
        } else {
            SessionValidationStatus::Invalid
        })
    }

    #[cfg(not(all(feature = "e2e", debug_assertions)))]
    {
        let Some(base_url) = config_env!("VITE_DTX_API_URL") else {
            return Ok(SessionValidationStatus::NotConfigured);
        };
        let base_url = match api_base_url_from_values(Some(&base_url)) {
            Ok(base_url) => base_url,
            Err(_) => return Ok(SessionValidationStatus::NotConfigured),
        };
        let Some(token) = session_data
            .session_token
            .as_deref()
            .filter(|token| !token.trim().is_empty())
        else {
            app.state::<AuthState>()
                .set_current_auth_session(None)
                .await;
            return Ok(SessionValidationStatus::Invalid);
        };
        let Some(expected_user) = session_data.user.as_ref() else {
            app.state::<AuthState>()
                .set_current_auth_session(None)
                .await;
            return Ok(SessionValidationStatus::Invalid);
        };
        let client = match DeviceAuthClient::new(base_url) {
            Ok(client) => client,
            Err(_) => return Ok(SessionValidationStatus::Invalid),
        };
        // A definitive answer is one where verification completed: a present
        // matching user (valid) or an absent/mismatched user after a
        // successful check (invalid). Transport-level failures must not sign
        // the user out, so they map to `RetryLater` and keep the stored
        // session untouched.
        match client.get_session(token).await {
            Ok(Some(user)) if user.id == expected_user.id => {
                app.state::<AuthState>()
                    .set_current_auth_session(Some(DesktopAuthSession {
                        session_token: token.to_string(),
                        user,
                    }))
                    .await;
                spawn_drive_reconciliation_if_available(&app);
                Ok(SessionValidationStatus::Valid)
            }
            Ok(_) => {
                app.state::<AuthState>()
                    .set_current_auth_session(None)
                    .await;
                Ok(SessionValidationStatus::Invalid)
            }
            Err(_) => Ok(SessionValidationStatus::RetryLater),
        }
    }
}

#[tauri::command]
pub async fn get_current_session(app: AppHandle) -> Result<Option<DesktopAuthSession>> {
    Ok(app.state::<AuthState>().current_session_typed().await)
}

#[tauri::command]
pub async fn logout_session(app: AppHandle) -> Result<bool> {
    logout_session_impl(app).await
}

pub(crate) async fn logout_session_impl<R: Runtime>(app: AppHandle<R>) -> Result<bool> {
    let state = app.state::<AuthState>();
    let session = state.current_session_typed().await;
    let session_token = session
        .as_ref()
        .map(|session| session.session_token.clone());
    let user_id = session
        .as_ref()
        .map(|session| session.user.id.clone())
        .filter(|user_id| !user_id.trim().is_empty());

    // Invalidate both native session consumers before any network await. A
    // delayed device poll must observe the new attempt generation and cannot
    // reinstall a session or start Drive reconciliation after logout.
    state.cancel_device_attempt().await;
    state.set_current_auth_session(None).await;

    if let (Some(user_id), Some(drive)) = (
        user_id.as_deref(),
        app.try_state::<crate::google_drive::GoogleDriveState>(),
    ) {
        drive.clear_user_memory(user_id).await;
    }

    // Remote revocation is deliberately best effort. The captured token is
    // used so local invalidation never depends on the sign-out request.
    if let Some(session_token) = session_token {
        if let Ok(client) = configured_device_auth_client() {
            let _ = client.sign_out(&session_token).await;
        }
    }
    Ok(true)
}

#[tauri::command]
pub async fn open_external_url(app: AppHandle, url: String) -> Result<()> {
    open_external_url_impl(&app, &url)
}

/// Opens the fixed web account page (Drive backup setup lives there) in the
/// user's browser, where the existing browser auth flow applies. The URL is
/// assembled natively from the configured web origin. The renderer supplies no
/// URL and no token. With a song id, the page is asked to authorize that
/// song's archive; anything other than digits is ignored.
#[tauri::command]
pub async fn open_account_drive_settings(app: AppHandle, simfile_id: Option<String>) -> Result<()> {
    open_account_drive_settings_impl(&app, simfile_id.as_deref())
}

pub(crate) fn open_account_drive_settings_impl<R: Runtime>(
    app: &AppHandle<R>,
    simfile_id: Option<&str>,
) -> Result<()> {
    let url = account_drive_settings_url(simfile_id)?;
    open_external_url_impl(app, &url)
}

pub(crate) fn account_drive_settings_url(simfile_id: Option<&str>) -> Result<String> {
    let base_url = api_base_url_from_values(config_env!("VITE_DTX_API_URL").as_deref())?;
    let origin = match config_env!("VITE_DTX_WEB_URL") {
        Some(web_url) => web_origin_from_values(Some(&web_url))?,
        None => infer_web_origin_from_api_url(&base_url)?,
    };
    let account_url = format!("{origin}/app/account");
    match simfile_id.filter(|id| !id.is_empty() && id.bytes().all(|byte| byte.is_ascii_digit())) {
        Some(id) => Ok(format!("{account_url}?authorizeArchive={id}")),
        None => Ok(account_url),
    }
}

pub(crate) fn open_external_url_impl<R: Runtime>(app: &AppHandle<R>, raw_url: &str) -> Result<()> {
    ensure_allowed_external_url(raw_url)?;
    app.opener()
        .open_url(raw_url.to_string(), None::<String>)
        .map_err(|error| DesktopError::Message(error.to_string()))
}

fn device_auth_error(error: DeviceAuthError) -> DesktopError {
    DesktopError::Message(error.to_string())
}

fn ensure_allowed_external_url(raw_url: &str) -> Result<()> {
    let url = Url::parse(raw_url)?;
    if matches!(url.scheme(), "http" | "https") {
        return Ok(());
    }
    Err(DesktopError::Message(
        "Only http and https URLs can be opened externally".to_string(),
    ))
}

fn spawn_drive_reconciliation_if_available<R: Runtime>(app: &AppHandle<R>) {
    if app
        .try_state::<crate::google_drive::GoogleDriveState>()
        .is_some()
    {
        crate::google_drive::GoogleDriveState::spawn_current_user_reconciliation(app.clone());
    }
}

#[cfg(test)]
#[path = "tests/auth_tests.rs"]
mod tests;
