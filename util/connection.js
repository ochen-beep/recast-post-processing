// util/connection.js — Connection Manager profile resolution, request error helpers,
// and reasoning-template parsing. No DOM, no pipeline state.
import { getContext } from "../../../../extensions.js";
import { logDebug } from "./log.js";
import { tr, trFormat } from "./i18n.js";

export function getErrorStatusCode(error) {
    return error?.response?.status
        ?? error?.status
        ?? error?.error?.status
        ?? error?.cause?.status
        ?? error?.cause?.response?.status
        ?? null;
}

// Auth-scope failures are worth retrying with a fallback profile. 400 is deliberately
// absent: a malformed request fails identically on every profile, so retrying it just
// doubles the wait and the bill.
export function shouldRetryRequest(error) {
    const statusCode = getErrorStatusCode(error);
    return statusCode === 401 || statusCode === 403;
}

export function isConnectionManagerActive(st) {
    return !st?.extensionSettings?.disabledExtensions?.includes('connection-manager')
        && !!st?.extensionSettings?.connectionManager;
}

export function getConnectionProfiles(st) {
    if (!isConnectionManagerActive(st)) {
        return [];
    }
    return st.extensionSettings.connectionManager.profiles || [];
}

export function hasConnectionProfile(st, profileId) {
    if (!profileId) return true;
    const profiles = getConnectionProfiles(st);
    return profiles.some(p => p.id === profileId);
}

export function getProfileNameById(st, profileId) {
    if (!profileId) return null;
    const profiles = getConnectionProfiles(st);
    const profile = profiles.find(p => p.id === profileId);
    return profile ? profile.name : null;
}

export function resolveConnectionProfile(st, preferredProfileId = "") {
    const selectedProfile = st?.extensionSettings?.connectionManager?.selectedProfile || "";

    if (!isConnectionManagerActive(st)) {
        return "";
    }

    if (preferredProfileId && hasConnectionProfile(st, preferredProfileId)) {
        return preferredProfileId;
    }

    if (preferredProfileId && !hasConnectionProfile(st, preferredProfileId)) {
        logDebug(`Requested profile '${preferredProfileId}' not found. Falling back to current profile.`);
    }

    if (selectedProfile && hasConnectionProfile(st, selectedProfile)) {
        return selectedProfile;
    }

    return "";
}

export function getNestedErrorMessages(error) {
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

export function showErrorToast(passName, error) {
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

export function parseReasoning(text, profile_id) { // thanks qvink
    const ctx = getContext();

    if (typeof ctx.parseReasoningFromString !== 'function' || typeof ctx.getReasoningTemplateByName !== 'function') {
        return text;
    }

    const profiles = getConnectionProfiles(ctx);
    let profile_data = profiles.find(p => p.id === profile_id);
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
