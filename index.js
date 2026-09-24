// IMPORTS
import { extension_settings, getContext } from "../../../extensions.js";
import { saveSettingsDebounced, updateMessageBlock, messageFormatting, scrollChatToBottom, setSendButtonState, isStreamingEnabled as isSTStreamingEnabled, showSwipeButtons, substituteParams, syncMesToSwipe } from "../../../../script.js";
import { power_user } from "../../../power-user.js"
import { applyStreamFadeIn } from "../../../util/stream-fadein.js";
import { getWorldInfoPrompt } from "../../../world-info.js";
import { macros as macroSystem } from "../../../macros/macro-system.js";
import { getRegexedString, regex_placement } from "../../regex/engine.js";
import { Popup } from "../../../popup.js";
// Settings
import { loadSettings, saveSettings, defaultSettings, initSettingsListeners } from "./settings/settingsManager.js";
export { loadSettings, saveSettings, defaultSettings };

// Self Util
import { showDiffModal, initDiffViewer, requestDiffRetry } from "./util/diffViewer.js";
import { swapProfile } from "./util/profileSwapper.js";
import { presetManager } from "./ui/presetManager.js";
import { buildPrefillSchema, unwrapFinal, unwrapPartial, auditEnforcement, auditEnvelopeParts, findEnvelopeParts, stripEnforcedPrefix, sourceSupportsStructured, isTruncatedResponse, selfTest as structuredPrefillSelfTest } from "./util/structuredPrefill.js";
import { applyContextRegex, selfTest as contextRegexSelfTest } from "./util/contextRegex.js";
import { isUserAtBottom, pinChatScroll } from "./util/chatScroll.js";
import { tr, trFormat } from "./util/i18n.js";
// Compatibility Extensions
import { initCompatibilityListeners, shouldSkipStreamIntercept, shouldIgnoreMessageReceived } from "./util/compatibility.js";
// UI
import { pipelineBar } from "./ui/pipelineBar.js";
import { initLongPress } from "./util/longPress.js";
import { openContextMenu } from "./ui/contextMenu.js";
// Slash Commands
import { initSlashCommands } from "./util/slashCommands.js";

// Setup
export const extensionName = "Recast";
const extensionFolderPath = `scripts/extensions/third-party/recast-post-processing`;

// Starting variables
const recentProcessedMessages = new Set(); // Per message cooldown. Making sure other extensions won't trigger the pipeline twice. Yeah I know...
let isProcessing = false;
let currentMessageId = null;
// Set by GENERATION_STARTED so the MutationObserver can hide the incoming AI message block before streaming
let hideNextAiMessage = false;
let skipGenTypecheck = false;
// Intercept observer that blanks streaming tokens into .mes_text while the pipeline is pending
let streamInterceptObserver = null;
let isResettingStream = false;
let isPipelineCancelled = false;
let lastGenerationType = null;
// Epoch guard: the chat this pipeline run belongs to (getContext().chatId).
// ST swaps the chat contents IN PLACE on chat load (getChat uses chat.splice), so we
// key on chatId, not on the array reference. When the user switches chats mid-run we
// must stop writing — otherwise the pipeline would edit/save a *different* chat.
let pipelineChatId = null;

// A generation/pipeline transaction is ephemeral extension state. It is never
// persisted in chat metadata; it only protects one async run from cancellation,
// chat switches, and stale Review Changes callbacks.
let activeRun = null;
let nextRunId = 0;

function cloneValue(value) {
    if (value === undefined) return undefined;
    try {
        return structuredClone(value);
    } catch {
        return value;
    }
}

function isRunCurrent(run) {
    return !!run && activeRun === run && run.chatId === getST().chatId;
}

function captureMessageSnapshot(message, messageId) {
    if (!message) return null;
    const swipeId = typeof message.swipe_id === "number" ? message.swipe_id : null;
    return {
        messageId,
        mes: message.mes ?? "",
        swipeId,
        swipeText: swipeId !== null && Array.isArray(message.swipes) ? message.swipes[swipeId] : undefined,
        swipeInfo: swipeId !== null && Array.isArray(message.swipe_info) ? cloneValue(message.swipe_info[swipeId]) : undefined,
        swipes: cloneValue(message.swipes),
        swipeInfoList: cloneValue(message.swipe_info),
        extra: cloneValue(message.extra),
    };
}

function createRunSnapshot({ chatId, messageId = null, type, message = null, domHtml = "" }) {
    return {
        runId: ++nextRunId,
        chatId,
        messageId,
        type,
        phase: "generation",
        cancelRequested: false,
        restored: false,
        messageExistedBeforeRun: !!message,
        original: captureMessageSnapshot(message, messageId),
        domHtml,
        originalText: message?.mes ?? "",
        originalFullText: message?.mes ?? "",
        lastSuccessfulText: message?.mes ?? "",
        completedPasses: [],
        passSnapshots: message ? [message.mes ?? ""] : [],
    };
}

function getRunMessage(run) {
    if (!isRunCurrent(run) || run.messageId === null) return null;
    return getST().chat[run.messageId] ?? null;
}

