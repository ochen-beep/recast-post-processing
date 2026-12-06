// core/pipeline.js — the pipeline orchestrator: runs the pass chain over a message,
// owns the run transaction (restore, accept, retry) and the diff-modal handoff.
import { extension_settings, getContext } from "../../../../extensions.js";
import { updateMessageBlock, messageFormatting, scrollChatToBottom, syncMesToSwipe, isStreamingEnabled as isSTStreamingEnabled } from "../../../../../script.js";
import { power_user } from "../../../../power-user.js";
import { applyStreamFadeIn } from "../../../../util/stream-fadein.js";
import { getRegexedString, regex_placement } from "../../../regex/engine.js";
import { extensionName } from "../index.js";
import { logDebug } from "../util/log.js";
import { tr } from "../util/i18n.js";
import { isUserAtBottom, pinChatScroll } from "../util/chatScroll.js";
import { showDiffModal } from "../util/diffViewer.js";
import { recordRunStart, recordPassResult, recordRunEnd } from "../util/macros.js";
import { presetManager } from "../ui/presetManager.js";
import { pipelineBar } from "../ui/pipelineBar.js";
import {
    createRunSnapshot, getActiveRun, setActiveRun, clearActiveRun, isBusy, setBusy,
    isRunCurrent, isRunCancelled, isChatSwitched, getRunMessage, getPipelineMsg,
} from "./runState.js";
import { safeUpdateMessageText, setButtonState } from "./messageWriter.js";
import { runPass } from "./passRunner.js";

function getST() {
    return getContext();
}

// REGEX
// Pipeline output regex, shared by the streaming throttle and the post-pass result.
// Gated by the same output switch as the pass input text; pinned to depth 0 — the
// pipeline result occupies the current message slot, so depth-restricted scripts
// must treat it like a fresh reply, not like every message at once.
function applySTRegex(text) {
    if (extension_settings[extensionName].regex_on_output === false) {
        return text;
    }
    try {
        if (typeof getRegexedString === "function") {
            const result = getRegexedString(text, regex_placement.AI_OUTPUT, { depth: 0 });
            logDebug("ST regex applied:", result);
            return result ?? text;
        }
    } catch (e) {
        console.error("Recast: Error applying ST regex:", e);
    }
    return text;
}

export function syncRestoredMessage(run, text, reason) {
    if (!isRunCurrent(run) || run.messageId === null) return false;
    const message = getRunMessage(run);
    if (!message) return false;

    message.mes = text ?? "";
    if (run.originalSwipeId !== null) {
        message.swipe_id = run.originalSwipeId;
    }
    if (Array.isArray(message.swipes) && typeof message.swipe_id === "number") {
        message.swipes[message.swipe_id] = message.mes;
    }
    getST().chatMetadata.tainted = true;
    if (typeof syncMesToSwipe === "function") syncMesToSwipe(run.messageId);
    safeUpdateMessageText(run.messageId, message);
    logDebug(`Restored message ${run.messageId} to ${reason}.`);
    return true;
}

export function restoreRun(run, reason, { useCheckpoint = true } = {}) {
    if (!isRunCurrent(run) || run.restored) return false;
    run.restored = true;
    run.phase = "restoring";
    const restoreText = useCheckpoint ? run.lastSuccessfulText : run.originalFullText;
    const restored = syncRestoredMessage(run, restoreText, reason);
    if (restored) getST().saveChat();
    return restored;
}

