// Structured Prefill for Recast passes.
//
// Instead of injecting the prefill as a trailing prompt message (classic mode), we build
// a structured-output constraint and send it via the `json_schema` payload key. OpenAI-style
// providers use a regex-anchored `response` string. Gemini-style providers use a portable
// envelope: a `prefix` enum containing the fixed prefill and a separate `response` string
// containing the continuation. Recast joins the two fields after receiving the response.
//
// Regex-robustness tricks are ported from the StructuredPrefill extension battle-testing:
// - newlines in the prefill are encoded to a token (`<NL>`) because strict structured
//   outputs reject schemas containing literal newlines; the pattern accepts either the
//   token or a real `\n` because models emit both;
// - literal `"` allows stray backslashes before it (models double-escape quotes inside
//   JSON strings, which used to deadlock the grammar at the first quote);
// - `(?:.|\n)` is used for "any char" instead of `[\s\S]`/`\S` (some providers reject them).
//
// Pure functions only — no SillyTavern imports, no index.js coupling.

const NEWLINE_TOKEN_DEFAULT = '<NL>';

// Ordered traversal keys for digging assistant content out of provider response
// wrappers: content/tool arguments are more likely to be the structured output than
// incidental metadata fields. Shared by findStructuredResponse and findStringField.
const PREFERRED_KEYS = [
    'parsed',
    'output_parsed',
    'message',
    'choices',
    'content',
    'text',
    'tool_calls',
    'tool_use',
    'tool_call',
    'function',
    'arguments',
    'input',
    'parameters',
    'candidates',
    'parts',
    'output',
    'result',
    'data',
];

const SOURCES_UNSUPPORTED = new Set([
    // These map `json_schema` to prompt hacks / forced tooling on the SillyTavern server,
    // so neither the regex pattern nor the structured-prefill contract is reliable there.
    'claude',
    'ai21',
    'deepseek',
    'moonshot',
    'zai',
    'siliconflow',
    'cometapi', // disabled server-side
]);

const SOURCES_ENVELOPE = new Set([
    // Gemini's native responseSchema supports enums and strings, but not arbitrary regex
    // patterns. Use the portable prefix-enum + continuation envelope for these sources.
    'google',
    'makersuite',
    'vertexai',
]);

const SOURCES_SUPPORTED = new Set([
    // Server-side these translate `json_schema` to a native structured-outputs mechanism
    // with regex-capable OpenAI-style response_format support.
    'openai',
    'openrouter',
    'mistralai',
    'xai',
    'aimlapi',
    'electronhub',
    'chutes',
    'azure_openai',
    'cohere',
    'groq',
    'fireworks',
    'perplexity',
    'workers_ai',
]);

function clampInt(value, min, max, fallback) {
    const num = Number(value);
    if (!Number.isFinite(num)) return fallback;
    const int = Math.trunc(num);
    return Math.min(max, Math.max(min, int));
}

