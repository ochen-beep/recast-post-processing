// index.js — composition root: settings/UI wiring and ST event handlers.
// The pipeline itself lives in core/ (runState, pipeline, passRunner, promptBuilder,
// messageWriter); helpers live in util/ and ui/.

// IMPORTS
import { extension_settings, getContext } from "../../../extensions.js";
import { syncMesToSwipe } from "../../../../script.js";
// Settings
import { loadSettings, saveSettings, defaultSettings, initSettingsListeners } from "./settings/settingsManager.js";
export { loadSettings, saveSettings, defaultSettings };

// Core
import {
    createRunSnapshot, getActiveRun, setActiveRun, clearActiveRun, isBusy,
    getPipelineMsg,
} from "./core/runState.js";
import { runPipeline, acceptChanges, makeRetryHandler, restoreRun } from "./core/pipeline.js";
import { safeUpdateMessageText, setButtonState } from "./core/messageWriter.js";
export { runPipeline };

// Self Util
import { showDiffModal, initDiffViewer, requestDiffRetry } from "./util/diffViewer.js";
import { selfTest as structuredPrefillSelfTest } from "./util/structuredPrefill.js";
import { selfTest as contextRegexSelfTest } from "./util/contextRegex.js";
import { refreshRecastMacros } from "./util/macros.js";
import { logDebug } from "./util/log.js";
export { logDebug };
import { tr, trFormat } from "./util/i18n.js";
// Compatibility Extensions
import { initCompatibilityListeners, shouldYieldToOtherExtensions } from "./util/compatibility.js";
// UI
import { pipelineBar } from "./ui/pipelineBar.js";
import { presetManager } from "./ui/presetManager.js";
import { addPassToUI } from "./ui/passEditor.js";
import { initLongPress } from "./util/longPress.js";
import { openContextMenu } from "./ui/contextMenu.js";
// Slash Commands
import { initSlashCommands } from "./util/slashCommands.js";

// Setup
export const extensionName = "Recast";
const extensionFolderPath = `scripts/extensions/third-party/recast-post-processing`;

// Event-handler state (per-generation, not per-pipeline-run — run state lives in core/runState.js)
const recentProcessedMessages = new Set(); // Per message cooldown. Making sure other extensions won't trigger the pipeline twice. Yeah I know...
// Set by GENERATION_STARTED so the MutationObserver can hide the incoming AI message block before streaming
let hideNextAiMessage = false;
let skipGenTypecheck = false;
// Intercept observer that blanks streaming tokens into .mes_text while the pipeline is pending
let streamInterceptObserver = null;
let isResettingStream = false;
let lastGenerationType = null;

// Utility to get ST variables
function getST() {
    return getContext();
}

