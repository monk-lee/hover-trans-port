mod subtitle;
mod text;

use self::subtitle::{subtitle_cache_lookup, subtitle_cache_write, translate_subtitles};
use self::text::translate;
use serde_json::{json, Value};
use std::collections::BTreeMap;

use crate::cache::{resolve_translation_cache_path_from_env, SqliteTranslationCache};
use crate::debug_log::{
    clear_debug_log, debug_log_info as read_debug_log_info, log_debug_event, read_debug_log_tail,
    write_debug_log_event,
};
use crate::messages::{
    BaseRequest, DebugLogContentRequest, DebugLogWriteRequest, NativeHostUpdateRequest,
    ProviderModelsRequest, ProviderStatusRequest, NATIVE_BRIDGE_VERSION,
    NATIVE_HOST_PROTOCOL_VERSION, NATIVE_HOST_VERSION,
};
use crate::process::ProviderError;
use crate::providers::ProviderRegistry;
use crate::subtitle_cache::SqliteSubtitleTranslationCache;
use crate::update::{check_update, run_update, UpdateFailure};

#[derive(Clone, Debug)]
pub struct BridgeDeps {
    env: BTreeMap<String, String>,
}

impl BridgeDeps {
    pub fn test() -> Self {
        Self::default()
    }

    pub fn with_env(env: BTreeMap<String, String>) -> Self {
        Self { env }
    }
}

impl Default for BridgeDeps {
    fn default() -> Self {
        Self {
            env: std::env::vars().collect(),
        }
    }
}

pub fn handle_request(value: Value, deps: BridgeDeps) -> Value {
    let base = match serde_json::from_value::<BaseRequest>(value.clone()) {
        Ok(base) => base,
        Err(_) => {
            return json!({
                "type": "ERROR",
                "ok": false,
                "error": "INVALID_MESSAGE",
                "message": "Native message must be a JSON object.",
                "retryable": false
            });
        }
    };

    let request_id = base.request_id.clone();

    match base.message_type.as_deref() {
        Some("PING") => pong(request_id),
        Some("HOST_INFO") => host_info(request_id),
        Some("PROVIDER_STATUS") => provider_status(value, request_id, deps),
        Some("PROVIDER_MODELS") => provider_models(value, request_id, deps),
        Some("TRANSLATE") => translate(value, request_id, deps),
        Some("GET_SUBTITLE_TRANSLATION_CACHE") => subtitle_cache_lookup(value, request_id, deps),
        Some("WRITE_SUBTITLE_TRANSLATION_CACHE") => subtitle_cache_write(value, request_id, deps),
        Some("TRANSLATE_SUBTITLES") => translate_subtitles(value, request_id, deps),
        Some("CLEAR_TRANSLATION_CACHE") => cache_clear(request_id, deps),
        Some("GET_DEBUG_LOG_INFO") => debug_log_info(request_id, deps),
        Some("CLEAR_DEBUG_LOG") => debug_log_clear(request_id, deps),
        Some("GET_DEBUG_LOG_CONTENT") => debug_log_content(value, request_id, deps),
        Some("WRITE_DEBUG_LOG") => debug_log_write(value, request_id, deps),
        Some("NATIVE_HOST_UPDATE_STATUS") => native_host_update_status(request_id, deps),
        Some("NATIVE_HOST_UPDATE") => native_host_update(value, request_id, deps),
        _ => error_response(
            request_id,
            "UNSUPPORTED_MESSAGE",
            "Unsupported native message type.",
            false,
        ),
    }
}

fn pong(request_id: Option<String>) -> Value {
    json!({
        "type": "PONG",
        "requestId": request_id.unwrap_or_default(),
        "ok": true,
        "bridgeVersion": NATIVE_BRIDGE_VERSION
    })
}

fn host_info(request_id: Option<String>) -> Value {
    json!({
        "type": "HOST_INFO_RESULT",
        "requestId": request_id.unwrap_or_default(),
        "ok": true,
        "hostVersion": NATIVE_HOST_VERSION,
        "bridgeVersion": NATIVE_BRIDGE_VERSION,
        "protocolVersion": NATIVE_HOST_PROTOCOL_VERSION
    })
}

fn provider_status(value: Value, request_id: Option<String>, deps: BridgeDeps) -> Value {
    let request = serde_json::from_value::<ProviderStatusRequest>(value).ok();
    let provider = request
        .as_ref()
        .and_then(|request| request.provider.as_deref());
    let registry = ProviderRegistry::new(deps.env);
    json!({
        "type": "PROVIDER_STATUS_RESULT",
        "requestId": request_id.unwrap_or_default(),
        "ok": true,
        "providers": registry.status_entries(provider)
    })
}

