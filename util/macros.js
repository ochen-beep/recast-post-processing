// util/macros.js — Recast macros registered with ST's macro engine.
// {{recast_latest}}        — full text output from the last completed pipeline run
// {{recast_original}}      — the original LLM message before any passes
// {{recast_<pass_id>}}     — output of a specific pass from the last pipeline run
import { extension_settings } from "../../../../extensions.js";
import { macros as macroSystem } from "../../../../macros/macro-system.js";
import { extensionName } from "../index.js";
import { presetManager } from "../ui/presetManager.js";
import { logDebug } from "./log.js";

// Results of the most recent pipeline run. This store, not the pipeline's run state,
// owns them: macros must keep resolving after the run object itself is gone.
let latestResult = "";
let originalResult = "";
let passResults = {};

export function recordRunStart(original) {
    originalResult = original;
    passResults = {};
}

export function recordPassResult(passId, text) {
    passResults[passId] = text;
}

export function recordRunEnd(latest) {
    latestResult = latest;
}

// Track which macros we registered so we can refresh cleanly
let registeredMacros = new Set();

export function refreshRecastMacros() {
    try {
        // Unregister previously registered macros to avoid stale pass IDs
        for (const key of registeredMacros) {
            try {
                macroSystem.registry.unregisterMacro(key);
            } catch {
                // Best-effort cleanup; registry may not contain the macro
            }
        }
        registeredMacros = new Set();

        // Always register latest output macro
        macroSystem.registry.registerMacro("recast_latest", {
            category: macroSystem.category?.MISC ?? "misc",
            description: "Full text output from the last completed Recast pipeline run.",
            handler: () => latestResult || ""
        });
        registeredMacros.add("recast_latest");

        macroSystem.registry.registerMacro("recast_original", {
            category: macroSystem.category?.MISC ?? "misc",
            description: "The original LLM message before any Recast passes were applied.",
            handler: () => originalResult || ""
        });
        registeredMacros.add("recast_original");

        const idx = presetManager.getActivePresetIndex();
        if (idx === -1) {
            logDebug("No active preset found; registered only recast_latest.");
            return;
        }

        const passes = extension_settings[extensionName].presets[idx]?.passes ?? [];
        for (const pass of passes) {
            const key = `recast_${pass.id}`;
            macroSystem.registry.registerMacro(key, {
                category: macroSystem.category?.MISC ?? "misc",
                description: `Output of Recast pass '${pass.name || pass.id}' from the last pipeline run.`,
                handler: () => passResults[pass.id] || ""
            });
            registeredMacros.add(key);
        }

        logDebug("Recast macros registered:", Array.from(registeredMacros));
    } catch (e) {
        console.warn("Recast: Failed to refresh Recast macros.", e);
    }
}
