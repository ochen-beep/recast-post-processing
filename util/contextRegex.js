// contextRegex.js — per-message SillyTavern Regex filtering for pass context history.
//
// The context a pass sees should look the way the model would see it in a normal
// generation: ST regex scripts applied to each message individually, with that
// message's own depth and placement. Filtering the assembled prompt blob instead
// breaks depth-scoped scripts (every message is "the prompt") and start-anchored
// scripts (they match the blob's start, not the start of an assistant reply).
//
// Pure functions only — no SillyTavern imports; the regex engine and placements
// are injected by the caller (same convention as structuredPrefill.js) so the
// selfTest below runs anywhere.

// Depth 0 is the message being transformed, so the newest history message — the
// one directly above it — is depth 1, and depth grows toward older messages. This
// is only correct because runPass slices History relative to the TARGET message,
// not the end of the chat. The formula matches what ST itself would pass for these
// messages during a normal generation.
export function applyContextRegex(History, { getRegexedString, regex_placement, enabled, characterOverride }) {
    if (!Array.isArray(History) || History.length === 0) return [];

    // Disabled or engine unavailable → raw text through, still aligned 1:1 with History
    if (!enabled || typeof getRegexedString !== "function" || !regex_placement) {
        return History.map(m => m.mes);
    }

    return History.map((msg, i) => {
        try {
            const depth = History.length - i;
            const isUser = msg.is_user === true || msg.is_user === 'true';
            // ST has no system placement: user-input-only scripts skip system messages,
            // everything else (assistant and injected notes) is filtered as AI output.
            const placement = isUser ? regex_placement.USER_INPUT : regex_placement.AI_OUTPUT;
            return getRegexedString(msg.mes, placement, { isPrompt: true, depth, characterOverride }) ?? msg.mes;
        } catch (e) {
            // One broken script must not kill the pass — degrade to the raw message.
            console.warn("Recast: error applying regex to a context message", e);
            return msg.mes;
        }
    });
}

// Compile-and-behave sanity checks for the debug console (wired behind Recast debug mode).
export function selfTest() {
    const failures = [];
    const check = (name, cond) => {
        if (!cond) failures.push(name);
    };

    // Recording stub engine: captures every call for the assertions below.
    const calls = [];
    const engine = (text, placement, opts) => {
        calls.push({ text, placement, opts });
        return `<${text}>`;
    };
    const placements = { USER_INPUT: "user_input", AI_OUTPUT: "ai_output" };

    const History = [
        { mes: "a", is_user: true },
        { mes: "b", is_user: false },
        { mes: "c", is_user: "false", is_system: true }, // stringly 'false' must NOT read as a user message
        { mes: "d" }, // newest context message → depth 1
    ];
    const out = applyContextRegex(History, { getRegexedString: engine, regex_placement: placements, enabled: true, characterOverride: "Char" });

    check("output aligned 1:1 with History", out.length === History.length && out.join() === "<a>,<b>,<c>,<d>");
    check("depths are 4,3,2,1 (target message is 0)", calls.map(c => c.opts.depth).join() === "4,3,2,1");
    check("user message filtered as USER_INPUT", calls[0].placement === "user_input");
    check("assistant/system messages filtered as AI_OUTPUT", calls[1].placement === "ai_output" && calls[2].placement === "ai_output" && calls[3].placement === "ai_output");
    check("isPrompt passed (context goes into the prompt)", calls.every(c => c.opts.isPrompt === true));
    check("characterOverride forwarded to every call", calls.every(c => c.opts.characterOverride === "Char"));

    // Disabled → raw passthrough, engine never called
    calls.length = 0;
    const raw = applyContextRegex(History, { getRegexedString: engine, regex_placement: placements, enabled: false });
    check("disabled passes raw text through", raw.join() === "a,b,c,d" && calls.length === 0);

    // A throwing script degrades to the raw message instead of killing the pass
    const throwing = applyContextRegex(History, {
        getRegexedString: () => { throw new Error("boom"); },
        regex_placement: placements,
        enabled: true,
    });
    check("engine exception falls back to raw text", throwing.join() === "a,b,c,d");

    // Degenerate inputs
    check("empty History → empty output", applyContextRegex([], { getRegexedString: engine, regex_placement: placements, enabled: true }).length === 0);
    check("non-array History → empty output", applyContextRegex(null, { getRegexedString: engine, regex_placement: placements, enabled: true }).length === 0);

    return { passed: failures.length === 0, failures };
}
