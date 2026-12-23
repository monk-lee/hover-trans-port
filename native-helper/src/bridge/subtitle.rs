use super::{current_time_millis, log_provider_error, BridgeDeps};
use crate::cache::resolve_translation_cache_path_from_env;
use crate::debug_log::log_debug_event;
use crate::messages::{
    ProviderId, SubtitleCacheRequest, SubtitleCacheWriteRequest, TranslateSubtitlesRequest,
};
use crate::process::ProviderError;
use crate::providers::{resolve_provider_id, ProviderPromptRequest, ProviderRegistry};
use crate::subtitle_cache::{SqliteSubtitleTranslationCache, SubtitleCacheKey};
use crate::subtitles::{
    audit_subtitle_translation_quality, build_subtitle_repair_prompt,
    build_subtitle_translation_prompt, create_subtitle_quality_repair_chunk,
    parse_subtitle_translation_output_allowing_quality_issues, plan_subtitle_chunks,
    summarize_subtitle_quality_issues, validate_subtitle_translation_output,
    validate_translated_subtitle_cues, SubtitleChunk, SubtitleQualityIssue, TranslatedSubtitleCue,
};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::time::Instant;

pub(super) fn subtitle_cache_lookup(
    value: Value,
    request_id: Option<String>,
    deps: BridgeDeps,
) -> Value {
    let request = serde_json::from_value::<SubtitleCacheRequest>(value);

    match request {
        Ok(request)
            if !request.target_lang.trim().is_empty()
                && !request.video_id.trim().is_empty()
                && !request.source_track_identity.trim().is_empty()
                && !request.source_timeline_hash.trim().is_empty() =>
        {
            let provider = resolve_provider_id(request.provider.as_deref());
            let cache = SqliteSubtitleTranslationCache::new(
                resolve_translation_cache_path_from_env(&deps.env),
                current_time_millis,
            );
            let key = subtitle_cache_key(
                provider,
                &ProviderRegistry::new(deps.env.clone())
                    .resolve_model(provider, request.model.as_deref()),
                &request.target_lang,
                &request.video_id,
                &request.source_track_identity,
                &request.source_timeline_hash,
                request.prompt_version,
            );

            match cache.lookup(&key) {
                Ok(Some(hit)) => json!({
                    "type": "SUBTITLE_CACHE_RESULT",
                    "requestId": request.request_id,
                    "ok": true,
                    "cached": true,
                    "cues": hit.cues
                }),
                Ok(None) => json!({
                    "type": "SUBTITLE_CACHE_RESULT",
                    "requestId": request.request_id,
                    "ok": true,
                    "cached": false
                }),
                Err(error) => subtitle_cache_error_response(
                    request.request_id,
                    "CACHE_ERROR",
                    error.to_string(),
                    true,
                ),
            }
        }
        _ => subtitle_cache_error_response(
            request_id.unwrap_or_default(),
            "INVALID_MESSAGE",
            "GET_SUBTITLE_TRANSLATION_CACHE message is missing required fields.",
            false,
        ),
    }
}

pub(super) fn subtitle_cache_write(
    value: Value,
    request_id: Option<String>,
    deps: BridgeDeps,
) -> Value {
    let request = serde_json::from_value::<SubtitleCacheWriteRequest>(value);

    match request {
        Ok(request)
            if !request.target_lang.trim().is_empty()
                && !request.video_id.trim().is_empty()
                && !request.source_track_identity.trim().is_empty()
                && !request.source_timeline_hash.trim().is_empty()
                && !request.source_cues.is_empty()
                && !request.translated_cues.is_empty() =>
        {
            let provider = resolve_provider_id(request.provider.as_deref());
            let cache = SqliteSubtitleTranslationCache::new(
                resolve_translation_cache_path_from_env(&deps.env),
                current_time_millis,
            );
            let key = subtitle_cache_key(
                provider,
                &ProviderRegistry::new(deps.env.clone())
                    .resolve_model(provider, request.model.as_deref()),
                &request.target_lang,
                &request.video_id,
                &request.source_track_identity,
                &request.source_timeline_hash,
                request.prompt_version,
            );

            let translated_cues = match validate_translated_subtitle_cues(
                &request.source_cues,
                &request.translated_cues,
            ) {
                Ok(cues) => cues,
                Err(error) => {
                    return subtitle_cache_write_error_response(
                        request.request_id,
                        "INVALID_MESSAGE",
                        error.to_string(),
                        false,
                    );
                }
            };

            match cache.write(&key, &request.source_cues, &translated_cues) {
                Ok(()) => json!({
                    "type": "SUBTITLE_CACHE_WRITE_RESULT",
                    "requestId": request.request_id,
                    "ok": true
                }),
                Err(error) => subtitle_cache_write_error_response(
                    request.request_id,
                    "CACHE_ERROR",
                    error.to_string(),
                    true,
                ),
            }
        }
        _ => subtitle_cache_write_error_response(
            request_id.unwrap_or_default(),
            "INVALID_MESSAGE",
            "WRITE_SUBTITLE_TRANSLATION_CACHE message is missing required fields.",
            false,
        ),
    }
}