fn provider_models(value: Value, request_id: Option<String>, deps: BridgeDeps) -> Value {
    let request = serde_json::from_value::<ProviderModelsRequest>(value);
    let Ok(request) = request else {
        return json!({
            "type": "PROVIDER_MODELS_RESULT",
            "requestId": request_id.unwrap_or_default(),
            "ok": false,
            "provider": "codex",
            "error": "INVALID_MESSAGE",
            "message": "PROVIDER_MODELS message is missing required fields.",
            "retryable": false
        });
    };
    let registry = ProviderRegistry::new(deps.env);
    let provider_id = registry.provider_id_for_selection(request.provider.as_deref());
    let catalog = registry.model_catalog(provider_id);

    json!({
        "type": "PROVIDER_MODELS_RESULT",
        "requestId": request.request_id,
        "ok": true,
        "catalog": catalog
    })
}

fn native_host_update_status(request_id: Option<String>, deps: BridgeDeps) -> Value {
    match check_update(&deps.env, NATIVE_HOST_VERSION) {
        Ok(status) => json!({
            "type": "NATIVE_HOST_UPDATE_STATUS_RESULT",
            "requestId": request_id.unwrap_or_default(),
            "ok": true,
            "installedVersion": status.installed_version,
            "latestVersion": status.latest_version,
            "latestTag": status.latest_tag,
            "updateAvailable": status.update_available,
            "releaseUrl": status.release_url
        }),
        Err(error) => update_error_response(
            "NATIVE_HOST_UPDATE_STATUS_RESULT",
            request_id.unwrap_or_default(),
            error,
        ),
    }
}

fn native_host_update(value: Value, request_id: Option<String>, deps: BridgeDeps) -> Value {
    let request = serde_json::from_value::<NativeHostUpdateRequest>(value);
    let Ok(request) = request else {
        return json!({
            "type": "NATIVE_HOST_UPDATE_RESULT",
            "requestId": request_id.unwrap_or_default(),
            "ok": false,
            "error": "INVALID_MESSAGE",
            "message": "NATIVE_HOST_UPDATE message is missing required fields.",
            "retryable": false
        });
    };

    match run_update(&deps.env, &request.target_tag, &request.target_version) {
        Ok(result) => json!({
            "type": "NATIVE_HOST_UPDATE_RESULT",
            "requestId": request.request_id,
            "ok": true,
            "previousVersion": result.previous_version,
            "installedVersion": result.installed_version,
            "installedPath": result.installed_path
        }),
        Err(error) => update_error_response("NATIVE_HOST_UPDATE_RESULT", request.request_id, error),
    }
}

fn log_provider_error(
    env: &BTreeMap<String, String>,
    enabled: bool,
    request_id: &str,
    error: &ProviderError,
) {
    let elapsed_ms = match error {
        ProviderError::ExitNonzero { elapsed_ms, .. } | ProviderError::Timeout { elapsed_ms } => {
            *elapsed_ms
        }
        _ => 0,
    };

    log_debug_event(
        env,
        enabled,
        "translation.error",
        json!({
            "requestId": request_id,
            "error": error.code(),
            "retryable": error.retryable(),
            "elapsedMs": elapsed_ms,
            "message": summarize_provider_error_for_log(error)
        }),
    );
}

fn summarize_provider_error_for_log(error: &ProviderError) -> String {
    match error.code() {
        "PROVIDER_NOT_FOUND" => "Provider binary was not found.".to_string(),
        "PROVIDER_TIMEOUT" => "Provider process timed out.".to_string(),
        "PROVIDER_EXIT_NONZERO" => "Provider exited with a non-zero status.".to_string(),
        "PROVIDER_OUTPUT_PARSE_FAILED" => "Provider output could not be parsed.".to_string(),
        _ => error
            .to_string()
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" "),
    }
}

fn current_time_millis() -> i64 {
    use std::time::{SystemTime, UNIX_EPOCH};
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis().try_into().unwrap_or(i64::MAX))
        .unwrap_or(0)
}

fn cache_clear(request_id: Option<String>, deps: BridgeDeps) -> Value {
    let request_id = request_id.unwrap_or_default();
    let cache_path = resolve_translation_cache_path_from_env(&deps.env);
    let text_cache = SqliteTranslationCache::new(cache_path.clone(), current_time_millis);
    let subtitle_cache = SqliteSubtitleTranslationCache::new(cache_path, current_time_millis);
    let text_result = text_cache.clear();
    let subtitle_result = subtitle_cache.clear();

    match (text_result, subtitle_result) {
        (Ok(text), Ok(subtitle)) => json!({
            "type": "CACHE_CLEAR_RESULT",
            "requestId": request_id,
            "ok": true,
            "deletedRows": text.deleted_rows + subtitle.deleted_rows
        }),
        (Err(error), _) | (_, Err(error)) => json!({
            "type": "CACHE_CLEAR_RESULT",
            "requestId": request_id,
            "ok": false,
            "error": "CACHE_ERROR",
            "message": error.to_string(),
            "retryable": true
        }),
    }
}