function escapeRegExp(str) {
    return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function escapePrefixLiteral(str) {
    // Models sometimes "double-escape" quotes while inside JSON strings (outputting `\"` as
    // two characters in the decoded value). Requiring a raw `"` can deadlock the grammar at
    // the first quote, so allow any number of literal backslashes before quotes in literals.
    return escapeRegExp(str).replace(/"/g, '(?:\\\\)*"');
}

function normalizeNewlines(text) {
    return String(text ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

function chooseNewlineToken(prefix) {
    // Pick a token that does not collide with text already present in the prefill.
    let token = NEWLINE_TOKEN_DEFAULT;
    const normalized = normalizeNewlines(prefix);
    if (!normalized.includes(token)) return token;
    for (let i = 2; i <= 25; i++) {
        const candidate = `<NL${i}>`;
        if (!normalized.includes(candidate)) return candidate;
    }
    return token;
}

function encodeNewlines(text, newlineToken) {
    return normalizeNewlines(text).replace(/\n/g, newlineToken);
}

function decodeNewlines(text, newlineToken) {
    return String(text ?? '').split(newlineToken).join('\n');
}

/**
 * How well a connection profile API source enforces json_schema regex patterns.
 * @param {string} api chat_completion_source value of the profile
 * @param {string} [model] model identifier, used to detect Gemini behind a Custom endpoint
 * @returns {'supported' | 'envelope' | 'unsupported' | 'unknown'}
 */
export function sourceSupportsStructured(api, model = '') {
    const src = String(api ?? '').trim().toLowerCase();
    const modelId = String(model ?? '').trim().toLowerCase();
    if (!src) return 'unknown';
    if (SOURCES_UNSUPPORTED.has(src)) return 'unsupported';
    if (SOURCES_ENVELOPE.has(src) || (src === 'custom' && /(?:^|[/:_-])(gemini|gemma)(?:[.:/_-]|$)/i.test(modelId))) {
        return 'envelope';
    }
    if (SOURCES_SUPPORTED.has(src)) return 'supported';
    // Other OpenAI-compatible endpoints may or may not enforce patterns — allow them
    // and rely on the post-generation enforcement audit.
    return 'unknown';
}

/**
 * Build the structured-output constraint for a pass prefill.
 * @param {string} prefillText Fully macro/regex-processed prefill (non-empty).
 * @param {object} [opts]
 * @param {number} [opts.minCharsAfterPrefix=80] Minimum chars the model must produce after the prefix.
 * @param {boolean} [opts.conservative=false] Avoid `{n,m}` ranges (Anthropic-backed validators reject some).
 * @param {boolean} [opts.envelope=false] Use a Gemini-compatible `{prefix, response}` schema.
 * @returns {{json_schema: object, pattern: string, stripRegexSource: string, newlineToken: string, expectedPrefix: string, envelope: boolean}}
 * @throws {Error} If the prefill is empty or the compiled pattern is not a valid regex.
 */
export function buildPrefillSchema(prefillText, { minCharsAfterPrefix = 80, conservative = false, envelope = false } = {}) {
    const prefix = normalizeNewlines(String(prefillText ?? ''));
    if (!prefix.trim()) {
        throw new Error('Structured prefill: prefill text is empty after processing.');
    }

    const minChars = clampInt(minCharsAfterPrefix, 1, 10000, 80);
    const newlineToken = chooseNewlineToken(prefix);
    const wirePrefix = encodeNewlines(prefix, newlineToken);

    let prefixRegex = escapePrefixLiteral(wirePrefix);

    // The model may emit the newline token literally or a real `\\n` at encoded positions — accept both.
    const escapedToken = escapeRegExp(newlineToken);
    prefixRegex = prefixRegex.split(escapedToken).join(`(?:${escapedToken}|\\n)`);

    const anyChar = '(?:.|\\n)';
    let pattern;
    if (conservative) {
        pattern = `^(?:${prefixRegex})${anyChar}+$`;
    } else {
        pattern = `^(?:${prefixRegex})${anyChar}{${minChars},}$`;
    }

    try {
        // Best-effort local validation so a bad prefill doesn't reach the provider.
        // eslint-disable-next-line no-new
        new RegExp(pattern);
    } catch (err) {
        throw new Error(`Structured prefill: compiled pattern is invalid: ${err?.message ?? err}`);
    }

    // Envelope-mode audit pattern. The provider never sees it: native Gemini responseSchema
    // cannot enforce regex patterns, so it is only applied client-side to the JOINED text
    // (prefix + response). It tolerates leading/trailing whitespace, the newline token in
    // place of real newlines, and doubly-escaped quotes that Gemini adds inside JSON strings.
    const envelopePattern = `^[\\s]*(?:${prefixRegex})${anyChar}+[\\s]*$`;

    const schemaValue = envelope
        ? {
            type: 'object',
            properties: {
                prefix: {
                    type: 'string',
                    enum: [wirePrefix],
                    description: 'The exact required prefix. Return it unchanged.',
                },
                response: {
                    type: 'string',
                    description: `Continue the response after the exact prefix. Generate at least ${minChars} characters.`,
                },
            },
            required: ['prefix', 'response'],
            additionalProperties: false,
        }
        : {
            type: 'object',
            properties: {
                response: {
                    type: 'string',
                    description: '',
                    pattern: pattern,
                },
            },
            required: ['response'],
            additionalProperties: false,
        };

    return {
        json_schema: {
            name: envelope ? 'structured_prefill' : 'response',
            description: envelope
                ? 'Return the exact prefix and then the continuation as separate strings.'
                : '',
            strict: true,
            value: schemaValue,
        },
        // Pattern enforced by the provider (regex mode) or by the post-generation audit.
        pattern,
        // Client-side audit pattern for envelope mode: validates the JOINED prefix+response
        // text even though the provider schema itself carries no regex (Gemini limitation).
        envelopePattern,
        // Same prefix expression without the length tail — used to strip the enforced
        // prefix from the pass result (mixed token/real-newline output still matches).
        stripRegexSource: `^(?:${prefixRegex})`,
        newlineToken,
        expectedPrefix: prefix,
        envelope: !!envelope,
    };
}

function extractJsonStringFieldPartial(rawText, fieldName) {
    const text = String(rawText ?? '');
    const safeField = String(fieldName ?? '').replace(/[^a-zA-Z0-9_]/g, '');
    if (!safeField) return null;

    const match = new RegExp(`"${safeField}"\\s*:\\s*"`, 'm').exec(text);
    if (!match) return null;

    let index = match.index + match[0].length;
    let out = '';
    let isEscaped = false;
    let unicodeRemaining = 0;
    let unicodeBuffer = '';

    for (let i = index; i < text.length; i++) {
        const ch = text[i];

        if (unicodeRemaining > 0) {
            unicodeBuffer += ch;
            unicodeRemaining--;
            if (unicodeRemaining === 0) {
                if (/^[0-9a-fA-F]{4}$/.test(unicodeBuffer)) {
                    out += String.fromCharCode(parseInt(unicodeBuffer, 16));
                }
                unicodeBuffer = '';
            }
            continue;
        }

        if (isEscaped) {
            isEscaped = false;
            switch (ch) {
                case '"': out += '"'; break;
                case '\\': out += '\\'; break;
                case '/': out += '/'; break;
                case 'b': out += '\b'; break;
                case 'f': out += '\f'; break;
                case 'n': out += '\n'; break;
                case 'r': out += '\r'; break;
                case 't': out += '\t'; break;
                case 'u':
                    unicodeRemaining = 4;
                    unicodeBuffer = '';
                    break;
                default:
                    out += ch;
                    break;
            }
            continue;
        }

        if (ch === '\\') {
            isEscaped = true;
            continue;
        }
        if (ch === '"') break;

        out += ch;
    }

    return out;
}

/**
 * Incrementally extract the structured response from a raw JSON stream chunk
 * accumulator. Gemini envelope responses contain `prefix` and `response` fields;
 * OpenAI-style responses contain only `response`. Tolerant to truncated input.
 * Returns '' while the response field has not opened yet so raw JSON never flashes.
 * @param {string} rawText
 * @returns {string}
 */
export function unwrapPartial(rawText, schema = null) {
    const response = extractJsonStringFieldPartial(rawText, 'response');
    if (response === null) return '';

    const prefix = extractJsonStringFieldPartial(rawText, 'prefix');
    if (schema?.envelope) {
        return combineStructuredText(response, prefix, schema);
    }

    return decodeNewlines(response, schema?.newlineToken);
}

/**
 * Final unwrap of a completed structured output.
 * @param {string | {response?: string, value?: string}} raw Parsed object (ST auto-parses
 * non-streaming json_schema replies) or raw JSON string.
 * @returns {string}
 * @throws {Error} If no `response`/`value` string can be recovered.
 */
function extractTextParts(value) {
    if (typeof value === 'string') return value;
    if (!Array.isArray(value)) return null;

    const text = value.map(part => {
        if (typeof part === 'string') return part;
        if (!part || typeof part !== 'object') return '';
        if (typeof part.text === 'string') return part.text;
        if (typeof part.content === 'string') return part.content;
        return '';
    }).join('');
    return text || null;
}

// ConnectionManagerRequestService can return several raw response shapes depending on the
// selected provider and ST version. Keep this deliberately provider-agnostic: inspect only
// fields that are known to contain assistant content or structured/tool output, and avoid
// stringifying arbitrary metadata into the pass result.
function findStructuredResponse(raw, seen = new Set()) {
    if (raw === null || raw === undefined) return null;

    if (typeof raw === 'string') {
        const text = raw.trim();
        if (!text) return '';

        let parsed = null;
        try {
            parsed = JSON.parse(text);
        } catch {
            parsed = null;
        }
        if (parsed !== null && parsed !== raw) {
            const parsedResult = findStructuredResponse(parsed, seen);
            if (parsedResult !== null) return parsedResult;
            if (typeof parsed === 'string') return parsed;
        }

        // This is also useful for providers that returned a mostly-valid/truncated JSON
        // string instead of a fully parseable object.
        const loose = unwrapPartial(text);
        // If a provider accepted the request but ignored the schema, it may return plain
        // assistant text. Keep that text so the enforcement audit can report the degradation
        // instead of turning it into an unrelated "missing response field" error.
        return loose || (!/^[\\[{]/.test(text) ? text : null);
    }

    if (typeof raw !== 'object') return null;
    if (seen.has(raw)) return null;
    seen.add(raw);

    if (Array.isArray(raw)) {
        for (const item of raw) {
            const result = findStructuredResponse(item, seen);
            if (result !== null) return result;
        }
        return null;
    }

    if (typeof raw.response === 'string') return raw.response;
    if (typeof raw.value === 'string') return raw.value;

    const textParts = extractTextParts(raw);
    if (textParts !== null) {
        const partResult = findStructuredResponse(textParts, seen);
        if (partResult !== null) return partResult;
    }

    for (const key of PREFERRED_KEYS) {
        if (!(key in raw)) continue;
        const candidate = raw[key];
        const result = findStructuredResponse(candidate, seen);
        if (result !== null) return result;
    }

    // Last-resort traversal for provider-specific wrappers, restricted to a small set of
    // likely response keys so API keys, prompts, and metadata are never exposed as output.
    for (const key of ['message', 'content', 'response', 'value', 'text', 'choices', 'output']) {
        if (!(key in raw)) continue;
        const result = findStructuredResponse(raw[key], seen);
        if (result !== null) return result;
    }

    return null;
}

function findStringField(raw, fieldName, seen = new Set()) {
    if (raw === null || raw === undefined) return null;

    if (typeof raw === 'string') {
        const text = raw.trim();
        if (!text) return '';

        let parsed = null;
        try {
            parsed = JSON.parse(text);
        } catch {
            parsed = null;
        }
        if (parsed !== null && parsed !== raw) {
            const parsedResult = findStringField(parsed, fieldName, seen);
            if (parsedResult !== null) return parsedResult;
        }

        return extractJsonStringFieldPartial(text, fieldName);
    }

    if (typeof raw !== 'object') return null;
    if (seen.has(raw)) return null;
    seen.add(raw);

    if (Array.isArray(raw)) {
        for (const item of raw) {
            const result = findStringField(item, fieldName, seen);
            if (result !== null) return result;
        }
        return null;
    }

    if (typeof raw[fieldName] === 'string') return raw[fieldName];

    for (const key of PREFERRED_KEYS) {
        if (!(key in raw)) continue;
        const result = findStringField(raw[key], fieldName, seen);
        if (result !== null) return result;
    }

    return null;
}

/**
 * Recover the raw (still-encoded) envelope parts from a provider response, for the
 * envelope audit. Returns null when either field is missing.
 * @param {unknown} raw
 * @returns {{prefix: string|null, response: string|null} | null}
 */
export function findEnvelopeParts(raw) {
    const response = findStringField(raw, 'response');
    if (response === null) return null;
    const prefix = findStringField(raw, 'prefix');
    return { prefix, response };
}

function combineStructuredText(response, prefix, schema) {
    const decodedResponse = decodeNewlines(String(response ?? ''), schema?.newlineToken);
    if (!schema?.envelope) return decodedResponse;

    const expectedPrefix = String(schema.expectedPrefix ?? '');
    const decodedPrefix = prefix === null || prefix === undefined
        ? ''
        : decodeNewlines(String(prefix), schema.newlineToken);

    // Some OpenAI-compatible gateways ignore the envelope description and put the complete
    // text in `response`. Do not duplicate the prefix in that case. If the prefix field is
    // missing, keep the response unmodified so the enforcement audit can detect the failure.
    if (expectedPrefix && decodedResponse.startsWith(expectedPrefix)) return decodedResponse;
    if (decodedPrefix && decodedResponse.startsWith(decodedPrefix)) return decodedResponse;
    if (!decodedPrefix) return decodedResponse;

    return decodedPrefix + decodedResponse;
}

function hasEmptyAssistantMessage(raw, seen = new Set()) {
    if (raw === null || raw === undefined || typeof raw !== 'object') return false;
    if (seen.has(raw)) return false;
    seen.add(raw);

    if (Array.isArray(raw)) return raw.some(item => hasEmptyAssistantMessage(item, seen));

    const message = raw?.choices?.[0]?.message;
    if (message && typeof message === 'object') {
        const hasVisibleContent = typeof message.content === 'string' && message.content.trim().length > 0;
        const hasToolContent = Array.isArray(message.tool_calls) && message.tool_calls.length > 0;
        return !hasVisibleContent && !hasToolContent;
    }

    for (const key of ['choices', 'message', 'content', 'output', 'result', 'data']) {
        if (key in raw && hasEmptyAssistantMessage(raw[key], seen)) return true;
    }
    return false;
}

/**
 * Look for a finish/stop reason in a provider response shape ("length" on OpenAI-style
 * payloads, "MAX_TOKENS" on native Gemini candidates). Returns null when absent.
 * A truncation before the JSON envelope completes is the single most common structured
 * prefill failure: thinking models burn the max_tokens budget on reasoning tokens first.
 */
function findFinishReason(raw, seen = new Set()) {
    if (raw === null || raw === undefined || typeof raw !== 'object') return null;
    if (seen.has(raw)) return null;
    seen.add(raw);

    if (Array.isArray(raw)) {
        for (const item of raw) {
            const reason = findFinishReason(item, seen);
            if (reason) return reason;
        }
        return null;
    }

    if (typeof raw.finish_reason === 'string') return raw.finish_reason;
    if (typeof raw.finishReason === 'string') return raw.finishReason;

    for (const key of ['choices', 'candidates', 'message', 'content', 'output', 'data']) {
        if (!(key in raw)) continue;
        const reason = findFinishReason(raw[key], seen);
        if (reason) return reason;
    }
    return null;
}

/**
 * True when the raw provider response says it stopped on the output-token limit
 * ("length" on OpenAI-style payloads, "MAX_TOKENS" on native Gemini candidates).
 * A truncated envelope can still salvage a partial "response" string, so the audit
 * alone cannot catch it — check this before trusting a structured result.
 */
export function isTruncatedResponse(raw) {
    const reason = findFinishReason(raw);
    return reason === 'length' || reason === 'MAX_TOKENS';
}

/**
 * A streamed reply arrives as accumulated text and SillyTavern's stream carries no finish
 * reason, so the only truncation signal is structural: the JSON `response` string was
 * opened but the stream ended before its closing quote.
 * @param {string} rawText
 * @returns {boolean}
 */
export function isTruncatedStream(rawText) {
    if (typeof rawText !== 'string' || !rawText.trim()) return false;
    try {
        JSON.parse(rawText);
        return false;
    } catch {
        // Not a complete JSON document — fall through to the structural check.
    }
    return /"response"\s*:\s*"/.test(rawText) && !/"response"\s*:\s*"(?:[^"\\]|\\.)*"/.test(rawText);
}

export function unwrapFinal(raw, schema = null) {
    const result = findStructuredResponse(raw);
    if (typeof result === 'string' && result.length > 0) {
        const prefix = schema?.envelope ? findStringField(raw, 'prefix') : null;
        return combineStructuredText(result, prefix, schema);
    }

    // An empty `message.content` is not a successful structured response. Previously an
    // empty string returned from findStructuredResponse() passed this check, causing Recast
    // to mark the pass successful and silently reuse the previous text.
    if (hasEmptyAssistantMessage(raw) || result === '') {
        throw new Error(
            'Structured prefill: the provider returned an empty assistant message (no content or tool output). ' +
            'The endpoint accepted the request but did not return the structured response.'
        );
    }

    // A truncated envelope is a token-budget problem, not a schema problem — point the user
    // at the actual fix instead of the generic "no response field" error.
    const finishReason = findFinishReason(raw);
    if (finishReason === 'length' || finishReason === 'MAX_TOKENS') {
        throw new Error(
            'Structured prefill: the response was cut off by the max output token limit (finish_reason=' +
            finishReason + ') before the structured reply was complete. ' +
            'Thinking models spend this budget on reasoning first — raise "Structured Prefill Max Tokens" in the extension settings.'
        );
    }

    throw new Error('Structured prefill: response did not contain a string "response" field.');
}

/**
 * Check that the unwrapped text actually satisfies the enforced pattern.
 * Providers routed behind "OpenAI-compatible" endpoints sometimes accept `json_schema`
 * but silently ignore `pattern` — this makes that degradation visible.
 * @param {string} text Unwrapped (decoded) response text.
 * @param {string} patternSource Anchored pattern source from buildPrefillSchema.
 * @returns {boolean}
 */
export function auditEnforcement(text, patternSource) {
    try {
        return new RegExp(patternSource).test(String(text ?? ''));
    } catch {
        return false;
    }
}

/**
 * Post-generation audit for envelope (Gemini-style) structured prefill.
 * The provider enforces the prefix via the `prefix` enum, so the audit checks the two
 * contract points the schema *can* carry: the prefix field must be returned unchanged
 * (decoded newline tokens included) and the continuation must be non-empty. The full
 * pattern audit runs on the joined text afterwards with schema.envelopePattern, which
 * tolerates the leading whitespace/newlines Gemini models prepend to `response`.
 * @param {object} parts Parsed envelope parts ({prefix, response} strings).
 * @param {ReturnType<typeof buildPrefillSchema>} schema
 * @returns {boolean}
 */
export function auditEnvelopeParts(parts, schema) {
    if (!schema?.envelope || !parts) return false;
    const response = String(parts.response ?? '');
    if (!response.trim()) return false;

    const expectedPrefix = String(schema.expectedPrefix ?? '');
    if (!expectedPrefix) return false;
    if (parts.prefix === null || parts.prefix === undefined) return false;

    const decodedPrefix = decodeNewlines(String(parts.prefix), schema.newlineToken);
    // The prefix must come back unchanged; tolerate only surrounding quotes/backslash
    // noise by comparing the decoded value and the re-encoded variant.
    return decodedPrefix === expectedPrefix;
}

/**
 * Remove the enforced prefix from the pass result (classic-prefill parity: the result is
 * the continuation). Falls back to the unstripped text when the prefix does not match.
 * Also decodes any newline tokens the model echoed into real newlines.
 * @param {string} text
 * @param {ReturnType<typeof buildPrefillSchema>} schema
 * @returns {string}
 */
export function stripEnforcedPrefix(text, schema) {
    const t = String(text ?? '');
    if (!t) return t;
    let out = t;
    try {
        const stripRegex = new RegExp(schema.stripRegexSource);
        const m = stripRegex.exec(t);
        if (m && m.index === 0 && m[0].length > 0) {
            out = t.slice(m[0].length);
        }
    } catch {
        // keep the unstripped text; the enforcement audit will flag mismatches
    }
    return decodeNewlines(out, schema.newlineToken);
}

/**
 * Compile-and-behave sanity checks for the debug console (wired behind Recast debug mode).
 * @returns {{passed: boolean, failures: string[]}}
 */
export function selfTest() {
    const failures = [];
    const check = (name, cond) => {
        if (!cond) failures.push(name);
    };

    const samples = [
        'Briolette didn\'t even have time to turn',
        'Line one\nLine two "quoted" (parens) [brackets]',
        '<rewrite>\n',
        'Emoji ünïcödé ✓ — em—dash',
    ];

    for (const sample of samples) {
        let schema = null;
        try {
            schema = buildPrefillSchema(sample, { minCharsAfterPrefix: 5 });
        } catch (err) {
            failures.push(`compile "${sample}": ${err?.message ?? err}`);
            continue;
        }

        const ok = `${sample} and then the scene continued past the prefix.`;
        check(`audit accepts compliant continuation ("${sample}")`, auditEnforcement(ok, schema.pattern));
        check(`audit rejects refusal-style start ("${sample}")`, !auditEnforcement(`I'm sorry, but "${sample}`, schema.pattern));

        const stripped = stripEnforcedPrefix(ok, schema);
        check(`strip removes prefix ("${sample}")`, !stripped.startsWith(sample.slice(0, 6)) || stripped === ok.slice(sample.length));
    }

    // Newline token round-trip: pattern must accept real newlines in the reply.
    const multi = buildPrefillSchema('a\nb', { minCharsAfterPrefix: 2 });
    check('audit accepts real newlines', auditEnforcement('a\nbxxxx', multi.pattern));
    check('audit accepts token newlines', auditEnforcement('a<NL>bxxxx', multi.pattern));
    check('strip handles token newlines', stripEnforcedPrefix('a<NL>bxxxx', multi) === 'xxxx');

    // Streaming unwrap: partial fragments decode incrementally, full JSON parses.
    check('partial unwrap before field', unwrapPartial('{"resp') === '');
    check('partial unwrap mid-value', unwrapPartial('{"response":"He said \\"hi\\" and mo') === 'He said "hi" and mo');
    check('partial unwrap newline escape', unwrapPartial('{"response":"line1\\nline2') === 'line1\nline2');
    check('final unwrap object', unwrapFinal({ response: 'abc' }) === 'abc');
    check('final unwrap string json', unwrapFinal('{"response":"abc"}') === 'abc');
    check('final unwrap malformed falls back', unwrapFinal('{"response":"abc') === 'abc');
    check('final unwrap raw choices content', unwrapFinal({ choices: [{ message: { content: '{"response":"choices text"}' } }] }) === 'choices text');
    check('final unwrap raw content parts', unwrapFinal({ content: [{ type: 'text', text: '{"response":"part text"}' }] }) === 'part text');
    check('final unwrap raw tool input', unwrapFinal({ content: [{ type: 'tool_use', input: { response: 'tool input' } }] }) === 'tool input');
    let emptyResponseFailed = false;
    try {
        unwrapFinal({ choices: [{ message: { role: 'assistant', content: '' } }] });
    } catch {
        emptyResponseFailed = true;
    }
    check('empty assistant response fails', emptyResponseFailed);

    // Truncated structured output must report the token-budget cause, not a missing field.
    let truncatedMessage = '';
    try {
        unwrapFinal({ choices: [{ finish_reason: 'length', message: { role: 'assistant', content: '{"prefix":' } }] });
    } catch (err) {
        truncatedMessage = String(err?.message ?? err);
    }
    check('truncated response reports finish_reason=length', truncatedMessage.includes('finish_reason=length'));
    let geminiTruncatedMessage = '';
    try {
        unwrapFinal({ candidates: [{ finishReason: 'MAX_TOKENS', content: { parts: [{ text: '{"prefix":' }] } }] });
    } catch (err) {
        geminiTruncatedMessage = String(err?.message ?? err);
    }
    check('truncated gemini response reports MAX_TOKENS', geminiTruncatedMessage.includes('finish_reason=MAX_TOKENS'));
    check('isTruncatedResponse detects openai length', isTruncatedResponse({ choices: [{ finish_reason: 'length' }] }) === true);
    check('isTruncatedResponse detects gemini MAX_TOKENS', isTruncatedResponse({ candidates: [{ finishReason: 'MAX_TOKENS' }] }) === true);
    check('isTruncatedResponse ignores stop', isTruncatedResponse({ choices: [{ finish_reason: 'stop' }] }) === false);
    check('isTruncatedResponse ignores missing', isTruncatedResponse({ choices: [{ message: { content: 'x' } }] }) === false);
    check('final unwrap plain fallback', unwrapFinal({ choices: [{ message: { content: 'plain provider text' } }] }) === 'plain provider text');

    const envelope = buildPrefillSchema('<rewrite>', { minCharsAfterPrefix: 5, envelope: true });
    check('envelope schema uses enum prefix', envelope.json_schema.value.properties.prefix.enum[0] === '<rewrite>');
    check('envelope schema omits regex pattern', !('pattern' in envelope.json_schema.value.properties.response));
    check('envelope final object joins prefix', unwrapFinal({ prefix: '<rewrite>', response: ' corrected text' }, envelope) === '<rewrite> corrected text');
    check('envelope final raw content joins prefix', unwrapFinal({ choices: [{ message: { content: '{"prefix":"<rewrite>","response":" corrected text"}' } }] }, envelope) === '<rewrite> corrected text');
    check('envelope strip removes joined prefix', stripEnforcedPrefix('<rewrite> corrected text', envelope) === ' corrected text');
    check('envelope partial joins fields', unwrapPartial('{"prefix":"<rewrite>","response":" corrected', envelope) === '<rewrite> corrected');

    // Envelope audit: joined text is validated with envelopePattern, not the provider pattern.
    // Gemini models routinely prepend a newline to `response`; the audit must accept that.
    check('envelope audit accepts joined with leading newline', auditEnforcement('<rewrite>\ncorrected text here', envelope.envelopePattern));
    check('envelope audit accepts plain joined', auditEnforcement('<rewrite>corrected text here', envelope.envelopePattern));
    check('envelope audit accepts token newline join', auditEnforcement('<rewrite><NL>corrected', envelope.envelopePattern));
    check('envelope audit rejects missing prefix', !auditEnforcement('corrected text here', envelope.envelopePattern));
    check('envelope audit rejects prefix only', !auditEnforcement('<rewrite>', envelope.envelopePattern));
    check('envelope parts audit accepts compliant', auditEnvelopeParts({ prefix: '<rewrite>', response: ' continuation' }, envelope));
    check('envelope parts audit rejects missing prefix', !auditEnvelopeParts({ response: ' continuation' }, envelope));
    check('envelope parts audit rejects empty response', !auditEnvelopeParts({ prefix: '<rewrite>', response: '' }, envelope));
    check('envelope parts audit rejects wrong prefix', !auditEnvelopeParts({ prefix: '<other>', response: ' continuation' }, envelope));
    check('envelope parts audit rejects null parts', !auditEnvelopeParts(null, envelope));
    check('envelope parts audit rejects regex schema', !auditEnvelopeParts({ prefix: 'x', response: 'y' }, buildPrefillSchema('<rewrite>', { minCharsAfterPrefix: 5 })));

    check('compat: openrouter supported', sourceSupportsStructured('openrouter') === 'supported');
    check('compat: native Google uses envelope', sourceSupportsStructured('makersuite') === 'envelope');
    check('compat: custom Gemini uses envelope', sourceSupportsStructured('custom', 'gemini-3.7-flash') === 'envelope');
    check('compat: claude unsupported', sourceSupportsStructured('claude') === 'unsupported');
    check('compat: custom non-Gemini unknown', sourceSupportsStructured('custom', 'some-model') === 'unknown');
    check('compat: empty unknown', sourceSupportsStructured('') === 'unknown');

    return { passed: failures.length === 0, failures };
}
