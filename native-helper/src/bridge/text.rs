use super::{current_time_millis, log_provider_error, BridgeDeps};
use crate::cache::{resolve_translation_cache_path_from_env, SqliteTranslationCache};
use crate::cache_key::create_translation_cache_key;
use crate::debug_log::log_debug_event;
use crate::messages::TranslateRequest;
use crate::process::ProviderError;
use crate::providers::{resolve_provider_id, ProviderRegistry, ProviderTranslateRequest};
use serde_json::{json, Value};

pub(super) fn translate(value: Value, request_id: Option<String>, deps: BridgeDeps) -> Value {
    let request = serde_json::from_value::<TranslateRequest>(value);

    match request {
        Ok(request)
            if !request.text.trim().is_empty() && !request.target_lang.trim().is_empty() =>
        {
            translate_valid(request, deps)
        }
        _ => json!({
            "type": "TRANSLATE_RESULT",
            "requestId": request_id.unwrap_or_default(),
            "ok": false,
            "error": "INVALID_MESSAGE",
            "message": "TRANSLATE message is missing required fields.",
            "retryable": false,
            "elapsedMs": 0
        }),
    }
}

fn translate_valid(mut request: TranslateRequest, deps: BridgeDeps) -> Value {
    let registry = ProviderRegistry::new(deps.env.clone());
    let timeout_ms = request.timeout_ms.unwrap_or(30_000).max(1);
    let source_lang = request.source_lang.unwrap_or_else(|| "auto".to_string());
    let provider_selection = request.provider.clone();
    let effective_provider = resolve_provider_id(provider_selection.as_deref());
    let debug_logging = request.debug_logging.unwrap_or(false);
    let cache_enabled = request.cache_enabled.unwrap_or(true);
    let request_id = request.request_id.clone();
    let target_lang = request.target_lang.clone();
    let model = registry.resolve_model(effective_provider, request.model.as_deref());
    request.model = Some(model.clone());
    let text_length = request.text.chars().count();

    log_debug_event(
        &deps.env,
        debug_logging,
        "translation.start",
        json!({
            "requestId": request_id,
            "provider": effective_provider.as_str(),
            "model": model,
            "targetLang": target_lang,
            "timeoutMs": timeout_ms,
            "cacheEnabled": cache_enabled,
            "textLength": text_length
        }),
    );

    if cache_enabled {
        let cache = SqliteTranslationCache::new(
            resolve_translation_cache_path_from_env(&deps.env),
            current_time_millis,
        );
        let key = create_translation_cache_key(
            effective_provider,
            &model,
            &request.target_lang,
            &request.text,
        );

        if let Ok(Some(hit)) = cache.lookup(&key) {
            log_debug_event(
                &deps.env,
                debug_logging,
                "cache.hit",
                json!({"requestId": request.request_id, "elapsedMs": 0}),
            );
            log_debug_event(
                &deps.env,
                debug_logging,
                "translation.success",
                json!({"requestId": request.request_id, "cached": true, "elapsedMs": 0}),
            );
            return json!({
                "type": "TRANSLATE_RESULT",
                "requestId": request.request_id,
                "ok": true,
                "provider": effective_provider.as_str(),
                "translatedText": hit.translated_text,
                "cached": true,
                "elapsedMs": 0
            });
        }
        log_debug_event(
            &deps.env,
            debug_logging,
            "cache.miss",
            json!({"requestId": request.request_id}),
        );

        log_debug_event(
            &deps.env,
            debug_logging,
            "provider.start",
            json!({"requestId": request.request_id, "provider": effective_provider.as_str()}),
        );
        let provider_result = registry.translate(
            provider_selection.as_deref(),
            ProviderTranslateRequest {
                text: request.text,
                model: request.model,
                source_lang,
                target_lang: request.target_lang.clone(),
                timeout_ms,
            },
        );

        return match provider_result {
            Ok((provider, result)) => {
                match cache.write(&key, &result.translated_text) {
                    Ok(()) => log_debug_event(
                        &deps.env,
                        debug_logging,
                        "cache.write",
                        json!({"requestId": request.request_id}),
                    ),
                    Err(error) => log_debug_event(
                        &deps.env,
                        debug_logging,
                        "cache.write_failed",
                        json!({
                            "requestId": request.request_id,
                            "message": error.to_string()
                        }),
                    ),
                }
                log_debug_event(
                    &deps.env,
                    debug_logging,
                    "translation.success",
                    json!({
                        "requestId": request.request_id,
                        "cached": false,
                        "elapsedMs": result.elapsed_ms
                    }),
                );
                json!({
                    "type": "TRANSLATE_RESULT",
                    "requestId": request.request_id,
                    "ok": true,
                    "provider": provider.as_str(),
                    "translatedText": result.translated_text,
                    "cached": false,
                    "elapsedMs": result.elapsed_ms
                })
            }
            Err(error) => {
                log_provider_error(&deps.env, debug_logging, &request.request_id, &error);
                provider_error_response(request.request_id, error)
            }
        };
    }

    log_debug_event(
        &deps.env,
        debug_logging,
        "cache.disabled",
        json!({"requestId": request.request_id}),
    );
    log_debug_event(
        &deps.env,
        debug_logging,
        "provider.start",
        json!({"requestId": request.request_id, "provider": effective_provider.as_str()}),
    );
    match registry.translate(
        provider_selection.as_deref(),
        ProviderTranslateRequest {
            text: request.text,
            model: request.model,
            source_lang,
            target_lang: request.target_lang,
            timeout_ms,
        },
    ) {
        Ok((provider, result)) => {
            log_debug_event(
                &deps.env,
                debug_logging,
                "translation.success",
                json!({
                    "requestId": request.request_id,
                    "cached": false,
                    "elapsedMs": result.elapsed_ms
                }),
            );
            json!({
                "type": "TRANSLATE_RESULT",
                "requestId": request.request_id,
                "ok": true,
                "provider": provider.as_str(),
                "translatedText": result.translated_text,
                "cached": false,
                "elapsedMs": result.elapsed_ms
            })
        }
        Err(error) => {
            log_provider_error(&deps.env, debug_logging, &request.request_id, &error);
            provider_error_response(request.request_id, error)
        }
    }
}

fn provider_error_response(request_id: String, error: ProviderError) -> Value {
    let elapsed_ms = match &error {
        ProviderError::ExitNonzero { elapsed_ms, .. } | ProviderError::Timeout { elapsed_ms } => {
            *elapsed_ms
        }
        _ => 0,
    };

    json!({
        "type": "TRANSLATE_RESULT",
        "requestId": request_id,
        "ok": false,
        "error": error.code(),
        "message": error.to_string(),
        "retryable": error.retryable(),
        "elapsedMs": elapsed_ms
    })
}