pub(super) fn translate_subtitles(
    value: Value,
    request_id: Option<String>,
    deps: BridgeDeps,
) -> Value {
    let request = serde_json::from_value::<TranslateSubtitlesRequest>(value);

    match request {
        Ok(request)
            if !request.target_lang.trim().is_empty()
                && !request.video_id.trim().is_empty()
                && !request.source_track_identity.trim().is_empty()
                && !request.source_timeline_hash.trim().is_empty()
                && !request.cues.is_empty() =>
        {
            translate_subtitles_valid(request, deps)
        }
        _ => json!({
            "type": "SUBTITLE_TRANSLATE_RESULT",
            "requestId": request_id.unwrap_or_default(),
            "ok": false,
            "error": "INVALID_MESSAGE",
            "message": "TRANSLATE_SUBTITLES message is missing required fields.",
            "retryable": false,
            "elapsedMs": 0
        }),
    }
}

fn translate_subtitles_valid(mut request: TranslateSubtitlesRequest, deps: BridgeDeps) -> Value {
    let registry = ProviderRegistry::new(deps.env.clone());
    let timeout_ms = request.timeout_ms.unwrap_or(30_000).max(1);
    let provider_selection = request.provider.clone();
    let effective_provider = resolve_provider_id(provider_selection.as_deref());
    let debug_logging = request.debug_logging.unwrap_or(false);
    let cache_enabled = request.cache_enabled.unwrap_or(true);
    let model = registry.resolve_model(effective_provider, request.model.as_deref());
    request.model = Some(model.clone());
    let key = subtitle_cache_key(
        effective_provider,
        &model,
        &request.target_lang,
        &request.video_id,
        &request.source_track_identity,
        &request.source_timeline_hash,
        request.prompt_version,
    );
    let cache = SqliteSubtitleTranslationCache::new(
        resolve_translation_cache_path_from_env(&deps.env),
        current_time_millis,
    );

    log_debug_event(
        &deps.env,
        debug_logging,
        "subtitle_translation.start",
        json!({
            "requestId": request.request_id,
            "provider": effective_provider.as_str(),
            "model": model,
            "targetLang": request.target_lang,
            "promptVersion": request.prompt_version,
            "timeoutMs": timeout_ms,
            "cacheEnabled": cache_enabled,
            "cueCount": request.cues.len()
        }),
    );

    if cache_enabled {
        if let Ok(Some(hit)) = cache.lookup(&key) {
            return json!({
                "type": "SUBTITLE_TRANSLATE_RESULT",
                "requestId": request.request_id,
                "ok": true,
                "provider": effective_provider.as_str(),
                "cues": hit.cues,
                "cached": true,
                "elapsedMs": 0
            });
        }
    }

    let mut translated_cues = Vec::new();
    let mut elapsed_ms = 0_u64;
    let mut response_provider = effective_provider;

    let uses_explicit_context = request.context_before.is_some() || request.context_after.is_some();
    for chunk in plan_subtitle_chunks_for_request(&request) {
        let chunk_started_at = Instant::now();
        let prompt = build_subtitle_translation_prompt(&chunk, &request.target_lang);
        let provider_result = subtitle_provider_timeout_budget_ms(
            &deps,
            debug_logging,
            &request.request_id,
            chunk_started_at,
            timeout_ms,
            "chunk",
            Some(chunk.index),
        )
        .and_then(|remaining_timeout_ms| {
            registry.run_prompt(
                provider_selection.as_deref(),
                ProviderPromptRequest {
                    prompt: prompt.clone(),
                    model: request.model.clone(),
                    timeout_ms: remaining_timeout_ms,
                },
            )
        });

        let (provider, result) = match provider_result {
            Ok(result) => result,
            Err(error) => {
                log_provider_error(&deps.env, debug_logging, &request.request_id, &error);
                return subtitle_provider_error_response(request.request_id, error);
            }
        };

        response_provider = provider;
        elapsed_ms = elapsed_ms.saturating_add(result.elapsed_ms);

        let parsed_cues = match parse_subtitle_translation_output_allowing_quality_issues(
            &chunk.cues,
            &result.text,
        ) {
            Ok(cues) => Ok(cues),
            Err(first_error) => {
                log_debug_event(
                    &deps.env,
                    debug_logging,
                    "subtitle_translation.structural_retry_start",
                    json!({
                        "requestId": request.request_id,
                        "chunkIndex": chunk.index,
                        "error": first_error.code()
                    }),
                );

                let retry_result = subtitle_provider_timeout_budget_ms(
                    &deps,
                    debug_logging,
                    &request.request_id,
                    chunk_started_at,
                    timeout_ms,
                    "chunk_structural_retry",
                    Some(chunk.index),
                )
                .and_then(|remaining_timeout_ms| {
                    registry.run_prompt(
                        provider_selection.as_deref(),
                        ProviderPromptRequest {
                            prompt,
                            model: request.model.clone(),
                            timeout_ms: remaining_timeout_ms,
                        },
                    )
                });

                let (provider, result) = match retry_result {
                    Ok(result) => result,
                    Err(error) => {
                        log_provider_error(&deps.env, debug_logging, &request.request_id, &error);
                        return subtitle_provider_error_response(request.request_id, error);
                    }
                };

                response_provider = provider;
                elapsed_ms = elapsed_ms.saturating_add(result.elapsed_ms);
                parse_subtitle_translation_output_allowing_quality_issues(&chunk.cues, &result.text)
            }
        };

        match parsed_cues {
            Ok(mut cues) => {
                let quality_issues = audit_subtitle_translation_quality(&chunk.cues, &cues);

                if !quality_issues.is_empty() {
                    match repair_subtitle_quality_issues(
                        &deps,
                        debug_logging,
                        &request.request_id,
                        &registry,
                        provider_selection.as_deref(),
                        &request.model,
                        &request.target_lang,
                        timeout_ms,
                        chunk_started_at,
                        "chunk",
                        &chunk,
                        &mut cues,
                        quality_issues,
                    ) {
                        Ok((provider, repair_elapsed_ms)) => {
                            if let Some(provider) = provider {
                                response_provider = provider;
                            }
                            elapsed_ms = elapsed_ms.saturating_add(repair_elapsed_ms);
                        }
                        Err(error) => {
                            log_subtitle_quality_repair_failure(
                                &deps.env,
                                debug_logging,
                                &request.request_id,
                                "chunk",
                                Some(chunk.index),
                                &error,
                            );
                        }
                    }
                }

                translated_cues.append(&mut cues);
            }
            Err(error) => {
                log_provider_error(&deps.env, debug_logging, &request.request_id, &error);
                return subtitle_provider_error_response(request.request_id, error);
            }
        }
    }

    let timeline_quality_issues = if uses_explicit_context {
        Vec::new()
    } else {
        audit_subtitle_translation_quality(&request.cues, &translated_cues)
    };
    if !timeline_quality_issues.is_empty() {
        let timeline_repair_started_at = Instant::now();
        let timeline_chunk = SubtitleChunk {
            index: usize::MAX,
            cues: request.cues.clone(),
            context_before: request.context_before.clone().unwrap_or_default(),
            context_after: request.context_after.clone().unwrap_or_default(),
        };
        match repair_subtitle_quality_issues(
            &deps,
            debug_logging,
            &request.request_id,
            &registry,
            provider_selection.as_deref(),
            &request.model,
            &request.target_lang,
            timeout_ms,
            timeline_repair_started_at,
            "timeline",
            &timeline_chunk,
            &mut translated_cues,
            timeline_quality_issues,
        ) {
            Ok((provider, repair_elapsed_ms)) => {
                if let Some(provider) = provider {
                    response_provider = provider;
                }
                elapsed_ms = elapsed_ms.saturating_add(repair_elapsed_ms);
            }
            Err(error) => {
                log_subtitle_quality_repair_failure(
                    &deps.env,
                    debug_logging,
                    &request.request_id,
                    "timeline",
                    None,
                    &error,
                );
            }
        }
    }

    if cache_enabled {
        match cache.write(&key, &request.cues, &translated_cues) {
            Ok(()) => log_debug_event(
                &deps.env,
                debug_logging,
                "subtitle_cache.write",
                json!({"requestId": request.request_id}),
            ),
            Err(error) => log_debug_event(
                &deps.env,
                debug_logging,
                "subtitle_cache.write_failed",
                json!({
                    "requestId": request.request_id,
                    "message": error.to_string()
                }),
            ),
        }
    }

    json!({
        "type": "SUBTITLE_TRANSLATE_RESULT",
        "requestId": request.request_id,
        "ok": true,
        "provider": response_provider.as_str(),
        "cues": translated_cues,
        "cached": false,
        "elapsedMs": elapsed_ms
    })
}