// MAIN PIPELINE thread
// options.passes      — exact ordered pass list to run (single-pass menu, Retry,
//                       /rc-customrun). No further enabled-filtering is applied;
//                       when set, the active-preset requirement is skipped.
// options.baselineText — what "original" means for restore-on-reject and the diff
//                       view. Defaults to prefixText + originalText. A tail retry
//                       passes the message's own original here while the chain
//                       itself starts from a later recorded snapshot.
export async function runPipeline(originalText, messageId, skipHide = false, prefixText = "", options = {}) {
    if (isBusy()) return { skipped: true, reason: 'busy' };
    if (!extension_settings[extensionName].enabled) return { skipped: true, reason: 'disabled' };

    const minChars = extension_settings[extensionName].min_chars ?? 0;
    if (minChars > 0 && originalText.trim().length < minChars) {
        logDebug(`Skipping pipeline: text length ${originalText.trim().length} is below min_chars (${minChars}).`);
        return { skipped: true, reason: 'min_chars' };
    }

    setBusy(true);
    const pipelineMessage = messageId !== null && messageId !== undefined ? getST().chat[messageId] : null;
    const run = createRunSnapshot({ chatId: getST().chatId, messageId, message: pipelineMessage });
    run.originalText = originalText;
    run.originalFullText = typeof options.baselineText === "string" ? options.baselineText : prefixText + originalText;
    run.lastSuccessfulText = run.originalFullText;
    run.prefixText = prefixText;
    setActiveRun(run);
    recordRunStart(originalText);

    const useCustomPasses = Array.isArray(options.passes) && options.passes.length > 0;
    const idx = useCustomPasses ? -1 : presetManager.getActivePresetIndex();
    if (!useCustomPasses && idx === -1) {
        clearActiveRun();
        return { skipped: true, reason: 'no_preset' };
    }

    setButtonState(true); // Locks generation - I think?

    const preset = useCustomPasses ? null : extension_settings[extensionName].presets[idx];
    let currentText = originalText;
    // Snapshot[0] is the chain INPUT (step navigation walks from here) — for a
    // tail retry it deliberately differs from run.originalFullText (the baseline).
    run.snapshots = [prefixText + originalText];

    const enabledPasses = useCustomPasses
        ? options.passes.map(p => ({ ...p, enabled: true }))
        : preset.passes.filter(p => p.enabled);
    run.passes = enabledPasses;
    run.passNames = enabledPasses.map(p => p.name);

    if (enabledPasses.length > 0) {
        pipelineBar.start(enabledPasses.length, currentText);

        if (!skipHide && extension_settings[extensionName].hide_until_last && messageId !== null) {
            const mesEl = document.querySelector(`.mes[mesid="${messageId}"]`);
            const mesTextEl = mesEl?.querySelector('.mes_text');
            if (mesTextEl) mesTextEl.innerHTML = '';
        }
    }

    let completedPassesCount = 0;

    for (let i = 0; i < enabledPasses.length; i++) {
        if (isRunCancelled(run)) {
            logDebug("Pipeline cancelled by user.");
            currentText = originalText;
            break;
        }

        const pass = enabledPasses[i];
        pipelineBar.updatePass(i, pass.name);

        const isLastPass = i === enabledPasses.length - 1;
        const hideUntilLast = extension_settings[extensionName].hide_until_last;
        const isPipelineStreamingEnabled = extension_settings[extensionName].stream_pipeline && isSTStreamingEnabled();

        const shouldStreamInline = isPipelineStreamingEnabled && (isLastPass || !hideUntilLast) && messageId !== null;

        let lastRegexTime = 0;
        let lastRegexResult = "";
        let lastRegexChunkLength = 0;
        const REGEX_THROTTLE_MS = 1000
        // rAF-throttled stream rendering: messageFormatting (markdown + sanitize) and
        // DOM writes are expensive — render once per animation frame, not per API chunk.
        let latestStreamText = "";
        let renderFrameId = null;

        const renderStreamChunk = () => {
            renderFrameId = null;
            if (!isRunCurrent(run) || isRunCancelled(run) || run.restored) return;
            const msg = getPipelineMsg(messageId);
            if (!msg) return;
            msg.mes = prefixText + latestStreamText;

            const mesEl = document.querySelector(`#chat .mes[mesid="${messageId}"]`);
            const mesTextEl = mesEl?.querySelector('.mes_text');

            if (mesTextEl) {
                const formattedText = messageFormatting(
                    latestStreamText,
                    msg.name,
                    msg.is_system,
                    msg.is_user,
                    messageId,
                    {},
                    false
                );

                if (power_user && power_user.stream_fade_in) {
                    applyStreamFadeIn(mesTextEl, formattedText);
                } else {
                    mesTextEl.innerHTML = formattedText;
                }
                // Follow the stream only while the user is at the bottom — never
                // drag someone who scrolled up to read back down.
                if (isUserAtBottom()) scrollChatToBottom({ waitForFrame: true });
            } else if (mesEl) {
                updateMessageBlock(messageId, msg);
            }
        };

        // Cancel a pending frame render so it can't overwrite a newer state
        // (final pass render, cancel restore, or a chat switch).
        const cancelStreamRender = () => {
            if (renderFrameId !== null) {
                cancelAnimationFrame(renderFrameId);
                renderFrameId = null;
            }
        };

        const onChunk = (chunkText) => {
            if (!isRunCurrent(run) || isRunCancelled(run) || run.restored) return;
            pipelineBar.updateChunk(chunkText);

            if (!shouldStreamInline) return;

            const now = performance.now();
            let textToRender = chunkText;

            // Only run heavy ST Regex passes periodically
            if (now - lastRegexTime > REGEX_THROTTLE_MS) {
                lastRegexResult = applySTRegex(chunkText);
                lastRegexChunkLength = chunkText.length;
                lastRegexTime = now;
            }

            // Append any new un-regexed tokens that arrived during the cooldown
            if (lastRegexResult) {
                textToRender = lastRegexResult + chunkText.slice(lastRegexChunkLength);
            }

            // Schedule one render per animation frame with the latest text
            latestStreamText = textToRender;
            if (renderFrameId === null) {
                renderFrameId = requestAnimationFrame(renderStreamChunk);
            }
        };

        // Pipeline Startup
        cancelStreamRender(); // drop any stale frame from the previous pass
        const rawPassResult = await runPass(pass, currentText, onChunk, messageId, run);

        // Epoch guard: the user switched chats while the pass was running. Stop cleanly,
        // write nothing, and let the new chat be.
        if (isChatSwitched()) {
            cancelStreamRender();
            logDebug("Pipeline aborted: chat switched during pass execution.");
            setButtonState(false);
            clearActiveRun();
            pipelineBar.hide();
            return { skipped: true, reason: 'chat_switched' };
        }

        if (isRunCancelled(run)) {
            cancelStreamRender();
            logDebug("Pipeline cancelled during pass execution.");
            restoreRun(run, "pass cancellation");
            currentText = originalText;
            break;
        }

        if (!rawPassResult.ok) {
            cancelStreamRender();
            currentText = run.lastSuccessfulText.slice(prefixText.length);
            break;
        }

        // Run regex on result
        const regexedResult = applySTRegex(rawPassResult.text);

        if (regexedResult.trim().length === 0) {
            logDebug(`Pass ${pass.name}: result was empty after ST regex — keeping previous text.`);
        } else {
            currentText = regexedResult;
        }

        const checkpointText = prefixText + currentText;
        run.lastSuccessfulText = checkpointText;

        recordPassResult(pass.id, currentText);
        completedPassesCount++;
        run.snapshots.push(checkpointText);
        pipelineBar.finishPass(currentText);

        // Ensure final state of the pass is updated
        if (shouldStreamInline) {
            const msg = getPipelineMsg(messageId);
            if (msg) {
                msg.mes = prefixText + currentText;

                if (onChunk && power_user && power_user.stream_fade_in) {
                    // Update DOM directly one last time to avoid abruptly overwriting the fade-in animation via updateMessageBlock
                    // Direct DOM write bypasses safeUpdateMessageText, so pin explicitly here.
                    pinChatScroll();
                    const mesEl = document.querySelector(`#chat .mes[mesid="${messageId}"]`);
                    const mesTextEl = mesEl?.querySelector('.mes_text');
                    if (mesTextEl) {
                        const formattedText = messageFormatting(msg.mes, msg.name, msg.is_system, msg.is_user, messageId, {}, false);
                        applyStreamFadeIn(mesTextEl, formattedText);
                    } else {
                        updateMessageBlock(messageId, msg);
                    }
                } else {
                    safeUpdateMessageText(messageId, msg);
                }
            }
        }
        cancelStreamRender(); // the final state above is authoritative — drop any pending frame render
    }

    // Wrapping up
    const finalFullText = prefixText + currentText; // Prefix text is for continue stuff btw.
    const originalFullText = run.originalFullText; // baseline (chain input unless a tail retry)

    run.lastSuccessfulText = finalFullText;
    run.phase = "pipeline";
    recordRunEnd(finalFullText);

    if (enabledPasses.length > 0) {
        pipelineBar.complete();
    }

    if (isRunCancelled(run)) {
        restoreRun(run, "pipeline cancellation");
        setButtonState(false);
        clearActiveRun();
        return { skipped: true, reason: "cancelled" };
    }
    if (completedPassesCount === 0) {
        if (messageId !== null) {
            const msg = getPipelineMsg(messageId);
            if (msg) {
                msg.mes = originalFullText;
                safeUpdateMessageText(messageId, msg);
            }
        }
        setButtonState(false);
        clearActiveRun();
        return { skipped: true, reason: 'zero_passes' };
    }

    // When skipHide is active, the caller (MESSAGE_RECEIVED) handles typewriter display and saving.
    if (skipHide) {
        // busy state is handled by the caller in this case
        return finalFullText;
    }

    if (extension_settings[extensionName].hide_until_last && messageId !== null) {
        if (extension_settings[extensionName].replace_inline) {
            const msg = getPipelineMsg(messageId);
            if (msg) {
                msg.mes = finalFullText;
                safeUpdateMessageText(messageId, msg);
            }
        }
    }

    // Skip diff or not.
    if (extension_settings[extensionName].replace_inline) {
        acceptChanges(finalFullText);
    } else {
        // Restore original text so it's not showing the streamed result or blank behind the modal
        if (messageId !== null) {
            const msg = getPipelineMsg(messageId);
            if (msg) {
                msg.mes = originalFullText;
                safeUpdateMessageText(messageId, msg);
            }
        }

        showDiffModal(originalFullText, finalFullText, (newText) => {
            if (!isRunCurrent(run)) return;
            acceptChanges(newText, run);
        }, () => {
            restoreRun(run, "review reject", { useCheckpoint: false });
            setButtonState(false);
            clearActiveRun();
        }, run.snapshots, run.passNames, makeRetryHandler(run));
        run.phase = "review";
    }

    return finalFullText;
}

