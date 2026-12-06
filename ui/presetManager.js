/*
Rework of the preset system, pass all functions related to presets to presetManager, the saving disc function now shall automatically save to the currently selected preset.
The load button will not be the button to open a preset management page, offering option to add default presets back, new presets, rename, delete and reaarange them, the UI should be good looking, simple and blend well together, as compact as possible.
*/

import { extension_settings, getContext } from "../../../../extensions.js";
import { saveSettingsDebounced } from "../../../../../script.js";
import { defaultPresets } from "../settings/defaultPresets.js";
import { tr, trFormat } from "../util/i18n.js";

export const extensionName = "Recast";

// Provide dependencies from index.js
let addPassToUIFn = null;
let saveSettingsFn = null;
let refreshMacrosFn = null;
let refreshMacrosTimer = null;

// Preset names are user-controlled and interpolated into HTML below — always escape them.
function escapeHtml(str) {
    return String(str ?? "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;");
}

export const presetManager = {
    init: function(addPassFn, saveFn, refreshFn = null) {
        addPassToUIFn = addPassFn;
        saveSettingsFn = saveFn;
        refreshMacrosFn = typeof refreshFn === "function" ? refreshFn : null;

        // Save Button (Overrides current preset silently)
        $("#recast_save_preset").off("click").on("click", () => {
            this.saveActivePreset();
            toastr.success(trFormat(`Preset "{name}" saved.`, "recast.pm.saved", { name: extension_settings[extensionName].active_preset }));
        });

        // Load Button (Opens Manager Modal)
        $("#recast_load_preset").off("click").on("click", () => {
            this.openManagerModal();
        });

        // Dropdown selection
        $("#recast_preset_select").off("change").on("change", (e) => {
            extension_settings[extensionName].active_preset = $(e.target).val();
            this.loadActivePreset();
            if (refreshMacrosFn) refreshMacrosFn();
            saveSettingsDebounced();
        });

        // Setup modal events
        this.initModalEvents();
    },

    getActivePresetIndex: function() {
        if (!extension_settings[extensionName]?.presets) return -1;
        return extension_settings[extensionName].presets.findIndex(p => p.name === extension_settings[extensionName].active_preset);
    },

    // Debounced macro refresh: saveActivePreset runs on every keystroke in the pass
    // editor, but macro names only depend on pass id/name. Re-registering every macro
    // (with stack-trace detection inside ST's registry) per keystroke is wasted work.
    scheduleMacrosRefresh: function() {
        if (!refreshMacrosFn) return;
        clearTimeout(refreshMacrosTimer);
        refreshMacrosTimer = setTimeout(() => {
            refreshMacrosTimer = null;
            refreshMacrosFn();
        }, 300);
    },

    saveActivePreset: function() {
        const idx = this.getActivePresetIndex();
        if (idx === -1) return;
        
        const passes = [];
        $("#recast_pass_list .recast-pass-item").each(function() {
            passes.push({
                id: $(this).data("id"),
                name: $(this).find(".pass-name").val(),
                enabled: $(this).find(".pass-enabled").prop("checked"),
                contextLength: parseInt($(this).find(".pass-context-length").val(), 10),
                prompt: $(this).find(".pass-prompt").val(),
                prefill: $(this).find(".pass-prefill").val() || "",
                prefillRole: $(this).find(".pass-prefill-role").val() || "assistant",
                prefillMode: $(this).find(".pass-prefill-mode").val() || "message",
                prefillMinChars: parseInt($(this).find(".pass-prefill-min-chars").val(), 10) || 80,
                prefillStrip: $(this).find(".pass-prefill-strip").prop("checked") !== false,
                connection: $(this).find(".pass-connection").val(),
                injectWorldInfo: $(this).find(".pass-inject-world-info").prop("checked"),
                injectWIOutlets: $(this).find(".pass-inject-wi-outlets").prop("checked"),
                includeCharCard: $(this).find(".pass-include-char-card").prop("checked"),
                includePersona: $(this).find(".pass-include-persona").prop("checked"),
                includeSceneContext: $(this).find(".pass-include-scene-context").prop("checked")
            });
        });
        
        extension_settings[extensionName].presets[idx].passes = passes;
        this.scheduleMacrosRefresh();
        saveSettingsDebounced();
    },

    populatePresetDropdown: function() {
        const select = $("#recast_preset_select");
        select.empty();
        if (extension_settings[extensionName]?.presets) {
            extension_settings[extensionName].presets.forEach(p => {
                select.append($("<option></option>").val(p.name).text(p.name));
            });
        }
        select.val(extension_settings[extensionName].active_preset);
    },

    loadActivePreset: function() {
        const idx = this.getActivePresetIndex();
        if (idx === -1) return;
        
        const preset = extension_settings[extensionName].presets[idx];
        const list = $("#recast_pass_list");
        list.empty();
        
        if (preset && preset.passes && addPassToUIFn) {
            preset.passes.forEach(pass => {
                addPassToUIFn(pass);
            });
        }
        if (refreshMacrosFn) refreshMacrosFn();
    },

    // --- Modal Management ---

    initModalEvents: function() {
        // Intercept backdrop clicks at document capture phase (only when preset manager
        // is open), so they never reach diffViewer's fadeOut handler or ST's
        // drawer-close handler. Targets only the backdrop itself, not the modal.
        document.addEventListener("click", (e) => {
            if ($("#recast_preset_manager_modal").is(":visible") &&
                e.target === document.getElementById("recast_diff_backdrop")) {
                e.stopPropagation();
                e.stopImmediatePropagation();
            }
        }, true);

        // Stop clicks inside the modal from bubbling to ST's drawer-close handler.
        $("#recast_preset_manager_modal").on("click", (e) => {
            e.stopPropagation();
        });

        // Modal buttons
        $("#recast_preset_manager_close").on("click", () => {
            $("#recast_preset_manager_modal, #recast_diff_backdrop").hide();
            this.populatePresetDropdown();
            this.loadActivePreset();
        });

        $("#recast_pm_add").on("click", async () => {
            const st = getContext();
            const name = await st.Popup.show.input("Enter name for the new preset:", "");
            if (!name) return;

            if (extension_settings[extensionName].presets.find(p => p.name === name)) {
                toastr.warning(tr("Preset already exists!", "recast.pm.exists"));
                return;
            }

            extension_settings[extensionName].presets.push({ name: name, passes: [] });
            extension_settings[extensionName].active_preset = name;
            if (refreshMacrosFn) refreshMacrosFn();
            saveSettingsDebounced();
            this.renderManagerList();
        });

        $("#recast_pm_restore").on("click", async () => {
            const st = getContext();
            const confirm = await st.Popup.show.confirm(tr("Restore Default Presets", "recast.pm.restoreConfirmTitle"), tr("If a existing preset is named 'Default Preset' it will be overwritten. Proceed?", "recast.pm.restoreConfirm"));
            if (!confirm) return;

            defaultPresets.forEach(dp => {
                const existingIdx = extension_settings[extensionName].presets.findIndex(p => p.name === dp.name);
                if (existingIdx !== -1) {
                    extension_settings[extensionName].presets[existingIdx] = JSON.parse(JSON.stringify(dp));
                } else {
                    extension_settings[extensionName].presets.push(JSON.parse(JSON.stringify(dp)));
                }
            });
            
            if (refreshMacrosFn) refreshMacrosFn();
            saveSettingsDebounced();
            this.renderManagerList();
            toastr.success(tr("Default presets restored.", "recast.pm.restored"));
        });

        // Setup sortable list for rearrange
        $("#recast_pm_list").sortable({
            handle: ".rc-pm-drag",
            update: () => {
                this.saveManagerOrder();
            }
        });

        // Delegate events for list items (rename/delete)
        $("#recast_pm_list").on("click", ".rc-pm-delete", async (e) => {
            const name = $(e.currentTarget).closest(".rc-pm-item").data("name");
            const st = getContext();
            const confirm = await st.Popup.show.confirm(tr("Delete Preset", "recast.pm.deleteConfirmTitle"), trFormat(`Are you sure you want to delete "{name}"?`, "recast.pm.deleteConfirm", { name }));
            if (!confirm) return;

            extension_settings[extensionName].presets = extension_settings[extensionName].presets.filter(p => p.name !== name);
            if (extension_settings[extensionName].active_preset === name) {
                extension_settings[extensionName].active_preset = extension_settings[extensionName].presets[0]?.name || "";
            }
            if (refreshMacrosFn) refreshMacrosFn();
            saveSettingsDebounced();
            this.renderManagerList();
        });

        $("#recast_pm_list").on("click", ".rc-pm-rename", async (e) => {
            const item = $(e.currentTarget).closest(".rc-pm-item");
            const oldName = item.data("name");
            const st = getContext();
            const newName = await st.Popup.show.input(trFormat(`Rename "{name}":`, "recast.pm.renameTitle", { name: oldName }), "", oldName);
            
            if (!newName || newName === oldName) return;
            if (extension_settings[extensionName].presets.find(p => p.name === newName)) {
                toastr.warning(tr("A preset with this name already exists.", "recast.pm.alreadyExists"));
                return;
            }

            const preset = extension_settings[extensionName].presets.find(p => p.name === oldName);
            if (preset) {
                preset.name = newName;
                if (extension_settings[extensionName].active_preset === oldName) {
                    extension_settings[extensionName].active_preset = newName;
                }
                if (refreshMacrosFn) refreshMacrosFn();
                saveSettingsDebounced();
                this.renderManagerList();
            }
        });
    },

    openManagerModal: function() {
        this.renderManagerList();
        $("#recast_diff_backdrop").show(); // Reusing the backdrop
        $("#recast_preset_manager_modal").css("display", "flex");
    },

    renderManagerList: function() {
        const list = $("#recast_pm_list");
        list.empty();
        
        extension_settings[extensionName].presets.forEach(p => {
            const isActive = p.name === extension_settings[extensionName].active_preset;
            const activeTag = isActive ? `<span class="rc-pm-active-tag">Active</span>` : "";
            const safeName = escapeHtml(p.name);
            const itemHtml = `
                <div class="rc-pm-item" data-name="${safeName}">
                    <div class="rc-pm-drag fa-solid fa-grip-vertical"></div>
                    <div class="rc-pm-name">${safeName} ${activeTag}</div>
                    <div class="rc-pm-actions">
                        <button class="menu_button rc-pm-rename fa-solid fa-pen" title="Rename"></button>
                        <button class="menu_button red_button rc-pm-delete fa-solid fa-trash" title="Delete"></button>
                    </div>
                </div>
            `;
            list.append(itemHtml);
        });
    },

    saveManagerOrder: function() {
        const newOrder = [];
        $("#recast_pm_list .rc-pm-item").each(function() {
            const name = $(this).data("name");
            const preset = extension_settings[extensionName].presets.find(p => p.name === name);
            if (preset) newOrder.push(preset);
        });
        extension_settings[extensionName].presets = newOrder;
        saveSettingsDebounced();
    }
};