#[allow(clippy::too_many_arguments)]
fn repair_subtitle_quality_issues(
    deps: &BridgeDeps,
    debug_logging: bool,
    request_id: &str,
    registry: &ProviderRegistry,
    provider_selection: Option<&str>,
    model: &Option<String>,
    target_lang: &str,
    timeout_ms: u64,
    request_started_at: Instant,
    scope: &str,
    chunk: &SubtitleChunk,
    cues: &mut Vec<TranslatedSubtitleCue>,
    quality_issues: Vec<SubtitleQualityIssue>,
) -> Result<(Option<ProviderId>, u64), ProviderError> {
    let mut remaining_issues = quality_issues;
    let mut elapsed_ms = 0_u64;
    let mut response_provider = None;

    for repair_attempt in 0..2 {
        let Some(targeted_chunk) = create_subtitle_quality_repair_chunk(chunk, &remaining_issues)
        else {
            break;
        };

        log_debug_event(
            &deps.env,
            debug_logging,
            if repair_attempt == 0 {
                "subtitle_translation.quality_repair_start"
            } else {
                "subtitle_translation.quality_repair_retry_start"
            },
            json!({
                "requestId": request_id,
                "chunkIndex": chunk.index,
                "scope": scope,
                "targetCueCount": targeted_chunk.cues.len(),
                "issueCount": remaining_issues.len(),
                "issues": summarize_subtitle_quality_issues(&remaining_issues)
            }),
        );

        let target_ids = targeted_chunk
            .cues
            .iter()
            .map(|cue| cue.id.as_str())
            .collect::<HashSet<_>>();
        let current_targeted_cues = cues
            .iter()
            .filter(|cue| target_ids.contains(cue.id.as_str()))
            .cloned()
            .collect::<Vec<_>>();
        let repair_prompt = build_subtitle_repair_prompt(
            &targeted_chunk,
            &current_targeted_cues,
            &remaining_issues,
            target_lang,
        );
        let (provider, result) = registry.run_prompt(
            provider_selection,
            ProviderPromptRequest {
                prompt: repair_prompt.clone(),
                model: model.clone(),
                timeout_ms: subtitle_provider_timeout_budget_ms(
                    deps,
                    debug_logging,
                    request_id,
                    request_started_at,
                    timeout_ms,
                    "quality_repair",
                    Some(chunk.index),
                )?,
            },
        )?;

        response_provider = Some(provider);
        elapsed_ms = elapsed_ms.saturating_add(result.elapsed_ms);

        let targeted_cues =
            match validate_subtitle_translation_output(&targeted_chunk.cues, &result.text) {
                Ok(cues) => cues,
                Err(first_error) => {
                    log_debug_event(
                        &deps.env,
                        debug_logging,
                        "subtitle_translation.quality_repair_structural_retry_start",
                        json!({
                            "requestId": request_id,
                            "chunkIndex": chunk.index,
                            "scope": scope,
                            "error": first_error.code()
                        }),
                    );
                    let (provider, result) = registry.run_prompt(
                        provider_selection,
                        ProviderPromptRequest {
                            prompt: repair_prompt,
                            model: model.clone(),
                            timeout_ms: subtitle_provider_timeout_budget_ms(
                                deps,
                                debug_logging,
                                request_id,
                                request_started_at,
                                timeout_ms,
                                "quality_repair_structural_retry",
                                Some(chunk.index),
                            )?,
                        },
                    )?;
                    response_provider = Some(provider);
                    elapsed_ms = elapsed_ms.saturating_add(result.elapsed_ms);
                    validate_subtitle_translation_output(&targeted_chunk.cues, &result.text)?
                }
            };
        let targeted_issues =
            audit_subtitle_translation_quality(&targeted_chunk.cues, &targeted_cues);
        let mut targeted_by_id = targeted_cues
            .into_iter()
            .map(|cue| (cue.id.clone(), cue))
            .collect::<HashMap<_, _>>();

        for cue in cues.iter_mut() {
            if let Some(targeted) = targeted_by_id.remove(&cue.id) {
                *cue = targeted;
            }
        }

        remaining_issues = if targeted_issues.is_empty() {
            audit_subtitle_translation_quality(&chunk.cues, cues)
        } else {
            targeted_issues
        };

        if remaining_issues.is_empty() {
            break;
        }
    }

    if !remaining_issues.is_empty() {
        return Err(ProviderError::OutputParseFailed {
            message: format!(
                "Subtitle quality repair did not resolve cue alignment issues: {}",
                summarize_subtitle_quality_issues(&remaining_issues)
            ),
        });
    }

    Ok((response_provider, elapsed_ms))
}

