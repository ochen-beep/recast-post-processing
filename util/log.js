// util/log.js — debug logging gated by the extension's debug_mode setting.
import { extension_settings } from "../../../../extensions.js";
import { extensionName } from "../index.js";

export function logDebug(...args) {
    if (extension_settings[extensionName]?.debug_mode) {
        console.log("[Recast Debug]", ...args);
    }
}
