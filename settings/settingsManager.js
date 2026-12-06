import { extension_settings } from "../../../../extensions.js";
import { saveSettingsDebounced } from "../../../../../script.js";
import { defaultPresets } from "./defaultPresets.js";
import { presetManager } from "../ui/presetManager.js";
import { extensionName } from "../index.js";

export const defaultSettings = {
    enabled: true,
    autorun: true, // Runs on gen
    inject: true, // Should edit messages with new content
    replace_inline: false, // AKA Disable Diff Viewer
    hide_until_last: true, // Skips all message edit and hides the message until pipeline is about to end
    stream_pipeline: true, // Streaming, has to have default sillystreaming enabled too
    debug_mode: false,
    disable_editable_diff: true, // Disables the edit field in the diff viewer
    legacy_api: false, // Swaps profiles and waits for them before doing the request, useful for fixing some issues with root ST code
    compatibility_mode: false, // Enables compatibility fixes for other extensions
    regex_on_output: true, // Applies ST regex scripts to the pass input text and the pipeline output (assistant placement, depth 0)
    regex_on_context: true, // Applies ST regex scripts to each context message individually (per-message depth and placement)
    scene_context_as_roles: false,
    min_chars: 60, // Skips if there's not enough characters. Useful for preventing rejections or shortcomings from triggering pipeline
    // Output cap for structured-prefill requests. 0 (default) = no max_tokens is sent and the
    // provider applies its own (large) default — thinking models spend tokens on reasoning
    // BEFORE the JSON envelope, so a guessed limit truncates the reply (finish_reason=length).
    // Set a value only to override a gateway whose own cap is too small.
    structured_max_tokens: 0,

    presets: defaultPresets,
    active_preset: "Default Preset"
};

// [elementId, settingsKey, kind] — kind "int" parses the input value, anything else is a checkbox.
const SETTINGS_BINDINGS = [
    ["recast_enabled", "enabled"],
    ["recast_autorun", "autorun"],
    ["recast_inject", "inject"],
    ["recast_replace_inline", "replace_inline"],
    ["recast_hide_until_last", "hide_until_last"],
    ["recast_stream_pipeline", "stream_pipeline"],
    ["recast_debug_mode", "debug_mode"],
    ["recast_disable_editable_diff", "disable_editable_diff"],
    ["recast_regex_on_output", "regex_on_output"],
    ["recast_regex_on_context", "regex_on_context"],
    ["recast_legacy_api", "legacy_api"],
    ["recast_compatibility", "compatibility_mode"],
    ["recast_scene_context_as_roles", "scene_context_as_roles"],
    ["recast_min_chars", "min_chars", "int"],
    ["recast_structured_max_tokens", "structured_max_tokens", "int"],
];

export function initSettingsListeners() {
    for (const [id, , kind] of SETTINGS_BINDINGS) {
        $(`#${id}`).on(kind === "int" ? "input change" : "change", saveSettings);
    }

    // Compatibility warn
    $("#recast_compatibility").on("change", function() {
        if (typeof toastr !== "undefined") {
            toastr.info("Please reload the page for compatibility mode changes to take full effect.", "Recast Note", { timeOut: 10000 });
        }
    });
}

export async function loadSettings() {
    // Merge defaults per the ST docs pattern: existing keys are preserved, missing keys get
    // defaults. structuredClone also detaches the shared reference to the module-level
    // defaultPresets (docs recommend structuredClone(defaultSettings) + lodash.merge).
    extension_settings[extensionName] = Object.assign(structuredClone(defaultSettings), extension_settings[extensionName] || {});
    delete extension_settings[extensionName].apply_regex_prompts; // removed setting (its prompt-level regex double-applied per-message rules)

    const settings = extension_settings[extensionName];
    for (const [id, key, kind] of SETTINGS_BINDINGS) {
        if (kind === "int") $(`#${id}`).val(settings[key] ?? 0);
        else $(`#${id}`).prop("checked", settings[key]);
    }

    presetManager.populatePresetDropdown();
    presetManager.loadActivePreset();
}

export function saveSettings() {
    const settings = extension_settings[extensionName];
    for (const [id, key, kind] of SETTINGS_BINDINGS) {
        settings[key] = kind === "int"
            ? parseInt($(`#${id}`).val(), 10) || 0
            : $(`#${id}`).prop("checked");
    }

    presetManager.saveActivePreset();
    saveSettingsDebounced();
}