// Startup
jQuery(async () => {
    const settingsHtml = await $.get(`${extensionFolderPath}/index.html`);
    const tempDiv = $('<div>').html(settingsHtml);

    // Progress Bar and stuff
    const progressBar = tempDiv.find("#recast_progress_bar");
    const diffBackdrop = tempDiv.find("#recast_diff_backdrop");
    const diffModal = tempDiv.find("#recast_diff_modal");

    $("body").append(progressBar);

    pipelineBar.init(() => {
        const run = getActiveRun();
        if (run) {
            run.controller.abort();
            run.phase = "restoring";
            restoreRun(run, "stop button");
        }
        setButtonState(false);
        logDebug("Pipeline cancelled by user via stop button.");
    });

    $("body").append(diffBackdrop);
    $("body").append(diffModal);
    $("body").append(tempDiv.find("#recast_preset_manager_modal"));

    // Append the rest to extensions settings
    $("#extensions_settings").append(tempDiv.children());

    presetManager.init(addPassToUI, saveSettings, refreshRecastMacros);
    loadSettings();
    initSettingsListeners();
    refreshRecastMacros();
    initDiffViewer();
    initSlashCommands();

    // Sanity checks for the pure regex/structured modules — only surfaced in debug mode.
    if (extension_settings[extensionName].debug_mode) {
        const structuredTest = structuredPrefillSelfTest();
        if (structuredTest.passed) {
            logDebug("Structured prefill self-test passed.");
        } else {
            console.warn("Recast: structured prefill self-test failures:", structuredTest.failures);
        }

        const contextTest = contextRegexSelfTest();
        if (contextTest.passed) {
            logDebug("Context regex self-test passed.");
        } else {
            console.warn("Recast: context regex self-test failures:", contextTest.failures);
        }
    }

    // Pass Buttons
    $("#recast_add_pass").on("click", () => {
        addPassToUI();
        saveSettings();
    });

    $("#recast_run_pipeline").on("click", () => {
        if (!extension_settings[extensionName].enabled) {
            toastr.warning(tr("Recast extension is currently disabled.", "recast.toast.disabled"));
            return;
        }
        const st = getST();
        const mesId = st.chat.length - 1;
        const lastMsg = st.chat[mesId];
        if (lastMsg && !lastMsg.is_user) {
            runPipeline(lastMsg.mes, mesId);
        } else {
            toastr.warning(tr("No AI message found to process.", "recast.toast.noAiMessage"));
        }
    });

    // Drag and drop sortable list
    $("#recast_pass_list").sortable({
        handle: ".fa-grip-vertical",
        update: saveSettings
    });

    $(document).on("click", function() {
        $(".pass-menu-dropdown").hide();
    });

    // BUTTON cool button stuff
    function injectMessageTemplateButton() {
        const html = `<div title="Run Recast Pipeline on this message (hold / right-click: pick a single pass)" class="mes_button recast-msg-btn interactable fa-solid fa-hand-sparkles" tabindex="0"></div>`;
        $("#message_template .mes_buttons .extraMesButtons").prepend(html);

        // Inject into any existing messages right now so we don't have to reload
        $("#chat .mes .extraMesButtons").each(function() {
            if ($(this).find(".recast-msg-btn").length === 0) {
                $(this).prepend(html);
            }
        });
    }

    injectMessageTemplateButton();

    $(document).on("click", ".recast-msg-btn", function(e) {
        e.stopPropagation();
        if (!extension_settings[extensionName].enabled) {
            toastr.warning(tr("Recast extension is currently disabled.", "recast.toast.disabled"));
            return;
        }

        const mesEl = $(this).closest('.mes');
        const mesId = mesEl.attr('mesid');

        const st = getST();
        const msg = st.chat[mesId];
        if (msg) {
            runPipeline(msg.mes, parseInt(mesId, 10));
        } else {
            toastr.warning(tr("Could not find message data.", "recast.toast.noMessageData"));
        }
    });

    // Long-press / right-click on the message button: pick a single pass to run.
    // Short tap stays the simple path (full pipeline) — the menu is the power path.
    function openRecastPassMenu(anchorEl) {
        if (!extension_settings[extensionName].enabled) {
            toastr.warning(tr("Recast extension is currently disabled.", "recast.toast.disabled"));
            return;
        }
        const idx = presetManager.getActivePresetIndex();
        if (idx === -1) {
            toastr.warning(tr("No active Recast preset.", "recast.toast.noActivePreset"));
            return;
        }
        const enabledPasses = extension_settings[extensionName].presets[idx].passes.filter(p => p.enabled);
        if (enabledPasses.length === 0) {
            toastr.warning(tr("No enabled passes in the active preset.", "recast.toast.noEnabledPasses"));
            return;
        }

        const mesId = parseInt($(anchorEl).closest('.mes').attr('mesid'), 10);
        if (Number.isNaN(mesId)) {
            toastr.warning(tr("Could not find message data.", "recast.toast.noMessageData"));
            return;
        }

        const items = [
            { label: tr("All passes", "recast.menu.allPasses"), icon: "fa-hand-sparkles", title: tr("Run the whole pipeline", "recast.menu.allPassesTitle") },
            ...enabledPasses.map((p, i) => ({
                label: `${i + 1} · ${p.name}`,
                icon: "fa-play",
                title: trFormat(`Run only "{pass}" on this message`, "recast.menu.runOnlyTitle", { pass: p.name }),
            })),
        ];

        openContextMenu({
            anchor: anchorEl,
            header: tr("Run on this message", "recast.menu.runOnMessage"),
            items,
            zIndex: 10002, // above the progress bar (10000), below the modals (19999)
            onSelect: (itemIndex) => {
                if (isBusy()) {
                    toastr.warning(tr("A Recast pipeline is already running.", "recast.toast.alreadyRunning"));
                    return;
                }
                const msg = getST().chat[mesId];
                if (!msg) {
                    toastr.warning(tr("Could not find message data.", "recast.toast.noMessageData"));
                    return;
                }
                if (itemIndex === 0) {
                    runPipeline(msg.mes, mesId);
                } else {
                    runPipeline(msg.mes, mesId, false, "", { passes: [enabledPasses[itemIndex - 1]] });
                }
            },
        });
    }

    initLongPress(".recast-msg-btn", openRecastPassMenu);

    // Long-press / right-click on Retry: choose what to re-run — the whole chain
    // or the tail from a recorded pass snapshot. A single-pass run has nothing to
    // choose, so it falls through to the plain retry path.
    initLongPress("#recast_diff_retry", (el) => {
        if (!$("#recast_diff_modal").is(":visible")) return;
        const run = getActiveRun();
        const passes = Array.isArray(run?.passes) ? run.passes : [];
        const tailCount = Math.min(passes.length, (run?.snapshots.length ?? 1) - 1); // passes with an input snapshot
        if (tailCount <= 1) {
            requestDiffRetry("all");
            return;
        }
        const items = [
            { label: tr("Full pipeline", "recast.menu.fullPipeline"), icon: "fa-rotate-right", title: tr("Re-run every pass that produced this result", "recast.menu.fullPipelineTitle") },
            ...Array.from({ length: tailCount }, (_, i) => ({
                label: trFormat(`From pass {n}: {pass}`, "recast.menu.fromPass", { n: i + 1, pass: passes[i].name }),
                title: `Re-run passes ${i + 1}\u2013${passes.length} from the recorded text before "${passes[i].name}"`,
            })),
        ];
        openContextMenu({
            anchor: el,
            header: tr("Retry scope", "recast.menu.retryScope"),
            items,
            zIndex: 20001, // above the diff modal (20000)
            onSelect: (itemIndex) => requestDiffRetry(itemIndex === 0 ? "all" : itemIndex),
        });
    });

    ///
    // DOM and Generation Stuff
    const st = getST();
    if (st.eventSource && st.event_types) { // bro is checking for nothing lmaoo // this is some real vibecode stuff
        // Helper: attach a MutationObserver on a .mes_text element that blanks any content
        function attachStreamIntercept(mesTextEl, preserveText = false) {
            if (streamInterceptObserver) streamInterceptObserver.disconnect();
            const originalHTML = preserveText ? mesTextEl.innerHTML : '';
            if (!preserveText) {
                mesTextEl.innerHTML = '';
            }

            const observerCallback = () => {
                if (isResettingStream) return;
                const mesId = mesTextEl.closest('.mes')?.getAttribute('mesid');
                if (mesId && recentProcessedMessages.has(parseInt(mesId, 10))) {
                    streamInterceptObserver.disconnect();
                    return;
                }

                isResettingStream = true;
                streamInterceptObserver.disconnect();
                mesTextEl.innerHTML = originalHTML;
                streamInterceptObserver.observe(mesTextEl, { childList: true, subtree: true, characterData: true });
                isResettingStream = false;
            };

            streamInterceptObserver = new MutationObserver(observerCallback);
            streamInterceptObserver.observe(mesTextEl, { childList: true, subtree: true, characterData: true });
        }

        // MutationObserver on #chat: intercept the new AI message node the instant it is
        // added to the DOM (before any streaming token renders) and blank its text.
        const chatDomEl = document.getElementById('chat');
        if (chatDomEl) {
            const chatObserver = new MutationObserver((mutations) => {
                if (!hideNextAiMessage) return;
                if (!extension_settings[extensionName].hide_until_last) return; // If the user doesn't want to hide anything in the first place, then this is useless.
                for (const mutation of mutations) {
                    for (const node of mutation.addedNodes) {
                        if (
                            node.nodeType === Node.ELEMENT_NODE &&
                            node.classList.contains('mes') &&
                            node.getAttribute('is_user') !== 'true'
                        ) {
                            const mesId = node.getAttribute('mesid');
                            if (mesId && recentProcessedMessages.has(parseInt(mesId, 10))) return;
                            if (getActiveRun()) return; // Makes sure to not hide self

                            // Compatibility module checks if this should run or not.
                            if (shouldYieldToOtherExtensions(extension_settings[extensionName].compatibility_mode)) {
                                logDebug('Recast: skipping stream intercept because a compatible extension is running.');
                                return;
                            }

                            hideNextAiMessage = false;
                            const mesTextEl = node.querySelector('.mes_text');
                            if (mesTextEl) {
                                attachStreamIntercept(mesTextEl);
                                logDebug('Recast: stream intercepted on new message — blanking until pipeline done.');
                            }
                            return;
                        }
                    }
                }
            });
            chatObserver.observe(chatDomEl, { childList: true });
        }

        // Pipeline
        async function triggerPipelineOnMessage(mesId) {
            const skip = skipGenTypecheck;
            skipGenTypecheck = false;

            if (!extension_settings[extensionName].autorun) { logDebug("triggerPipelineOnMessage: autorun disabled, returning"); return; }
            if (!skip && !['normal', 'swipe', 'regenerate', 'impersonate', 'continue'].includes(lastGenerationType)) {
                logDebug(`triggerPipelineOnMessage: lastGenerationType ${lastGenerationType} not supported, returning`);
                return;
            }
            lastGenerationType = null; // Consume it so it doesn't leak into next call

            if (mesId === 0) { logDebug("triggerPipelineOnMessage: mesId is 0, returning"); return; } // uhh funny silly tavern

            const chat = getST().chat;
            const msg = chat[mesId];
            if (!msg || msg.is_user) { logDebug("triggerPipelineOnMessage: msg is null or is_user, returning"); return; }
            // Capture whether streaming was being intercepted (determines the display path)
            const isIntercepted = streamInterceptObserver !== null;
            // Save the original (unprocessed) text before the pipeline modifies it
            const originalText = msg.mes;

            // ST is done streaming — release the intercept lock NOW, before the pipeline runs.
            // This prevents any timing issue where a pending mutation callback could blank
            // content that streamResult writes after the pipeline.
            if (streamInterceptObserver) {
                streamInterceptObserver.disconnect();
                streamInterceptObserver = null;
                logDebug('Recast: stream intercept released at MESSAGE_RECEIVED.');
            }

            if (recentProcessedMessages.has(mesId)) { logDebug(`triggerPipelineOnMessage: mesId ${mesId} recently processed, returning`); return; }
            recentProcessedMessages.add(mesId);

            const result = await runPipeline(msg.mes, mesId, isIntercepted);

            setTimeout(() => recentProcessedMessages.delete(mesId), 5000); // this is some weird issue I can't seem to fix, so whatever make the message immune.

            if (result && result.skipped) {
                if (isIntercepted) {
                    safeUpdateMessageText(mesId, msg);
                    // A busy skip means another run owns the lock — leave it held.
                    if (result.reason !== 'busy') setButtonState(false);
                }
                // Do NOT release the busy lock if we didn't start the pipeline or didn't own the lock
                logDebug("triggerPipelineOnMessage: pipeline skipped, returning");
                return;
            }

            if (isIntercepted) {
                // Allow the final stream fade-in animation some time to complete
                setTimeout(() => {
                    // True streaming is now done directly during the pipeline execution (runPass).
                    // Just honour the diff/replace-inline setting for the final save.
                    if (extension_settings[extensionName].replace_inline) {
                        if (result === originalText) {
                            const restoreMsg = getPipelineMsg(mesId);
                            if (restoreMsg) {
                                restoreMsg.mes = originalText;
                                getST().chatMetadata.tainted = true;
                                if (typeof syncMesToSwipe === 'function') {
                                    syncMesToSwipe(mesId);
                                }
                                safeUpdateMessageText(mesId, restoreMsg);
                                getST().saveChat();
                            }
                            setButtonState(false);
                            clearActiveRun();
                        } else {
                            acceptChanges(result);
                        }
                    } else {
                        // Restore original text behind the modal so it's not showing the streamed result or blank
                        const restoreMsg = getPipelineMsg(mesId);
                        if (restoreMsg) {
                            restoreMsg.mes = originalText;
                            safeUpdateMessageText(mesId, restoreMsg);
                        }

                        // The UI already shows the streamed result, so we need a rejection callback to revert it
                        const run = getActiveRun();
                        showDiffModal(originalText, result, (newText) => {
                            acceptChanges(newText);
                        }, () => {
                            const restoreMsgRevert = getPipelineMsg(mesId);
                            if (restoreMsgRevert) {
                                restoreMsgRevert.mes = originalText;
                                getST().chatMetadata.tainted = true;
                                if (typeof syncMesToSwipe === 'function') {
                                    syncMesToSwipe(mesId);
                                }
                                safeUpdateMessageText(mesId, restoreMsgRevert);
                                getST().saveChat();
                            }
                            setButtonState(false);
                            clearActiveRun();
                        }, run?.snapshots, run?.passNames, makeRetryHandler(run));
                    }
                }, 500); // 500ms delay protects the final visual update
            } else {
                // If it wasn't intercepted but we are running in MESSAGE_RECEIVED skipHide logic
                clearActiveRun();
            }
        }

        // When generation starts, set up interception before any token arrives.
        st.eventSource.on(st.event_types.GENERATION_STARTED, (type, _opts, dryRun) => {
            lastGenerationType = type;
            if (dryRun) return;
            if (!extension_settings[extensionName].enabled) return;
            if (!extension_settings[extensionName].autorun) return;
            if (!extension_settings[extensionName].hide_until_last) return;
            if (!['normal', 'swipe', 'regenerate', 'impersonate', 'continue'].includes(type)) return;

            // Only bother if there are passes that will actually run
            const idx = presetManager.getActivePresetIndex();
            if (idx === -1) return;
            const enabledPasses = extension_settings[extensionName].presets[idx].passes.filter(p => p.enabled);
            if (enabledPasses.length === 0) return;

            if (type === 'normal' || type === 'impersonate') {
                setActiveRun(createRunSnapshot({ chatId: getST().chatId }));
            }
            if (type === 'swipe' || type === 'regenerate' || type === 'continue') {
                // Capture the concrete message and active swipe before ST mutates it.
                const st2 = getST();
                const mesId = st2.chat.length - 1;
                const message = mesId >= 0 ? st2.chat[mesId] : null;
                const mesTextEl = message ? document.querySelector(`#chat .mes[mesid="${mesId}"] .mes_text`) : null;
                if (message && !message.is_user) {
                    setActiveRun(createRunSnapshot({ chatId: st2.chatId, messageId: mesId, message }));
                    if (mesTextEl) {
                        attachStreamIntercept(mesTextEl, type === 'continue');
                        logDebug(`Recast: [GENERATION_STARTED] stream intercepted on ${type} mesid=${mesId}.`);
                    }
                }
            } else {
                // New message: MutationObserver will catch it the instant the DOM node appears
                hideNextAiMessage = true;
                logDebug('Recast: set hideNextAiMessage=true for upcoming new AI message.');
            }
        });

        // MESSAGE_RECEIVED EVENT
        st.eventSource.on(st.event_types.MESSAGE_RECEIVED, async (mesId) => {
            // Compatibility module checks if this should run or not.
            if (shouldYieldToOtherExtensions(extension_settings[extensionName].compatibility_mode)) {
                logDebug('Recast: ignoring MESSAGE_RECEIVED because a compatible extension is running.');
                return;
            }

            await triggerPipelineOnMessage(mesId);
        });

        // If generation is stopped/aborted, clean up the intercept and restore the raw content.
        st.eventSource.on(st.event_types.GENERATION_STOPPED, () => {
            const run = getActiveRun();
            run?.controller.abort();
            hideNextAiMessage = false;
            if (streamInterceptObserver) {
                streamInterceptObserver.disconnect();
                streamInterceptObserver = null;
            }
            if (run && run.phase !== "review" && run.phase !== "done") {
                restoreRun(run, "generation stopped");
            }
        });

        // Init compatibility listeners if mode is on, providing a callback to re-arm the hide flag
        if (extension_settings[extensionName].compatibility_mode) { // Makes sure Compatibility won't be touched unless the user enables it
            initCompatibilityListeners(() => {
                if (extension_settings[extensionName].enabled && extension_settings[extensionName].autorun && extension_settings[extensionName].compatibility_mode) {
                    logDebug(`Recast: Stepped Thinking released mutex.`);
                    skipGenTypecheck = true
                }
            });
        }
    }
});