fn remaining_subtitle_request_timeout_ms(
    request_started_at: Instant,
    timeout_ms: u64,
) -> Result<u64, ProviderError> {
    let elapsed_ms = request_started_at
        .elapsed()
        .as_millis()
        .min(u128::from(u64::MAX)) as u64;

    if elapsed_ms >= timeout_ms {
        return Err(ProviderError::Timeout { elapsed_ms });
    }

    Ok((timeout_ms - elapsed_ms).max(1))
}

#[allow(clippy::too_many_arguments)]
fn subtitle_provider_timeout_budget_ms(
    deps: &BridgeDeps,
    debug_logging: bool,
    request_id: &str,
    request_started_at: Instant,
    timeout_ms: u64,
    phase: &str,
    chunk_index: Option<usize>,
) -> Result<u64, ProviderError> {
    let remaining_timeout_ms =
        remaining_subtitle_request_timeout_ms(request_started_at, timeout_ms)?;
    let mut fields = json!({
        "requestId": request_id,
        "phase": phase,
        "timeoutMs": timeout_ms,
        "remainingTimeoutMs": remaining_timeout_ms
    });

    if let Some(chunk_index) = chunk_index.filter(|value| *value != usize::MAX) {
        fields["chunkIndex"] = json!(chunk_index);
    }

    log_debug_event(
        &deps.env,
        debug_logging,
        "subtitle_translation.provider_timeout_budget",
        fields,
    );

    Ok(remaining_timeout_ms)
}