fn debug_log_info(request_id: Option<String>, deps: BridgeDeps) -> Value {
    match read_debug_log_info(&deps.env) {
        Ok(info) => json!({
            "type": "DEBUG_LOG_INFO_RESULT",
            "requestId": request_id.unwrap_or_default(),
            "ok": true,
            "logPath": info.log_path.display().to_string(),
            "exists": info.exists,
            "sizeBytes": info.size_bytes
        }),
        Err(error) => {
            debug_log_error_response("DEBUG_LOG_INFO_RESULT", request_id, error.to_string())
        }
    }
}

fn debug_log_clear(request_id: Option<String>, deps: BridgeDeps) -> Value {
    match clear_debug_log(&deps.env) {
        Ok(info) => json!({
            "type": "DEBUG_LOG_CLEAR_RESULT",
            "requestId": request_id.unwrap_or_default(),
            "ok": true,
            "logPath": info.log_path.display().to_string(),
            "exists": info.exists,
            "sizeBytes": info.size_bytes
        }),
        Err(error) => {
            debug_log_error_response("DEBUG_LOG_CLEAR_RESULT", request_id, error.to_string())
        }
    }
}

fn debug_log_content(value: Value, request_id: Option<String>, deps: BridgeDeps) -> Value {
    let request = serde_json::from_value::<DebugLogContentRequest>(value);
    let Ok(request) = request else {
        return json!({
            "type": "DEBUG_LOG_CONTENT_RESULT",
            "requestId": request_id.unwrap_or_default(),
            "ok": false,
            "error": "INVALID_MESSAGE",
            "message": "GET_DEBUG_LOG_CONTENT message is missing required fields.",
            "retryable": false
        });
    };

    match read_debug_log_tail(&deps.env, request.max_bytes, request.max_lines) {
        Ok(result) => json!({
            "type": "DEBUG_LOG_CONTENT_RESULT",
            "requestId": request.request_id,
            "ok": true,
            "logPath": result.info.log_path.display().to_string(),
            "exists": result.info.exists,
            "sizeBytes": result.info.size_bytes,
            "content": result.content,
            "truncated": result.truncated
        }),
        Err(error) => debug_log_error_response(
            "DEBUG_LOG_CONTENT_RESULT",
            Some(request.request_id),
            error.to_string(),
        ),
    }
}

fn debug_log_write(value: Value, request_id: Option<String>, deps: BridgeDeps) -> Value {
    let request = serde_json::from_value::<DebugLogWriteRequest>(value);
    let Ok(request) = request else {
        return json!({
            "type": "DEBUG_LOG_WRITE_RESULT",
            "requestId": request_id.unwrap_or_default(),
            "ok": false,
            "error": "INVALID_MESSAGE",
            "message": "WRITE_DEBUG_LOG message is missing required fields.",
            "retryable": false
        });
    };

    if request.event.trim().is_empty() || request.event.len() > 120 {
        return json!({
            "type": "DEBUG_LOG_WRITE_RESULT",
            "requestId": request.request_id,
            "ok": false,
            "error": "INVALID_MESSAGE",
            "message": "WRITE_DEBUG_LOG message is missing required fields.",
            "retryable": false
        });
    }

    json!({
        "type": "DEBUG_LOG_WRITE_RESULT",
        "requestId": request.request_id,
        "ok": true,
        "written": write_debug_log_event(
            &deps.env,
            &request.event,
            request.fields.as_ref()
        )
    })
}

fn debug_log_error_response(
    message_type: &str,
    request_id: Option<String>,
    message: String,
) -> Value {
    json!({
        "type": message_type,
        "requestId": request_id.unwrap_or_default(),
        "ok": false,
        "error": "DEBUG_LOG_ERROR",
        "message": message,
        "retryable": true
    })
}

fn update_error_response(message_type: &str, request_id: String, error: UpdateFailure) -> Value {
    json!({
        "type": message_type,
        "requestId": request_id,
        "ok": false,
        "error": error.code,
        "message": error.message,
        "retryable": error.retryable
    })
}

fn error_response(
    request_id: Option<String>,
    error: &str,
    message: &str,
    retryable: bool,
) -> Value {
    json!({
        "type": "ERROR",
        "requestId": request_id,
        "ok": false,
        "error": error,
        "message": message,
        "retryable": retryable
    })
}