function syncRestoredMessage(run, text, reason) {
    if (!isRunCurrent(run) || run.messageId === null) return false;
    const message = getRunMessage(run);
    if (!message) return false;

    message.mes = text ?? "";
    if (run.original?.swipeId !== null && run.original?.swipeId !== undefined) {
        message.swipe_id = run.original.swipeId;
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

function restoreRun(run, reason, { useCheckpoint = true } = {}) {
    if (!isRunCurrent(run) || run.restored) return false;
    run.restored = true;
    run.phase = "restoring";
    const restoreText = useCheckpoint ? run.lastSuccessfulText : run.originalFullText;
    const restored = syncRestoredMessage(run, restoreText, reason);
    if (restored) getST().saveChat();
    return restored;
}

// Pass utility and macro
const PassResults = {};
// Per-pipeline World Info scan cache: one full WI scan per pipeline run, not per pass.
let _wiCache = null;
let OriginalResult = "";
let LatestResult = "";
let _passSnapshots = [];
let _passNames = [];

// Track which macros we registered so we can refresh cleanly
let _registeredRecastMacros = new Set();

// Base functions
// Utility to get ST variables
function getST() {
    return getContext();
}

// Epoch guard helpers. Note: two chats with chatId === undefined are indistinguishable,
// but that only happens for unsaved/unnamed chats — practically unreachable mid-pipeline.
function isChatSwitched() {
    return pipelineChatId !== null && getST().chatId !== pipelineChatId;
}

// Message lookup that refuses to touch a chat other than the one the pipeline started in.
function getPipelineMsg(mesId) {
    if (isChatSwitched()) {
        console.warn("Recast: chat switched during pipeline — skipping write to avoid corrupting another chat.");
        return null;
    }
    return getST().chat[mesId];
}

// Debug function ofc
export function logDebug(...args) {
    if (extension_settings[extensionName].debug_mode) {
        console.log("[Recast Debug]", ...args);
    }
}

// CONNECTION PROFILE MANAGER STUFF
function getErrorStatusCode(error) {
    return error?.response?.status
        ?? error?.status
        ?? error?.error?.status
        ?? error?.cause?.status
        ?? error?.cause?.response?.status
        ?? null;
}

function shouldRetryRequest(error) {
    const StatusCode = getErrorStatusCode(error);
    return StatusCode === 400 || StatusCode === 401 || StatusCode === 403;
}

function isConnectionManagerActive(st) {
    return !st?.extensionSettings?.disabledExtensions?.includes('connection-manager')
        && !!st?.extensionSettings?.connectionManager;
}

function getConnectionProfiles(st) {
    if (!isConnectionManagerActive(st)) {
        return [];
    }
    return st.extensionSettings.connectionManager.profiles || [];
}

function hasConnectionProfile(st, profileId) {
    if (!profileId) return true;
    const Profiles = getConnectionProfiles(st);
    return Profiles.some(p => p.id === profileId);
}

function parse_reasoning(text, profile_id) { // thanks qvink
    let ctx = getST();
    
    if (typeof ctx.parseReasoningFromString !== 'function' || typeof ctx.getReasoningTemplateByName !== 'function') {
        return text;
    }

    const Profiles = getConnectionProfiles(ctx);
    let profile_data = Profiles.find(p => p.id === profile_id);
    if (!profile_data) return text;

    let template_name = profile_data["reasoning-template"];
    if (!template_name) {
        logDebug("No reasoning template specified in profile");
        return text;
    }

    let template = ctx.getReasoningTemplateByName(template_name);
    if (!template) return text;

    let parsed = ctx.parseReasoningFromString(text, {}, template);
    if (!parsed?.reasoning) return text;  // no reasoning

    logDebug("Parsed reasoning: ", parsed);
    return parsed.content || text;
}

function getProfileNameById(st, profileId) {
    if (!profileId) return null;
    const Profiles = getConnectionProfiles(st);
    const profile = Profiles.find(p => p.id === profileId);
    return profile ? profile.name : null;
}

function resolveConnectionProfile(st, preferredProfileId = "") {
    const SelectedProfile = st?.extensionSettings?.connectionManager?.selectedProfile || "";

    if (!isConnectionManagerActive(st)) {
        return "";
    }

    if (preferredProfileId && hasConnectionProfile(st, preferredProfileId)) {
        return preferredProfileId;
    }

    if (preferredProfileId && !hasConnectionProfile(st, preferredProfileId)) {
        logDebug(`Requested profile '${preferredProfileId}' not found. Falling back to current profile.`);
    }

    if (SelectedProfile && hasConnectionProfile(st, SelectedProfile)) {
        return SelectedProfile;
    }

    return "";
}

function getNestedErrorMessages(error) {
    const messages = [];
    const seen = new Set();
    let current = error;

    while (current && !seen.has(current) && messages.length < 5) {
        seen.add(current);
        const message = current?.message || current?.error?.message;
        if (message && !messages.includes(String(message))) {
            messages.push(String(message));
        }
        current = current?.cause || current?.error?.cause || null;
    }

    return messages;
}

function showErrorToast(passName, error) {
    if (typeof toastr !== 'undefined' && toastr.error) {
        const nestedMessages = getNestedErrorMessages(error);
        let errorMsg = nestedMessages.join(" → ") || error?.message || String(error);
        const statusCode = getErrorStatusCode(error) ?? getErrorStatusCode(error?.cause);

        // If it's an object with nothing useful, try to stringify it without exposing secrets.
        if (errorMsg === "[object Object]") {
            try {
                errorMsg = JSON.stringify(error);
            } catch (e) {
                errorMsg = "Unknown object error";
            }
        }

        // Sometimes API errors have detailed objects inside.
        if (error?.response?.data) {
            try {
                errorMsg += "\nDetails: " + JSON.stringify(error.response.data);
            } catch (e) {}
        } else if (error?.error?.message && !errorMsg.includes(String(error.error.message))) {
            errorMsg += "\nDetails: " + error.error.message;
        }

        if (statusCode !== null && statusCode !== undefined) {
            errorMsg = `HTTP ${statusCode}: ${errorMsg}`;
        }

        toastr.error(trFormat(`Check your Connection Profile. Error in pass "{pass}": {msg}`, "recast.toast.checkProfile", { pass: passName, msg: errorMsg }), tr("Recast Error", "recast.toast.titleError"), { timeOut: 12000 });
    }
}

// CORE Silly
// setButtonState AKA block all generations. If there's any other better way to do this please tell me... It has to yield other extensions like qvink and vectorization.
function setButtonState(state) { // False unlocks, true locks it
    if (typeof setSendButtonState === 'function') {
        setSendButtonState(state);
    }

    if (!state) {
        showSwipeButtons() // Oh my god wolf is godsend
    }
}

// Makes sure to update the message in chat. Had a lot of trouble in the past with this so there may be a bit too much stuff
function safeUpdateMessageText(mesId, msg) {
    // Central epoch guard: never render into a chat the pipeline doesn't own.
    // No-op when no pipeline is active (pipelineChatId === null).
    if (isChatSwitched()) {
        console.warn("Recast: chat switched during pipeline — skipping message render.");
        return;
    }

    // This update ends in MESSAGE_EDITED, which other extensions react to with their
    // own scrolls — pin the position so the user's place survives them. No-op when
    // the user is at the bottom.
    pinChatScroll();

    try {
        updateMessageBlock(mesId, msg);
    } catch (e) {
        console.warn("Recast: Non-fatal error in updateMessageBlock", e);
    }

    const mesEl = $(`#chat .mes[mesid="${mesId}"]`);
    if (mesEl.length > 0) {
        const mesTextEl = mesEl.find('.mes_text');
        if (mesTextEl.length > 0) {
            mesTextEl.empty();
            mesEl.find('.mes_edit_buttons').css('display', 'none');
            mesEl.find('.mes_buttons').css('display', '');
            mesTextEl.append(
                messageFormatting(
                    msg.mes,
                    msg.name,
                    msg.is_system,
                    msg.is_user,
                    mesId,
                    {},
                    false
                )
            );
        }
        
        const mesBiasEl = mesEl.find('.mes_bias');
        if (mesBiasEl.length > 0) {
            mesBiasEl.empty();
            if (msg.extra?.bias) {
                mesBiasEl.append(messageFormatting(msg.extra.bias, '', false, false, -1, {}, false));
            }
        }
    }
    
     //try {
    //    redisplayChat(); // Setup Here
    //} catch (e) {
    //    console.warn("Recast: Non-fatal error in redisplayChat", e);
    //}

    // This may fire extensions twice? Hopefully no one complains
    const st = getST();
    if (st.eventSource && st.event_types?.MESSAGE_EDITED) {
        try {
            st.eventSource.emit(st.event_types.MESSAGE_EDITED, mesId);
        } catch (e) {
            console.warn("Recast: Non-fatal error emitting MESSAGE_EDITED", e);
        }
    }
}

// PRESET stuff
function populateConnectionDropdown(selectElement, currentValue) {
    const st = getST();
    selectElement.empty();
    selectElement.append($("<option></option>").val("").text(tr("Same as Current", "recast.connection.sameAsCurrent")));
    
    // Check if connection profiles extension is active
    if (!st.extensionSettings.disabledExtensions.includes('connection-manager') && st.extensionSettings.connectionManager && st.extensionSettings.connectionManager.profiles) {
        const profiles = st.extensionSettings.connectionManager.profiles;
        profiles.forEach(p => {
            selectElement.append($("<option></option>").val(p.id).text(p.name));
        });
    }

    // Attempt to select the value if it exists
    if (currentValue) {
        selectElement.val(currentValue);
    } else {
        selectElement.val("");
    }
}

// Sanitize the structured-prefill "min chars after prefix" pass field.
function clampPrefillMinChars(value) {
    const num = parseInt(value, 10);
    if (!Number.isFinite(num)) return 80;
    return Math.min(10000, Math.max(1, num));
}

// Shows whether the connection profile selected for this pass can actually enforce
// json_schema regex patterns. "Same as Current" resolves to the currently selected profile.
function updateStructuredCompatWarning(item) {
    const warning = item.find(".pass-structured-compat-warning");
    if (warning.length === 0) return;

    if (item.find(".pass-prefill-mode").val() !== "structured") {
        warning.addClass("recast-structured-hidden").removeClass("recast-compat-bad recast-compat-unknown").text("");
        return;
    }

    const st = getST();
    const profileId = resolveConnectionProfile(st, item.find(".pass-connection").val() || "");
    const profile = getConnectionProfiles(st).find(p => p.id === profileId) || null;

    warning.removeClass("recast-structured-hidden");

    if (!profile) {
        warning.addClass("recast-compat-unknown").removeClass("recast-compat-bad");
        warning.text(tr("ℹ No connection profile resolves for this pass yet — structured prefill needs a Chat Completion profile whose source enforces json_schema patterns.", "recast.compat.noProfile"));
        return;
    }

    if (String(profile.mode ?? "").toLowerCase() !== "cc") {
        warning.addClass("recast-compat-bad").removeClass("recast-compat-unknown");
        warning.text(trFormat(`⚠ '{name}' is a Text Completion profile. Structured Prefill requires a Chat Completion profile; pick another profile or switch this pass prefill back to Message mode.`, "recast.compat.textCompletion", { name: profile.name }));
        return;
    }

    const compat = sourceSupportsStructured(profile.api, profile.model);

    if (compat === "unsupported") {
        warning.addClass("recast-compat-bad").removeClass("recast-compat-unknown");
        warning.text(trFormat(`⚠ '{name}' ({api}) does not enforce json_schema patterns — the structured prefill would be a no-op. Pick another profile or switch the prefill back to Message mode.`, "recast.compat.unsupported", { name: profile.name, api: profile.api }));
    } else if (compat === "envelope") {
        warning.addClass("recast-compat-unknown").removeClass("recast-compat-bad");
        warning.text(trFormat(`ℹ '{name}' will use a Gemini-compatible structured envelope (fixed prefix + continuation). The prefix is enforced by the schema enum; the result is audited after generation.`, "recast.compat.envelope", { name: profile.name }));
    } else if (compat === "unknown") {
        warning.addClass("recast-compat-unknown").removeClass("recast-compat-bad");
        warning.text(trFormat(`ℹ '{name}' is an OpenAI-compatible endpoint of unknown pattern enforcement — the result will be audited after generation.`, "recast.compat.unknown", { name: profile.name }));
    } else {
        warning.addClass("recast-structured-hidden").removeClass("recast-compat-bad recast-compat-unknown").text("");
    }
}

// PASS Setup
function addPassToUI(pass = null) {
    if (!pass) {
        pass = {
            id: "pass_" + Date.now(),
            name: "New Pass",
            enabled: true,
            contextLength: 3,
            prompt: "",
            prefill: "",
            prefillRole: "assistant",
            prefillMode: "message",
            prefillMinChars: 80,
            prefillStrip: true,
            connection: "",
            injectWorldInfo: false,
            includeCharCard: true,
            includeSceneContext: true
        };
    }
    
    const template = document.getElementById("recast_pass_template");
    const clone = template.content.cloneNode(true);
    const item = $(clone).find(".recast-pass-item");
    
    item.data("id", pass.id);
    item.find(".pass-name").val(pass.name);
    item.find(".pass-enabled").prop("checked", pass.enabled);
    item.find(".pass-context-length").val(pass.contextLength);
    item.find(".pass-prompt").val(pass.prompt);
    item.find(".pass-prefill").val(pass.prefill || "");
    item.find(".pass-prefill-role").val(pass.prefillRole || "assistant");
    item.find(".pass-prefill-mode").val(pass.prefillMode || "message");
    item.find(".pass-prefill-min-chars").val(clampPrefillMinChars(pass.prefillMinChars));
    item.find(".pass-prefill-strip").prop("checked", pass.prefillStrip !== false);

    const connectionSelect = item.find(".pass-connection");
    populateConnectionDropdown(connectionSelect, pass.connection);

    // Structured prefill mode toggles which controls are relevant for this pass.
    const refreshPrefillModeUI = function() {
        const isStructured = item.find(".pass-prefill-mode").val() === "structured";
        item.find(".pass-prefill-role").toggleClass("recast-structured-hidden", isStructured);
        item.find(".pass-prefill").attr("placeholder", isStructured
            ? tr("Structured prefill: the model is forced to start its reply with this text (JSON Schema pattern)...", "recast.pass.prefillStructuredPlaceholder")
            : tr("Optional prefill...", "recast.pass.prefillPlaceholder"));
        item.find(".pass-structured-options").toggleClass("recast-structured-hidden", !isStructured);
        updateStructuredCompatWarning(item);
    };
    item.find(".pass-prefill-mode").on("change", refreshPrefillModeUI);
    connectionSelect.on("change", refreshPrefillModeUI);
    refreshPrefillModeUI();

    item.find(".pass-inject-world-info").prop("checked", pass.injectWorldInfo || false);
    item.find(".pass-inject-wi-outlets").prop("checked", pass.injectWIOutlets || false);
    item.find(".pass-include-char-card").prop("checked", pass.includeCharCard !== undefined ? pass.includeCharCard : true);
    item.find(".pass-include-scene-context").prop("checked", pass.includeSceneContext !== undefined ? pass.includeSceneContext : true);

    item.find(".pass-menu-btn").on("click", function(e) {
        e.stopPropagation();
        const dropdown = $(this).siblings(".pass-menu-dropdown");
        $(".pass-menu-dropdown").not(dropdown).hide();
        dropdown.toggle();
    });

    item.find(".pass-menu-dropdown").on("click", function(e) {
        e.stopPropagation();
    });

    item.find(".pass-remove").on("click", async function(e) {
        e.stopPropagation();
        // Deleting a pass discards its config immediately — ask first (missed taps
        // on the tiny trash icon used to silently wipe pass settings).
        const passName = $(this).closest(".recast-pass-item").find(".pass-name").val() || "this pass";
        const confirmed = await Popup.show.confirm(`Remove pass "${passName}"?`, "This cannot be undone.");
        if (!confirmed) return;
        $(this).closest(".recast-pass-item").remove();
        saveSettings();
    });

    // Toggle details — the chevron button is a shortcut, but the whole header row
    // is clickable too (big target, friendly on touch). Clicks on inputs/buttons
    // keep their own actions; the ⋮ dropdown already stops propagation.
    const toggleDetails = function() {
        item.find(".recast-pass-details").toggle();
        item.find(".pass-toggle-details").toggleClass("fa-chevron-down fa-chevron-up");
    };

    item.find(".pass-toggle-details").on("click", function(e) {
        e.stopPropagation();
        toggleDetails();
    });

    item.find(".recast-pass-header").on("click", function(e) {
        if (e.target.closest("input, button, select, textarea")) return;
        toggleDetails();
    });
    
    item.find("input, select, textarea").on("change input", saveSettings);
    
    $("#recast_pass_list").append(item);
}


// MAIN
export async function runPass(pass, text, onChunk = null, mesId = null, run = null) {
    if (!pass.enabled) return { text, ok: true, changed: false, skipped: true };

    const st = getST();
    const charId = st.characterId;
    const char = st.characters[charId];

    const IncludeCharCard = pass.includeCharCard !== undefined ? pass.includeCharCard : true;
    const IncludeSceneContext = pass.includeSceneContext !== undefined ? pass.includeSceneContext : true;

    let systemPrompt = pass.prompt.trim();

    // Fetch WI if: injectWorldInfo is on, injectWIOutlets is on, OR the prompt explicitly contains {{outlet:...}} placeholders.
    // Allow any number of colons after "outlet:" so both {{outlet:name}} and {{outlet::name}} work.
    const OutletMatches = [...systemPrompt.matchAll(/\{\{outlet::*([^}]+)\}\}/g)].map(m => m[1]);
    const HasOutletPlaceholders = OutletMatches.length > 0;
    const NeedsWI = (pass.injectWorldInfo || pass.injectWIOutlets || HasOutletPlaceholders) && typeof getWorldInfoPrompt === 'function';
    logDebug(`Pass ${pass.name}: NeedsWI=${NeedsWI}, HasOutletPlaceholders=${HasOutletPlaceholders}, outlets found in prompt:`, OutletMatches);
    if (NeedsWI) {
        try {
            if (!_wiCache) {
                const chatStrings = st.chat.slice().reverse().map(msg => msg.mes);
                _wiCache = await getWorldInfoPrompt(chatStrings, 100000, true);
            }
            const wiResult = _wiCache;
            logDebug(`Pass ${pass.name}: WI result:`, wiResult);
            if (typeof wiResult === 'object' && wiResult !== null) {
                // Append worldInfoBefore/After only when injectWorldInfo is enabled
                if (pass.injectWorldInfo) {
                    const wiBefore = wiResult.worldInfoBefore || "";
                    const wiAfter = wiResult.worldInfoAfter || "";
                    const wiText = (wiBefore + "\n" + wiAfter).trim();
                    if (wiText.length > 0) {
                        systemPrompt += `\n\n<world_info>\n${wiText}\n</world_info>`;
                        logDebug(`Pass ${pass.name}: World Info injected.`);
                    }
                }

                // Replace {{outlet:name}} or {{outlet::name}} placeholders — always when present, or injectWIOutlets is on
                const outletEntries = wiResult.outletEntries || {};
                logDebug(`Pass ${pass.name}: Available outlet entries:`, Object.keys(outletEntries));
                const InjectedOutlets = new Set();
                if (pass.injectWIOutlets || HasOutletPlaceholders) {
                    for (const [outletName, contents] of Object.entries(outletEntries)) {
                        const outletText = Array.isArray(contents) ? contents.join("\n") : String(contents);
                        // Match both {{outlet:name}} and {{outlet::name}} (any number of colons)
                        const PlaceholderRegex = new RegExp(`\\{\\{outlet::*${outletName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\}\\}`, 'g');
                        if (PlaceholderRegex.test(systemPrompt)) {
                            systemPrompt = systemPrompt.replace(PlaceholderRegex, outletText);
                            InjectedOutlets.add(outletName);
                            logDebug(`Pass ${pass.name}: Outlet '${outletName}' replaced via placeholder.`);
                        }
                    }
                    // Warn about any remaining unresolved outlet placeholders
                    const Unresolved = [...systemPrompt.matchAll(/\{\{outlet::*([^}]+)\}\}/g)].map(m => m[1]);
                    if (Unresolved.length > 0) {
                        logDebug(`Pass ${pass.name}: Unresolved outlet placeholders (no matching WI outlet entry):`, Unresolved);
                    }
                }

                // When injectWIOutlets is on, auto-append any outlets that were NOT injected via a placeholder
                if (pass.injectWIOutlets) {
                    for (const [outletName, contents] of Object.entries(outletEntries)) {
                        if (InjectedOutlets.has(outletName)) continue;
                        const outletText = Array.isArray(contents) ? contents.join("\n") : String(contents);
                        systemPrompt += `\n\n<outlet name="${outletName}">\n${outletText}\n</outlet>`;
                        logDebug(`Pass ${pass.name}: Outlet '${outletName}' auto-appended to prompt.`);
                    }
                }
            }
        } catch (e) {
            console.error("Recast: Error fetching World Info for pass " + pass.name, e);
        }
    }

    // Build user message using XML-tagged sections for clear isolation between data types
    const UserParts = [];
    let prefillPrompt = pass.prefill || "";
    if (typeof prefillPrompt === 'string') {
        prefillPrompt = prefillPrompt.trim();
    }

    if (IncludeCharCard && char) {
        const CharCardLines = [
            char.name        ? `<name>${char.name}</name>`                                           : "",
            char.description ? `<description>${char.description}</description>`                     : "",
            char.personality ? `<personality>${char.personality}</personality>`                     : "",
            char.scenario    ? `<scenario>${char.scenario}</scenario>`                               : "",
            char.mes_example ? `<example_dialogue>\n${char.mes_example}\n</example_dialogue>`       : ""
        ].filter(Boolean).join("\n");
        if (CharCardLines.trim()) {
            UserParts.push(`<characters>\n${CharCardLines}\n</characters>`);
        }
    }

    // This needs to become a bit more fancy
    let ContextMessages = [];
    const SendAsRoles = extension_settings[extensionName].scene_context_as_roles;

    if (IncludeSceneContext && pass.contextLength > 0) {
        const CharName = char ? char.name : "Assistant";
        // Context = messages BEFORE the target message, so passes never see "the future".
        // For the last message this equals the previous behavior (slice(-(N+1), -1)).
        const targetId = mesId ?? st.chat.length - 1;
        const History = st.chat.slice(Math.max(0, targetId - pass.contextLength), targetId);
        if (History.length > 0) {
            // Per-message ST regex filtering: each history message is filtered with its own
            // depth (the transformed message is depth 0, the newest context message is 1)
            // and placement (user vs assistant), so depth- and role-scoped scripts behave
            // here exactly as they do during a normal generation.
            const RegexedHistory = applyContextRegex(History, {
                getRegexedString,
                regex_placement,
                enabled: extension_settings[extensionName].regex_on_context !== false,
                characterOverride: char?.name,
            });
            if (SendAsRoles) {
                for (let i = 0; i < History.length; i++) {
                    const msg = History[i];
                    const isUser = msg.is_user === true || msg.is_user === 'true';
                    const isSystem = msg.is_system === true || msg.is_system === 'true';
                    let role = 'assistant';
                    if (isUser) role = 'user';
                    if (isSystem) role = 'system';

                    // No "Name:" prefix — the role field already separates the messages, and
                    // a prefix shifts the start of the text so scripts anchored to the
                    // beginning of an assistant reply would never match the context.
                    ContextMessages.push({
                        role: role,
                        content: RegexedHistory[i]
                    });
                }
            } else {
                // Blob mode has no role field, so keep the names — but regex BEFORE gluing
                // them on, so scripts see each message the way ST would present it.
                const SceneContext = History.map((m, i) => `${m.name}: ${RegexedHistory[i]}`).join("\n");
                UserParts.push(`<scene_context>\n${SceneContext}\n</scene_context>`);
            }
        }
    }

    let userPrompt = UserParts.join("\n\n");

    // Substitute ST {{macros}} for both prompts (matches normal generation behavior)
    try {
        systemPrompt = substituteParams(systemPrompt, { name2Override: char?.name });
        userPrompt = substituteParams(userPrompt, { name2Override: char?.name });
        if (prefillPrompt) prefillPrompt = substituteParams(prefillPrompt, { name2Override: char?.name });
        logDebug(`Pass ${pass.name}: substituteParams applied to system+user prompts.`);
    } catch (e) {
        console.warn("Recast: Error substituting macros via substituteParams for pass " + pass.name, e);
    }

    // Apply Regex to the raw message text before injecting it. Gated by the output
    // switch; depth 0 is the slot the transformed text occupies, so scripts restricted
    // to deeper messages are skipped exactly like in a normal generation.
    let regexedText = text;
    if (extension_settings[extensionName].regex_on_output !== false) {
        try {
            if (typeof getRegexedString === "function") {
                regexedText = getRegexedString(text, regex_placement.AI_OUTPUT, { isPrompt: true, depth: 0, characterOverride: char?.name });
            }
        } catch (e) {
            console.warn("Recast: Error applying regex to raw text for pass " + pass.name, e);
        }
    }

    // Inject the fully processed text at the end of userPrompt
    if (userPrompt) {
        userPrompt += `\n\n<text_to_transform>\n${regexedText}\n</text_to_transform>`;
    } else {
        userPrompt = `<text_to_transform>\n${regexedText}\n</text_to_transform>`;
    }
    
    // trim prefill after macros and regex to ensure empty prefill is actually empty
    if (prefillPrompt) prefillPrompt = prefillPrompt.trim();

    // Structured prefill: enforce the processed prefill via json_schema structured outputs
    // instead of injecting it as a prompt message. Empty prefill → no-op, exactly like classic.
    const isStructuredPrefill = pass.prefillMode === "structured" && !!prefillPrompt;
    let structuredSchema = null;
    if (isStructuredPrefill) {
        structuredSchema = buildPrefillSchema(prefillPrompt, { minCharsAfterPrefix: clampPrefillMinChars(pass.prefillMinChars) });
        logDebug(`Pass ${pass.name}: structured prefill pattern (${structuredSchema.pattern.length} chars):`, structuredSchema.pattern);
    }

    try {
        logDebug(`Running pass ${pass.name}...`);
        logDebug("User prompt:", userPrompt);
        logDebug(`Pass ${pass.name}: userPromptChars=${userPrompt.length}, hasTextToTransform=${userPrompt.includes("<text_to_transform>")}`);

        const ConnectionProfile = resolveConnectionProfile(st, pass.connection || "");
        const TargetProfileName = getProfileNameById(st, ConnectionProfile);
        const OriginalProfileName = st.extensionSettings?.connectionManager?.selectedProfileName || getProfileNameById(st, resolveConnectionProfile(st, ""));
        // Function scope: requestPass() reads the profile's max_tokens for structured requests.
        const RequestProfile = getConnectionProfiles(st).find(p => p.id === ConnectionProfile) || null;

        if (isStructuredPrefill) {
            // Fail fast (no silent profile fallback): if the profile this pass actually uses
            // maps json_schema to a prompt hack, the pattern would never be enforced.
            if (!RequestProfile) {
                throw new Error(
                    trFormat(`Connection profile '{profile}' could not be resolved. ` +
                        `Structured Prefill requires a selected Chat Completion profile.`, "recast.structured.profileNotResolved", { profile: TargetProfileName || ConnectionProfile || "same as current" })
                );
            }
            if (String(RequestProfile.mode ?? "").toLowerCase() !== "cc") {
                throw new Error(
                    trFormat(`Connection profile '{profile}' is a Text Completion profile. ` +
                        `Structured Prefill requires a Chat Completion profile.`, "recast.structured.textCompletionProfile", { profile: RequestProfile.name || ConnectionProfile })
                );
            }
            const structuredCapability = sourceSupportsStructured(RequestProfile.api, RequestProfile.model);
            if (structuredCapability === "unsupported") {
                throw new Error(
                    trFormat(`Connection profile '{profile}' ({api}) ` +
                        `does not enforce json_schema structured outputs. Select a compatible profile or switch this pass prefill back to Message mode.`, "recast.structured.unsupportedSource", { profile: RequestProfile?.name || TargetProfileName || ConnectionProfile, api: RequestProfile?.api || "unknown source" })
                );
            }
            // Native Gemini response schemas do not accept arbitrary regex patterns. Use a
            // portable enum prefix + continuation envelope instead; the response is joined
            // back into the normal pass text by unwrapFinal().
            if (structuredCapability === "envelope") {
                structuredSchema = buildPrefillSchema(prefillPrompt, {
                    minCharsAfterPrefix: clampPrefillMinChars(pass.prefillMinChars),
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
            } else if (/claude/i.test(String(RequestProfile?.model ?? ""))) {
                structuredSchema = buildPrefillSchema(prefillPrompt, {
                    minCharsAfterPrefix: clampPrefillMinChars(pass.prefillMinChars),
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

        if (ContextMessages.length > 0) {
            messages.push(...ContextMessages);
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
            const profileTokens = Number(RequestProfile?.["max_tokens"]);
            const settingTokens = Number(extension_settings[extensionName].structured_max_tokens);
            if (Number.isFinite(profileTokens) && profileTokens > 0) {
                structuredTokensBudget = Math.trunc(profileTokens);
            } else if (Number.isFinite(settingTokens) && settingTokens > 0) {
                structuredTokensBudget = Math.trunc(settingTokens);
            }
        }

        function truncatedStructuredError() {
            const hint = structuredTokensBudget
                ? trFormat(`Current budget: max_tokens={budget} — raise "Structured Prefill Max Tokens" in the extension settings (0 = no limit).`, "recast.structured.truncatedBudgetHint", { budget: structuredTokensBudget })
                : tr(`No max_tokens was sent, so the gateway's own cap was hit — set "Structured Prefill Max Tokens" to a value above it.`, "recast.structured.truncatedNoBudgetHint");
            return new Error(
                trFormat(`Structured prefill: the response was cut off by the output token limit (finish_reason={reason}) ` +
                    `before the structured reply was complete. {hint}`, "recast.structured.truncated", { reason: "length", hint })
            );
        }

        async function requestPass(connectionProfileId, streamMode) {
            if (extension_settings[extensionName].legacy_api) {
                if (TargetProfileName && TargetProfileName !== OriginalProfileName) {
                    const swapSuccess = await swapProfile(TargetProfileName, OriginalProfileName);
                    if (swapSuccess) {
                        swappedProfile = true;
                    }
                }
            }

            if (!st.ConnectionManagerRequestService || !st.ConnectionManagerRequestService.sendRequest) {
                throw new Error("ConnectionManagerRequestService.sendRequest is unavailable.");
            }

            logDebug(`Pass ${pass.name}: sendRequest profile='${connectionProfileId || "<same-as-current>"}', stream=${streamMode}`);

            // The 5th argument merges straight into the request payload, so json_schema rides
            // along this pass's own request regardless of which connection profile it targets.
            // In classic mode it stays an empty object → payload identical to before.
            const createGenerator = await st.ConnectionManagerRequestService.sendRequest(
                connectionProfileId,
                messages,
                isStructuredPrefill ? (structuredTokensBudget ?? undefined) : undefined,
                { stream: streamMode, extractData: !isStructuredPrefill },
                isStructuredPrefill && structuredSchema ? { json_schema: structuredSchema.json_schema } : {}
            );

            if (typeof createGenerator === 'function') {
                const generator = createGenerator();
                let streamResult = "";
                for await (const chunk of generator) {
                    if (isPipelineCancelled) {
                        logDebug(`Pass ${pass.name}: stream aborted by isPipelineCancelled.`);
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
                if (isStructuredPrefill && isTruncatedResponse(streamResult)) {
                    throw truncatedStructuredError();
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
            result = await requestPass(ConnectionProfile, isPipelineStreamingEnabled);
        } catch (firstError) {
            const fallbackProfile = resolveConnectionProfile(st, "");
            // Structured prefill never silently re-routes to another profile: the constraint is
            // tied to the profile it was configured for, and a fallback profile either rejects
            // the schema again or drops the enforcement entirely. Surface the error instead.
            const retryWithFallbackProfile = shouldRetryRequest(firstError) && fallbackProfile !== ConnectionProfile && !isStructuredPrefill;
            const retryWithoutStreaming = isPipelineStreamingEnabled; // fixing undefined variable

            if (retryWithFallbackProfile || retryWithoutStreaming) {
                const RetryProfile = retryWithFallbackProfile ? fallbackProfile : ConnectionProfile;
                const RetryStream = retryWithoutStreaming ? false : isPipelineStreamingEnabled;
                logDebug(
                    `Pass ${pass.name}: first request failed (status=${getErrorStatusCode(firstError) ?? "unknown"}). ` +
                    `Retrying with profile='${RetryProfile || "<same-as-current>"}', stream=${RetryStream}`
                );
                result = await requestPass(RetryProfile, RetryStream);
            } else {
                throw firstError;
            }
        } finally {
            if (swappedProfile && OriginalProfileName) {
                await swapProfile(OriginalProfileName, TargetProfileName);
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
            // whitespace Gemini models prepend to the response field. The old code applied
            // the provider-oriented pattern directly to the joined text, so a compliant
            // Gemini reply with a leading "\n" failed the audit and killed the pass.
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

        result = parse_reasoning(result, ConnectionProfile);
        logDebug("Pass result:", result);
        return { text: result || text, ok: true, changed: !!result && result !== text };
    } catch (e) {
        console.error("Recast: Error in pass " + pass.name, e);
        showErrorToast(pass.name, e);
        return { text, ok: false, changed: false, error: e };
    }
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
    if (isProcessing) return { skipped: true, reason: 'busy' };
    if (!extension_settings[extensionName].enabled) return { skipped: true, reason: 'disabled' };

    const MinChars = extension_settings[extensionName].min_chars ?? 0;
    if (MinChars > 0 && originalText.trim().length < MinChars) {
        logDebug(`Skipping pipeline: text length ${originalText.trim().length} is below min_chars (${MinChars}).`);
        return { skipped: true, reason: 'min_chars' };
    }

    isProcessing = true;
    currentMessageId = messageId;
    isPipelineCancelled = false;
    pipelineChatId = getST().chatId;
    const pipelineMessage = messageId !== null && messageId !== undefined ? getST().chat[messageId] : null;
    const run = createRunSnapshot({
        chatId: pipelineChatId,
        messageId,
        type: lastGenerationType || "pipeline",
        message: pipelineMessage,
        domHtml: document.querySelector(`.mes[mesid="${messageId}"] .mes_text`)?.innerHTML || "",
    });
    run.originalText = originalText;
    run.originalFullText = typeof options.baselineText === "string" ? options.baselineText : prefixText + originalText;
    run.lastSuccessfulText = run.originalFullText;
    run.prefixText = prefixText;
    activeRun = run;
    OriginalResult = originalText;
    _wiCache = null; // Fresh WI scan per pipeline run
    for (const key of Object.keys(PassResults)) delete PassResults[key]; // drop stale pass outputs

    const useCustomPasses = Array.isArray(options.passes) && options.passes.length > 0;
    const idx = useCustomPasses ? -1 : presetManager.getActivePresetIndex();
    if (!useCustomPasses && idx === -1) {
        isProcessing = false;
        return { skipped: true, reason: 'no_preset' };
    }

    pipelineChatId = getST().chatId; // Epoch guard: remember which chat this run belongs to
    setButtonState(true); // Locks generation - I think?

    const preset = useCustomPasses ? null : extension_settings[extensionName].presets[idx];
    let currentText = originalText;
    // Snapshot[0] is the chain INPUT (step navigation walks from here) — for a
    // tail retry it deliberately differs from run.originalFullText (the baseline).
    _passSnapshots = [prefixText + originalText];

    const enabledPasses = useCustomPasses
        ? options.passes.map(p => ({ ...p, enabled: true }))
        : preset.passes.filter(p => p.enabled);
    run.passes = enabledPasses; // what a Retry of this run will re-run
    _passNames = enabledPasses.map(p => p.name);
    
    if (enabledPasses.length > 0) {
        pipelineBar.start(enabledPasses.length, currentText);

        if (!skipHide && extension_settings[extensionName].hide_until_last && currentMessageId !== null) {
            const mesEl = document.querySelector(`.mes[mesid="${currentMessageId}"]`);
            const mesTextEl = mesEl?.querySelector('.mes_text');
            if (mesTextEl) mesTextEl.innerHTML = '';
        }
    }

    //
    let completedPassesCount = 0;

    for (let i = 0; i < enabledPasses.length; i++) {
        if (isPipelineCancelled) {
            logDebug("Pipeline cancelled by user.");
            currentText = originalText;
            break;
        }
        
        const pass = enabledPasses[i];
        pipelineBar.updatePass(i, pass.name);
        
        const isLastPass = i === enabledPasses.length - 1;
        const hideUntilLast = extension_settings[extensionName].hide_until_last;
        const isPipelineStreamingEnabled = extension_settings[extensionName].stream_pipeline && isSTStreamingEnabled();

        const shouldStreamInline = isPipelineStreamingEnabled && (isLastPass || !hideUntilLast) && currentMessageId !== null;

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
            if (!isRunCurrent(run) || run.cancelRequested || run.restored) return;
            const msg = getPipelineMsg(currentMessageId);
            if (!msg) return;
            msg.mes = prefixText + latestStreamText;

            const mesEl = document.querySelector(`#chat .mes[mesid="${currentMessageId}"]`);
            const mesTextEl = mesEl?.querySelector('.mes_text');
            
            if (mesTextEl) {
                const formattedText = messageFormatting(
                    latestStreamText,
                    msg.name,
                    msg.is_system,
                    msg.is_user,
                    currentMessageId,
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
                updateMessageBlock(currentMessageId, msg);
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
            if (!isRunCurrent(run) || run.cancelRequested || run.restored) return;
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
        const RawPassResult = await runPass(pass, currentText, onChunk, currentMessageId, run);

        // Epoch guard: the user switched chats while the pass was running. Stop cleanly,
        // write nothing, and let the new chat be.
        if (isChatSwitched()) {
            cancelStreamRender();
            logDebug("Pipeline aborted: chat switched during pass execution.");
            setButtonState(false);
            isProcessing = false;
            pipelineChatId = null;
            pipelineBar.hide();
            return { skipped: true, reason: 'chat_switched' };
        }
        
        if (isPipelineCancelled || run.cancelRequested) {
            cancelStreamRender();
            logDebug("Pipeline cancelled during pass execution.");
            restoreRun(run, "pass cancellation");
            currentText = originalText;
            break;
        }

        if (!RawPassResult.ok) {
            cancelStreamRender();
            currentText = run.lastSuccessfulText.slice(prefixText.length);
            break;
        }

        // Run regex on result
        const RegexedResult = applySTRegex(RawPassResult.text);

        if (RegexedResult.trim().length === 0) {
            logDebug(`Pass ${pass.name}: result was empty after ST regex — keeping previous text.`);
        } else {
            currentText = RegexedResult;
        }

        const checkpointText = prefixText + currentText;
        run.lastSuccessfulText = checkpointText;
        run.completedPasses.push({ id: pass.id, name: pass.name, text: checkpointText });

        PassResults[pass.id] = currentText;
        completedPassesCount++;
        _passSnapshots.push(checkpointText);
        pipelineBar.finishPass(currentText);

        // Ensure final state of the pass is updated
        if (shouldStreamInline) {
            const msg = getPipelineMsg(currentMessageId);
            if (msg) {
                msg.mes = prefixText + currentText;
                
                if (onChunk && power_user && power_user.stream_fade_in) {
                    // Update DOM directly one last time to avoid abruptly overwriting the fade-in animation via updateMessageBlock
                    // Direct DOM write bypasses safeUpdateMessageText, so pin explicitly here.
                    pinChatScroll();
                    const mesEl = document.querySelector(`#chat .mes[mesid="${currentMessageId}"]`);
                    const mesTextEl = mesEl?.querySelector('.mes_text');
                    if (mesTextEl) {
                        const formattedText = messageFormatting(msg.mes, msg.name, msg.is_system, msg.is_user, currentMessageId, {}, false);
                        applyStreamFadeIn(mesTextEl, formattedText);
                    } else {
                        updateMessageBlock(currentMessageId, msg);
                    }
                } else {
                    safeUpdateMessageText(currentMessageId, msg);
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
    LatestResult = finalFullText;

    if (enabledPasses.length > 0) {
        pipelineBar.complete();
    }

    if (isPipelineCancelled || run.cancelRequested) {
        restoreRun(run, "pipeline cancellation");
        setButtonState(false);
        isProcessing = false;
        pipelineChatId = null;
        activeRun = null;
        return { skipped: true, reason: "cancelled" };
    }
    if (completedPassesCount === 0) {
        if (currentMessageId !== null) {
            const msg = getPipelineMsg(currentMessageId);
            if (msg) {
                msg.mes = originalFullText;
                safeUpdateMessageText(currentMessageId, msg);
            }
        }
        setButtonState(false);
        isProcessing = false;
        pipelineChatId = null;
        return { skipped: true, reason: 'zero_passes' };
    }
    
    // When skipHide is active, the caller (MESSAGE_RECEIVED) handles typewriter display and saving.
    if (skipHide) {
        // isProcessing is handled by the caller in this case
        return finalFullText;
    }

    if (extension_settings[extensionName].hide_until_last && currentMessageId !== null) {
        if (extension_settings[extensionName].replace_inline) {
            const msg = getPipelineMsg(currentMessageId);
            if (msg) {
                msg.mes = finalFullText;
                safeUpdateMessageText(currentMessageId, msg);
            }
        }
    }
    
    // Skip diff or not.
    if (extension_settings[extensionName].replace_inline) {
        acceptChanges(finalFullText);
    } else {
        // Restore original text so it's not showing the streamed result or blank behind the modal
        if (currentMessageId !== null) {
            const msg = getPipelineMsg(currentMessageId);
            if (msg) {
                msg.mes = originalFullText;
                safeUpdateMessageText(currentMessageId, msg);
            }
        }

        showDiffModal(originalFullText, finalFullText, (newText) => {
            if (!isRunCurrent(run)) return;
            acceptChanges(newText, run);
        }, () => {
            restoreRun(run, "review reject", { useCheckpoint: false });
            setButtonState(false);
            isProcessing = false;
            pipelineChatId = null;
            activeRun = null;
        }, _passSnapshots, _passNames, makeRetryHandler(run));
        run.phase = "review";
    }
    
    return finalFullText;
}

// OTHER

// Diff
function acceptChanges(newText, run = activeRun) {
    // Epoch guard: the diff modal may still be open after the user switched chats.
    if (!isRunCurrent(run)) {
        console.warn("Recast: refusing to accept changes — chat was switched during the pipeline.");
        setButtonState(false);
        isProcessing = false;
        pipelineChatId = null;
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
    isProcessing = false;
    pipelineChatId = null;
    activeRun = null;
}

// RETRY
// Re-runs the passes that produced the diff currently under review.
// scope "all" restarts the whole chain from the run's original input; a 1-based
// pass number restarts the tail from the snapshot recorded BEFORE that pass
// (baseline stays the message's own original, so Reject after a tail retry
// still restores the untouched message).
function makeRetryHandler(run) {
    return (scope) => {
        const abortRetry = (message) => {
            restoreRun(run, "review reject", { useCheckpoint: false });
            setButtonState(false);
            isProcessing = false;
            pipelineChatId = null;
            activeRun = null;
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
            const snapshot = _passSnapshots[scope - 1];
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
        // refuses to start while isProcessing is held), then hand off to a fresh run.
        setButtonState(false);
        isProcessing = false;
        pipelineChatId = null;
        activeRun = null;

        logDebug(`Retrying pipeline on message ${run.messageId}, scope: ${JSON.stringify(scope)}`);
        runPipeline(chainInput, run.messageId, false, prefix, { passes, baselineText });
    };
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
            const Result = getRegexedString(text, regex_placement.AI_OUTPUT, { depth: 0 });
            logDebug("ST regex applied:", Result);
            return Result ?? text;
        }
    } catch (e) {
        console.error("Recast: Error applying ST regex:", e);
    }
    return text;
}

// MACROS
// Register Recast macros with ST's macro engine.
// {{recast_latest}}        — full text output from the last completed pipeline run
// {{recast_<pass_id>}}     — output of a specific pass from the last pipeline run
export function refreshRecastMacros() {
    try {
        // Unregister previously registered macros to avoid stale pass IDs
        for (const key of _registeredRecastMacros) {
            try {
                macroSystem.registry.unregisterMacro(key);
            } catch {
                // Best-effort cleanup; registry may not contain the macro
            }
        }
        _registeredRecastMacros = new Set();

        // Always register latest output macro
        macroSystem.registry.registerMacro("recast_latest", {
            category: macroSystem.category?.MISC ?? "misc",
            description: "Full text output from the last completed Recast pipeline run.",
            handler: () => LatestResult || ""
        });
        _registeredRecastMacros.add("recast_latest");

        macroSystem.registry.registerMacro("recast_original", {
            category: macroSystem.category?.MISC ?? "misc",
            description: "The original LLM message before any Recast passes were applied.",
            handler: () => OriginalResult || ""
        });
        _registeredRecastMacros.add("recast_original");

        const idx = presetManager.getActivePresetIndex();
        if (idx === -1) {
            logDebug("No active preset found; registered only recast_latest.");
            return;
        }

        const Passes = extension_settings[extensionName].presets[idx]?.passes ?? [];
        for (const pass of Passes) {
            const key = `recast_${pass.id}`;
            macroSystem.registry.registerMacro(key, {
                category: macroSystem.category?.MISC ?? "misc",
                description: `Output of Recast pass '${pass.name || pass.id}' from the last pipeline run.`,
                handler: () => PassResults[pass.id] || ""
            });
            _registeredRecastMacros.add(key);
        }

        logDebug("Recast macros registered:", Array.from(_registeredRecastMacros));
    } catch (e) {
        console.warn("Recast: Failed to refresh Recast macros.", e);
    }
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
        isPipelineCancelled = true;
        if (activeRun) {
            activeRun.cancelRequested = true;
            activeRun.phase = "restoring";
            restoreRun(activeRun, "stop button");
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
        const isUser = mesEl.attr('is_user') === 'true';

        //if (isUser) {
       //     toastr.warning("Recast can only process AI messages.");
       //    return;
        //}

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
                if (isProcessing) {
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
        const passes = Array.isArray(activeRun?.passes) ? activeRun.passes : [];
        const tailCount = Math.min(passes.length, _passSnapshots.length - 1); // passes with an input snapshot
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
                            if (isProcessing) return; // Makes sure to not hide self
                            
                            // Compatibility module checks if this should run or not.
                            if (shouldSkipStreamIntercept(extension_settings[extensionName].compatibility_mode)) {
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
                    // fix allat
                    safeUpdateMessageText(mesId, msg);
                    setButtonState(false);
                }
                // Do NOT set isProcessing to false if we didn't start the pipeline or didn't own the lock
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
                            isProcessing = false;
                            pipelineChatId = null;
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
                        showDiffModal(originalText, result, (newText) => {
                            acceptChanges(newText);
                            isProcessing = false;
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
                            isProcessing = false;
                            pipelineChatId = null;
                        }, _passSnapshots, _passNames, makeRetryHandler(activeRun));
                    }
                }, 500); // 500ms delay protects the final visual update
            } else {
                // If it wasn't intercepted but we are running in MESSAGE_RECEIVED skipHide logic
                isProcessing = false;
                pipelineChatId = null;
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
            const EnabledPasses = extension_settings[extensionName].presets[idx].passes.filter(p => p.enabled);
            if (EnabledPasses.length === 0) return;

            const st2 = getST();
            if (type === 'normal' || type === 'impersonate') {
                activeRun = createRunSnapshot({ chatId: getST().chatId, type });
                pipelineChatId = getST().chatId;
            }
            if (type === 'swipe' || type === 'regenerate' || type === 'continue') {
                // Capture the concrete message and active swipe before ST mutates it.
                const mesId = st2.chat.length - 1;
                const message = mesId >= 0 ? st2.chat[mesId] : null;
                const mesEl = message ? document.querySelector(`#chat .mes[mesid="${mesId}"]`) : null;
                const mesTextEl = mesEl?.querySelector('.mes_text');
                if (message && !message.is_user) {
                    activeRun = createRunSnapshot({
                        chatId: st2.chatId,
                        messageId: mesId,
                        type,
                        message,
                        domHtml: mesTextEl?.innerHTML || "",
                    });
                    pipelineChatId = st2.chatId;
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
            if (shouldIgnoreMessageReceived(extension_settings[extensionName].compatibility_mode)) {
                logDebug('Recast: ignoring MESSAGE_RECEIVED because a compatible extension is running.');
                return;
            }

            await triggerPipelineOnMessage(mesId);
        });

        // If generation is stopped/aborted, clean up the intercept and restore the raw content.
        st.eventSource.on(st.event_types.GENERATION_STOPPED, () => {
            const run = activeRun;
            if (run) run.cancelRequested = true;
            isPipelineCancelled = true;
            if (run && run.phase === "generation") {
                restoreRun(run, "generation stopped");
            }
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

                    // Stepped Thinking might take a few milliseconds to put the actual message in
                    //setTimeout(() => {
                        //const st2 = getST();
                        //const mesId = st2.chat.length;
                        //logDebug(`Recast: Stepped Thinking released mutex. Triggering Pipeline on mesid=${mesId}.`);
                        //triggerPipelineOnMessage(mesId, true);
                    //}, 200);
                }
            });
        }
    }
});