// Diff
export function acceptChanges(newText, run = getActiveRun()) {
    // Epoch guard: the diff modal may still be open after the user switched chats.
    if (!isRunCurrent(run)) {
        console.warn("Recast: refusing to accept changes — chat was switched during the pipeline.");
        setButtonState(false);
        clearActiveRun();
        return;
    }

    if (run.messageId !== null) {
        const msg = getRunMessage(run);
        if (msg) {
            msg.mes = newText;
            run.lastSuccessfulText = newText;
            getST().chatMetadata.tainted = true;
            if (typeof syncMesToSwipe === "function") syncMesToSwipe(run.messageId);
            safeUpdateMessageText(run.messageId, msg);
            getST().saveChat();
        }
    }
    run.phase = "done";
    run.restored = true;
    setButtonState(false);
    clearActiveRun();
}

// RETRY
// Re-runs the passes that produced the diff currently under review.
// scope "all" restarts the whole chain from the run's original input; a 1-based
// pass number restarts the tail from the snapshot recorded BEFORE that pass
// (baseline stays the message's own original, so Reject after a tail retry
// still restores the untouched message).
export function makeRetryHandler(run) {
    return (scope) => {
        const abortRetry = (message) => {
            restoreRun(run, "review reject", { useCheckpoint: false });
            setButtonState(false);
            clearActiveRun();
            if (message) toastr.warning(message);
        };

        if (!run || run.messageId === null || run.messageId === undefined) {
            abortRetry(tr("Cannot retry: the original message is no longer available.", "recast.retry.noOriginal"));
            return;
        }

        const prefix = run.prefixText || "";
        let chainInput = run.originalText;
        let passes = run.passes;
        const baselineText = run.originalFullText;

        if (typeof scope === "number") {
            const snapshot = run.snapshots[scope - 1];
            const validScope = Array.isArray(passes) && scope >= 1 && scope <= passes.length;
            if (!validScope || typeof snapshot !== "string") {
                abortRetry(tr("Cannot retry from this pass — no recorded snapshot for it.", "recast.retry.noSnapshot"));
                return;
            }
            chainInput = snapshot.startsWith(prefix) ? snapshot.slice(prefix.length) : snapshot;
            passes = passes.slice(scope - 1);
        }

        if (!Array.isArray(passes) || passes.length === 0) {
            abortRetry(tr("Cannot retry: no passes recorded for this run.", "recast.retry.noPasses"));
            return;
        }

        // Reset the finished transaction exactly like a reject would (runPipeline
        // refuses to start while busy is held), then hand off to a fresh run.
        setButtonState(false);
        clearActiveRun();

        logDebug(`Retrying pipeline on message ${run.messageId}, scope: ${JSON.stringify(scope)}`);
        runPipeline(chainInput, run.messageId, false, prefix, { passes, baselineText });
    };
}
