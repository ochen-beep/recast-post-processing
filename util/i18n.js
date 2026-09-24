// Lightweight i18n helpers for Recast.
//
// Locale data lives in i18n/ru-ru.json and is registered by SillyTavern core through the
// "i18n" key in manifest.json: the core fetches the file for the active UI locale (before
// this extension's script runs) and merges it into the global translation table.
//
// - Static HTML is translated by the core itself via data-i18n attributes (element text,
//   or "[attribute]key" entries for titles/placeholders). Dynamically inserted nodes with
//   data-i18n are picked up by the core's MutationObserver.
// - Dynamic strings go through tr()/trFormat(): same lookup table, English fallback baked
//   into the call site, so the extension stays fully usable with no locale file at all.

function getTranslate() {
    try {
        const fn = window.SillyTavern?.getContext?.()?.translate;
        return typeof fn === 'function' ? fn : null;
    } catch {
        return null;
    }
}

/**
 * Translate a dynamic string by locale key, falling back to the English source text.
 * @param {string} fallback English source text shown when no translation exists.
 * @param {string} key Locale key, e.g. "recast.toast.disabled".
 * @returns {string}
 */
export function tr(fallback, key) {
    try {
        const fn = getTranslate();
        const translated = fn ? fn(fallback, key) : null;
        return translated === null || translated === undefined || translated === '' ? fallback : String(translated);
    } catch {
        return fallback;
    }
}

/**
 * Translate a parameterized string; {name} placeholders are replaced with params.
 * @param {string} fallback English source text containing {name} placeholders.
 * @param {string} key Locale key.
 * @param {Record<string, string|number>} params Placeholder values.
 * @returns {string}
 */
export function trFormat(fallback, key, params) {
    let text = tr(fallback, key);
    for (const [name, value] of Object.entries(params ?? {})) {
        text = text.split(`{${name}}`).join(String(value));
    }
    return text;
}
