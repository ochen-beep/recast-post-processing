// ui/passEditor.js — the per-pass editor card in the settings panel: building the
// card from the template, wiring its controls, and the structured-prefill compat hint.
import { getContext } from "../../../../extensions.js";
import { Popup } from "../../../../popup.js";
import { tr, trFormat } from "../util/i18n.js";
import { sourceSupportsStructured } from "../util/structuredPrefill.js";
import { getConnectionProfiles, resolveConnectionProfile } from "../util/connection.js";
import { saveSettings } from "../settings/settingsManager.js";

// Sanitize the structured-prefill "min chars after prefix" pass field.
function clampPrefillMinChars(value) {
    const num = parseInt(value, 10);
    if (!Number.isFinite(num)) return 80;
    return Math.min(10000, Math.max(1, num));
}

function populateConnectionDropdown(selectElement, currentValue) {
    const st = getContext();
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

// Shows whether the connection profile selected for this pass can actually enforce
// json_schema regex patterns. "Same as Current" resolves to the currently selected profile.
function updateStructuredCompatWarning(item) {
    const warning = item.find(".pass-structured-compat-warning");
    if (warning.length === 0) return;

    if (item.find(".pass-prefill-mode").val() !== "structured") {
        warning.addClass("recast-structured-hidden").removeClass("recast-compat-bad recast-compat-unknown").text("");
        return;
    }

    const st = getContext();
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

export function addPassToUI(pass = null) {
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
    item.find(".pass-include-persona").prop("checked", pass.includePersona || false);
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
