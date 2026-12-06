// core/promptBuilder.js — assembles the system/user prompts for a single pass:
// World Info injection (incl. {{outlet:...}} placeholders), user persona, char card, scene context,
// macro substitution, and the regex-filtered <text_to_transform> block.
import { extension_settings, getContext } from "../../../../extensions.js";
import { substituteParams } from "../../../../../script.js";
import { getWorldInfoPrompt } from "../../../../world-info.js";
import { getRegexedString, regex_placement } from "../../../regex/engine.js";
import { applyContextRegex } from "../util/contextRegex.js";
import { logDebug } from "../util/log.js";
import { extensionName } from "../index.js";

/**
 * @returns {{ systemPrompt: string, userPrompt: string, prefillPrompt: string, contextMessages: Array<{role: string, content: string}> }}
 */
export async function assemblePassPrompt(pass, text, mesId, run) {
    const st = getContext();
    const charId = st.characterId;
    const char = st.characters[charId];

    const includeCharCard = pass.includeCharCard !== undefined ? pass.includeCharCard : true;
    // Opt-in: passes saved before this option existed never sent the persona.
    const persona = pass.includePersona ? st.powerUserSettings?.persona_description?.trim() : "";
    const includeSceneContext = pass.includeSceneContext !== undefined ? pass.includeSceneContext : true;

    let systemPrompt = pass.prompt.trim();

    // Fetch WI if: injectWorldInfo is on, injectWIOutlets is on, OR the prompt explicitly contains {{outlet:...}} placeholders.
    // Allow any number of colons after "outlet:" so both {{outlet:name}} and {{outlet::name}} work.
    const outletMatches = [...systemPrompt.matchAll(/\{\{outlet::*([^}]+)\}\}/g)].map(m => m[1]);
    const hasOutletPlaceholders = outletMatches.length > 0;
    const needsWI = (pass.injectWorldInfo || pass.injectWIOutlets || hasOutletPlaceholders) && typeof getWorldInfoPrompt === 'function';
    logDebug(`Pass ${pass.name}: needsWI=${needsWI}, hasOutletPlaceholders=${hasOutletPlaceholders}, outlets found in prompt:`, outletMatches);
    if (needsWI) {
        try {
            if (!run.wiCache) {
                const chatStrings = st.chat.slice().reverse().map(msg => msg.mes);
                run.wiCache = await getWorldInfoPrompt(chatStrings, 100000, true);
            }
            const wiResult = run.wiCache;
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
                const injectedOutlets = new Set();
                if (pass.injectWIOutlets || hasOutletPlaceholders) {
                    for (const [outletName, contents] of Object.entries(outletEntries)) {
                        const outletText = Array.isArray(contents) ? contents.join("\n") : String(contents);
                        // Match both {{outlet:name}} and {{outlet::name}} (any number of colons)
                        const placeholderRegex = new RegExp(`\\{\\{outlet::*${outletName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\}\\}`, 'g');
                        if (placeholderRegex.test(systemPrompt)) {
                            systemPrompt = systemPrompt.replace(placeholderRegex, outletText);
                            injectedOutlets.add(outletName);
                            logDebug(`Pass ${pass.name}: Outlet '${outletName}' replaced via placeholder.`);
                        }
                    }
                    // Warn about any remaining unresolved outlet placeholders
                    const unresolved = [...systemPrompt.matchAll(/\{\{outlet::*([^}]+)\}\}/g)].map(m => m[1]);
                    if (unresolved.length > 0) {
                        logDebug(`Pass ${pass.name}: Unresolved outlet placeholders (no matching WI outlet entry):`, unresolved);
                    }
                }

                // When injectWIOutlets is on, auto-append any outlets that were NOT injected via a placeholder
                if (pass.injectWIOutlets) {
                    for (const [outletName, contents] of Object.entries(outletEntries)) {
                        if (injectedOutlets.has(outletName)) continue;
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
    const userParts = [];
    let prefillPrompt = pass.prefill || "";
    if (typeof prefillPrompt === 'string') {
        prefillPrompt = prefillPrompt.trim();
    }

    if (persona) userParts.push(`<user_persona>\n${persona}\n</user_persona>`);

    if (includeCharCard && char) {
        const charCardLines = [
            char.name        ? `<name>${char.name}</name>`                                           : "",
            char.description ? `<description>${char.description}</description>`                     : "",
            char.personality ? `<personality>${char.personality}</personality>`                     : "",
            char.scenario    ? `<scenario>${char.scenario}</scenario>`                               : "",
            char.mes_example ? `<example_dialogue>\n${char.mes_example}\n</example_dialogue>`       : ""
        ].filter(Boolean).join("\n");
        if (charCardLines.trim()) {
            userParts.push(`<characters>\n${charCardLines}\n</characters>`);
        }
    }

    // This needs to become a bit more fancy
    let contextMessages = [];
    const sendAsRoles = extension_settings[extensionName].scene_context_as_roles;

    if (includeSceneContext && pass.contextLength > 0) {
        const charName = char ? char.name : "Assistant";
        // Context = messages BEFORE the target message, so passes never see "the future".
        // For the last message this equals the previous behavior (slice(-(N+1), -1)).
        const targetId = mesId ?? st.chat.length - 1;
        const history = st.chat.slice(Math.max(0, targetId - pass.contextLength), targetId);
        if (history.length > 0) {
            // Per-message ST regex filtering: each history message is filtered with its own
            // depth (the transformed message is depth 0, the newest context message is 1)
            // and placement (user vs assistant), so depth- and role-scoped scripts behave
            // here exactly as they do during a normal generation.
            const regexedHistory = applyContextRegex(history, {
                getRegexedString,
                regex_placement,
                enabled: extension_settings[extensionName].regex_on_context !== false,
                characterOverride: char?.name,
            });
            if (sendAsRoles) {
                for (let i = 0; i < history.length; i++) {
                    const msg = history[i];
                    const isUser = msg.is_user === true || msg.is_user === 'true';
                    const isSystem = msg.is_system === true || msg.is_system === 'true';
                    let role = 'assistant';
                    if (isUser) role = 'user';
                    if (isSystem) role = 'system';

                    // No "Name:" prefix — the role field already separates the messages, and
                    // a prefix shifts the start of the text so scripts anchored to the
                    // beginning of an assistant reply would never match the context.
                    contextMessages.push({
                        role: role,
                        content: regexedHistory[i]
                    });
                }
            } else {
                // Blob mode has no role field, so keep the names — but regex BEFORE gluing
                // them on, so scripts see each message the way ST would present it.
                const sceneContext = history.map((m, i) => `${m.name}: ${regexedHistory[i]}`).join("\n");
                userParts.push(`<scene_context>\n${sceneContext}\n</scene_context>`);
            }
        }
    }

    let userPrompt = userParts.join("\n\n");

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

    return { systemPrompt, userPrompt, prefillPrompt, contextMessages };
}