fn plan_subtitle_chunks_for_request(request: &TranslateSubtitlesRequest) -> Vec<SubtitleChunk> {
    if request.context_before.is_some() || request.context_after.is_some() {
        return vec![SubtitleChunk {
            index: 0,
            cues: request.cues.clone(),
            context_before: request.context_before.clone().unwrap_or_default(),
            context_after: request.context_after.clone().unwrap_or_default(),
        }];
    }

    plan_subtitle_chunks(&request.cues)
}

fn subtitle_cache_key(
    provider: crate::messages::ProviderId,
    model: &str,
    target_lang: &str,
    video_id: &str,
    source_track_identity: &str,
    source_timeline_hash: &str,
    prompt_version: u64,
) -> SubtitleCacheKey {
    SubtitleCacheKey {
        provider,
        model: model.to_string(),
        target_lang: target_lang.to_string(),
        video_id: video_id.to_string(),
        source_track_identity: source_track_identity.to_string(),
        source_timeline_hash: source_timeline_hash.to_string(),
        prompt_version,
    }
}

fn log_subtitle_quality_repair_failure(
    env: &BTreeMap<String, String>,
    enabled: bool,
    request_id: &str,
    scope: &str,
    chunk_index: Option<usize>,
    error: &ProviderError,
) {
    let mut fields = json!({
        "requestId": request_id,
        "scope": scope,
        "error": error.code(),
        "retryable": error.retryable(),
        "message": error.to_string()
    });

    if let Some(chunk_index) = chunk_index {
        fields["chunkIndex"] = json!(chunk_index);
    }

    log_debug_event(
        env,
        enabled,
        "subtitle_translation.quality_repair_failed",
        fields,
    );
}

fn subtitle_provider_error_response(request_id: String, error: ProviderError) -> Value {
    let elapsed_ms = match &error {
        ProviderError::ExitNonzero { elapsed_ms, .. } | ProviderError::Timeout { elapsed_ms } => {
            *elapsed_ms
        }
        _ => 0,
    };

    json!({
        "type": "SUBTITLE_TRANSLATE_RESULT",
        "requestId": request_id,
        "ok": false,
        "error": error.code(),
        "message": error.to_string(),
        "retryable": error.retryable(),
        "elapsedMs": elapsed_ms
    })
}

fn subtitle_cache_error_response(
    request_id: String,
    error: &str,
    message: impl Into<String>,
    retryable: bool,
) -> Value {
    json!({
        "type": "SUBTITLE_CACHE_RESULT",
        "requestId": request_id,
        "ok": false,
        "error": error,
        "message": message.into(),
        "retryable": retryable
    })
}

fn subtitle_cache_write_error_response(
    request_id: String,
    error: &str,
    message: impl Into<String>,
    retryable: bool,
) -> Value {
    json!({
        "type": "SUBTITLE_CACHE_WRITE_RESULT",
        "requestId": request_id,
        "ok": false,
        "error": error,
        "message": message.into(),
        "retryable": retryable
    })
}
