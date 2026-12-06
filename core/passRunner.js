// core/passRunner.js — runs a single pass: prompt assembly (promptBuilder), transport
// with profile fallback / stream retry, and the structured-prefill lifecycle (schema,
// truncation detection, enforcement audit, prefix strip).
import { extension_settings, getContext } from "../../../../extensions.js";
import { isStreamingEnabled as isSTStreamingEnabled } from "../../../../../script.js";
import { extensionName } from "../index.js";
import { logDebug } from "../util/log.js";
import { tr, trFormat } from "../util/i18n.js";
import { swapProfile } from "../util/profileSwapper.js";
import {
    buildPrefillSchema, unwrapFinal, unwrapPartial, auditEnforcement, auditEnvelopeParts,
    findEnvelopeParts, stripEnforcedPrefix, sourceSupportsStructured, isTruncatedResponse, isTruncatedStream,
} from "../util/structuredPrefill.js";
import {
    getErrorStatusCode, shouldRetryRequest, getConnectionProfiles, getProfileNameById,
    resolveConnectionProfile, showErrorToast, parseReasoning,
} from "../util/connection.js";
import { assemblePassPrompt } from "./promptBuilder.js";
import { isRunCancelled } from "./runState.js";

export async function runPass(pass, text, onChunk = null, mesId = null, run = null) {
    if (!pass.enabled) return { text, ok: true, changed: false, skipped: true };

    // Prompt assembly and schema building sit inside the try on purpose: runPipeline has no
    // finally, so a throw out here would leave its busy lock and the hidden message behind.
    try {
        const st = getContext();
        const { systemPrompt: assembledSystem, userPrompt, prefillPrompt, contextMessages } =
            await assemblePassPrompt(pass, text, mesId, run);
        let systemPrompt = assembledSystem;

        // Structured prefill: enforce the processed prefill via json_schema structured outputs
        // instead of injecting it as a prompt message. Empty prefill → no-op, exactly like classic.
        const isStructuredPrefill = pass.prefillMode === "structured" && !!prefillPrompt;
        let structuredSchema = null;
        if (isStructuredPrefill) {
            structuredSchema = buildPrefillSchema(prefillPrompt, { minCharsAfterPrefix: pass.prefillMinChars });
            logDebug(`Pass ${pass.name}: structured prefill pattern (${structuredSchema.pattern.length} chars):`, structuredSchema.pattern);
        }

        logDebug(`Running pass ${pass.name}...`);
        logDebug("User prompt:", userPrompt);
        logDebug(`Pass ${pass.name}: userPromptChars=${userPrompt.length}, hasTextToTransform=${userPrompt.includes("<text_to_transform>")}`);

        const connectionProfile = resolveConnectionProfile(st, pass.connection || "");
        const targetProfileName = getProfileNameById(st, connectionProfile);
        const originalProfileName = st.extensionSettings?.connectionManager?.selectedProfileName || getProfileNameById(st, resolveConnectionProfile(st, ""));
        // Function scope: requestPass() reads the profile's max_tokens for structured requests.
        const requestProfile = getConnectionProfiles(st).find(p => p.id === connectionProfile) || null;

        if (isStructuredPrefill) {
            // Fail fast (no silent profile fallback): if the profile this pass actually uses
            // maps json_schema to a prompt hack, the pattern would never be enforced.
            if (!requestProfile) {
                throw new Error(
                    trFormat(`Connection profile '{profile}' could not be resolved. ` +
                        `Structured Prefill requires a selected Chat Completion profile.`, "recast.structured.profileNotResolved", { profile: targetProfileName || connectionProfile || "same as current" })
                );
            }
            if (String(requestProfile.mode ?? "").toLowerCase() !== "cc") {
                throw new Error(
                    trFormat(`Connection profile '{profile}' is a Text Completion profile. ` +
                        `Structured Prefill requires a Chat Completion profile.`, "recast.structured.textCompletionProfile", { profile: requestProfile.name || connectionProfile })
                );
            }
            const structuredCapability = sourceSupportsStructured(requestProfile.api, requestProfile.model);
            if (structuredCapability === "unsupported") {
                throw new Error(
                    trFormat(`Connection profile '{profile}' ({api}) ` +
                        `does not enforce json_schema structured outputs. Select a compatible profile or switch this pass prefill back to Message mode.`, "recast.structured.unsupportedSource", { profile: requestProfile?.name || targetProfileName || connectionProfile, api: requestProfile?.api || "unknown source" })
                );
            }
            // Native Gemini response schemas do not accept arbitrary regex patterns. Use a
            // portable enum prefix + continuation envelope instead; the response is joined
            // back into the normal pass text by unwrapFinal().
            if (structuredCapability === "envelope") {
                structuredSchema = buildPrefillSchema(prefillPrompt, {
                    minCharsAfterPrefix: pass.prefillMinChars,
                    envelope: true,
                });
                // Gemini/compatible gateways often need the output contract stated in the
                // prompt as well as in responseSchema. Keep this internal instruction separate
                // from the user's pass prompt so a command such as "return only corrected text"
                // does not conflict with the required JSON envelope.
                systemPrompt += `\n\n<structured_output_contract>\nReturn exactly one JSON object with two properties:\n- prefix: exactly ${JSON.stringify(prefillPrompt)}\n- response: the corrected pass text after that prefix; do not repeat the prefix inside response\nDo not return an empty response, markdown fences, explanations, or additional properties.\n</structured_output_contract>`;
                logDebug(`Pass ${pass.name}: Gemini-compatible structured prefill envelope selected.`);
            // Anthropic-backed validators (e.g. Claude models routed via OpenRouter) reject
            // some {n,m} range quantifiers — rebuild the pattern in conservative form.
            } else if (/claude/i.test(String(requestProfile?.model ?? ""))) {
                structuredSchema = buildPrefillSchema(prefillPrompt, {
                    minCharsAfterPrefix: pass.prefillMinChars,
                    conservative: true,
                });
                logDebug(`Pass ${pass.name}: Claude-routed model detected, using conservative structured prefill pattern.`);
            }
        }

        if (isStructuredPrefill && structuredSchema) {
            logDebug(
                `Pass ${pass.name}: final structured request mode=${structuredSchema.envelope ? "gemini-envelope" : "regex"}, ` +
                `schemaProperties=${Object.keys(structuredSchema.json_schema?.value?.properties || {}).join(",")}, ` +
                `systemPromptChars=${systemPrompt.length}`
            );
        }

        logDebug("Final system prompt:", systemPrompt);

        const messages = [
            { role: "system", content: systemPrompt }
        ];

        if (contextMessages.length > 0) {
            messages.push(...contextMessages);
        }

        messages.push({ role: "user", content: userPrompt });

        if (prefillPrompt && !isStructuredPrefill) {
            messages.push({ role: pass.prefillRole || "assistant", content: prefillPrompt });
        }

        let result = "";
        let swappedProfile = false;
        // Raw provider response of the most recent requestPass() attempt — the envelope
        // audit needs the original {prefix, response} fields, which unwrapFinal() joins.
        let lastRawResponse = null;

        // Structured requests: the output budget is NOT capped by default. Thinking models
        // spend tokens on reasoning BEFORE the JSON envelope, and a guessed max_tokens turns
        // into a truncated reply (finish_reason=length) — so 0 / empty setting means no
        // max_tokens is sent at all and the provider applies its own (large) default, exactly
        // like classic passes. An explicit profile value or setting still wins when set; a
        // truncated reply is then detected and reported, never retried blindly.
        let structuredTokensBudget = null;
        if (isStructuredPrefill) {
            const profileTokens = Number(requestProfile?.["max_tokens"]);
            const settingTokens = Number(extension_settings[extensionName].structured_max_tokens);
            if (Number.isFinite(profileTokens) && profileTokens > 0) {
                structuredTokensBudget = Math.trunc(profileTokens);
            } else if (Number.isFinite(settingTokens) && settingTokens > 0) {
                structuredTokensBudget = Math.trunc(settingTokens);
            }
        }

        function truncatedStructuredError(streamed = false) {
            const hint = structuredTokensBudget
                ? trFormat(`Current budget: max_tokens={budget} — raise "Structured Prefill Max Tokens" in the extension settings (0 = no limit).`, "recast.structured.truncatedBudgetHint", { budget: structuredTokensBudget })
                : tr(`No max_tokens was sent, so the gateway's own cap was hit — set "Structured Prefill Max Tokens" to a value above it.`, "recast.structured.truncatedNoBudgetHint");
            // A stream carries no finish reason, so the streamed wording must not claim one.
            return new Error(streamed
                ? trFormat(`Structured prefill: the streamed reply ended before the structured response was complete — most likely cut off by the output token limit. {hint}`, "recast.structured.truncatedStream", { hint })
                : trFormat(`Structured prefill: the response was cut off by the output token limit (finish_reason={reason}) ` +
                    `before the structured reply was complete. {hint}`, "recast.structured.truncated", { reason: "length", hint })
            );
        }

        async function requestPass(connectionProfileId, streamMode) {
            if (extension_settings[extensionName].legacy_api) {
                if (targetProfileName && targetProfileName !== originalProfileName) {
                    const swapSuccess = await swapProfile(targetProfileName, originalProfileName);
                    if (swapSuccess) {
                        swappedProfile = true;
                    }
                }
            }

            if (!st.ConnectionManagerRequestService || !st.ConnectionManagerRequestService.sendRequest) {
                throw new Error("ConnectionManagerRequestService.sendRequest is unavailable.");
            }

            logDebug(`Pass ${pass.name}: sendRequest profile='${connectionProfileId || "<same-as-current>"}', stream=${streamMode}`);

            // The 4th argument carries the run's abort signal: a Stop then cuts the fetch itself
            // (streaming or not), and the server drops its provider request once the socket closes.
            // The 5th argument merges straight into the request payload, so json_schema rides
            // along this pass's own request regardless of which connection profile it targets.
            // In classic mode it stays an empty object → payload identical to before.
            const createGenerator = await st.ConnectionManagerRequestService.sendRequest(
                connectionProfileId,
                messages,
                isStructuredPrefill ? (structuredTokensBudget ?? undefined) : undefined,
                { stream: streamMode, extractData: !isStructuredPrefill, signal: run?.controller.signal },
                isStructuredPrefill && structuredSchema ? { json_schema: structuredSchema.json_schema } : {}
            );

            if (typeof createGenerator === 'function') {
                const generator = createGenerator();
                let streamResult = "";
                for await (const chunk of generator) {
                    if (isRunCancelled(run)) {
                        logDebug(`Pass ${pass.name}: stream aborted by run cancellation.`);
                        break;
                    }
                    if (chunk && chunk.text !== undefined) {
                        streamResult = chunk.text;
                        if (onChunk) {
                            // Structured replies stream as raw JSON — unwrap progressively
                            // so the live preview never flashes {"response":"..."} fragments.
                            onChunk(isStructuredPrefill ? unwrapPartial(streamResult, structuredSchema) : streamResult);
                        }
                    }
                }
                lastRawResponse = streamResult;
                if (isStructuredPrefill && isTruncatedStream(streamResult)) {
                    throw truncatedStructuredError(true);
                }
                return isStructuredPrefill ? unwrapFinal(streamResult, structuredSchema) : streamResult;
            }

            if (createGenerator && typeof createGenerator === 'object') {
                if (isStructuredPrefill) {
                    // Structured requests use extractData:false above, so createGenerator is
                    // the complete raw backend response (usually { choices: [...] }), not an
                    // ExtractedData wrapper. Pass the whole object so unwrapFinal can inspect
                    // choices/content/tool input across provider response shapes.
                    lastRawResponse = createGenerator;
                    // The partial-JSON salvage in findStructuredResponse() can recover a
                    // non-empty "response" even from a truncated envelope, which would let a
                    // cut-off reply pass the audit — check finish_reason first.
                    if (isTruncatedResponse(createGenerator)) {
                        throw truncatedStructuredError();
                    }
                    const unwrappedResult = unwrapFinal(createGenerator, structuredSchema);
                    if (onChunk) onChunk(unwrappedResult);
                    return unwrappedResult;
                }
                const fallbackResult = createGenerator.content || createGenerator.text || String(createGenerator);
                if (onChunk) onChunk(fallbackResult);
                return fallbackResult;
            }

            return "";
        }

        const isPipelineStreamingEnabled = extension_settings[extensionName].stream_pipeline && isSTStreamingEnabled();

        try {
            result = await requestPass(connectionProfile, isPipelineStreamingEnabled);
        } catch (firstError) {
            // Never retry a cancelled run — the user asked for a stop, not a second bill.
            if (isRunCancelled(run)) throw firstError;

            const fallbackProfile = resolveConnectionProfile(st, "");
            // Structured prefill never silently re-routes to another profile: the constraint is
            // tied to the profile it was configured for, and a fallback profile either rejects
            // the schema again or drops the enforcement entirely. Surface the error instead.
            const retryWithFallbackProfile = shouldRetryRequest(firstError) && fallbackProfile !== connectionProfile && !isStructuredPrefill;
            // Streaming protocol hiccups (not auth failures — those fail identically without
            // streaming) justify one non-streaming retry on the same profile.
            const retryWithoutStreaming = isPipelineStreamingEnabled && !shouldRetryRequest(firstError);

            if (retryWithFallbackProfile || retryWithoutStreaming) {
                const retryProfile = retryWithFallbackProfile ? fallbackProfile : connectionProfile;
                logDebug(
                    `Pass ${pass.name}: first request failed (status=${getErrorStatusCode(firstError) ?? "unknown"}). ` +
                    `Retrying with profile='${retryProfile || "<same-as-current>"}', stream=false`
                );
                result = await requestPass(retryProfile, false);
            } else {
                throw firstError;
            }
        } finally {
            if (swappedProfile && originalProfileName) {
                await swapProfile(originalProfileName, targetProfileName);
            }
        }

        if (isStructuredPrefill && structuredSchema) {
            // Audit BEFORE stripping: the pattern covers prefix + minimum continuation.
            // Providers that accept json_schema but ignore the constraint, or return only
            // the fixed envelope prefix, must fail the pass rather than silently reusing the
            // previous text as if this step had succeeded.
            //
            // Envelope mode: the provider enforces the prefix via the enum (no regex in the
            // schema), so audit the separate {prefix, response} fields, then validate the
            // JOINED text against envelopePattern — which tolerates the leading newline /
            // whitespace Gemini models prepend to the response field.
            let enforcementOk;
            if (structuredSchema.envelope) {
                const parts = findEnvelopeParts(lastRawResponse);
                const prefixPartsOk = parts ? auditEnvelopeParts(parts, structuredSchema) : false;
                const joinedOk = !!result && auditEnforcement(result, structuredSchema.envelopePattern);
                enforcementOk = prefixPartsOk || joinedOk;
                logDebug(`Pass ${pass.name}: envelope audit partsOk=${prefixPartsOk}, joinedOk=${joinedOk}`);
            } else {
                enforcementOk = !!result && auditEnforcement(result, structuredSchema.pattern);
            }
            if (!enforcementOk) {
                const warnMessage = trFormat(`Pass "{pass}": the provider did not return a valid structured prefill response (missing prefix or continuation).`, "recast.structured.enforceFailed", { pass: pass.name });
                console.warn("Recast: " + warnMessage, { resultLength: String(result ?? '').length, envelope: !!structuredSchema.envelope });
                if (typeof toastr !== 'undefined' && toastr.warning) {
                    toastr.warning(warnMessage, tr("Recast", "recast.toast.title"), { timeOut: 9000 });
                }
                throw new Error(warnMessage);
            }
            // Classic-prefill parity: the pass result is the continuation, so cut the
            // enforced prefix back off (mixed <NL>/real-newline output still matches).
            if (pass.prefillStrip !== false) {
                result = stripEnforcedPrefix(result, structuredSchema);
                if (!result.trim()) {
                    throw new Error(trFormat(`Pass "{pass}": structured prefill returned no continuation after the prefix.`, "recast.structured.noContinuation", { pass: pass.name }));
                }
            }
        }

        result = parseReasoning(result, connectionProfile);
        logDebug("Pass result:", result);
        return { text: result || text, ok: true, changed: !!result && result !== text };
    } catch (e) {
        // A cancelled run is the user's decision, not a failure — no error toast for it.
        if (!isRunCancelled(run)) {
            console.error("Recast: Error in pass " + pass.name, e);
            showErrorToast(pass.name, e);
        }
        return { text, ok: false, changed: false, error: e };
    }
}
