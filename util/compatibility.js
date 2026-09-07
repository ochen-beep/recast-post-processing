// Compatibility module for other extensions

// IMPORTS
import { getContext } from "../../../../extensions.js";

// VARIABLES
const LOG_PREFIX = "[Recast Compatibility]";

let isSteppedThinkingActive = false; // Stepped Thinking specific variables

// INIT
// Initializes listeners for specific extension events to prevent conflicts
export async function initCompatibilityListeners(onHideNextAiMessageReArm) {
    const st = getContext();
    if (!st || !st.eventSource) return;

    // ST 1.18.0 removed the GENERATION_MUTEX_* events (replaced by SimpleMutex in extensions.js),
    // and Stepped Thinking is not installed. Don't hang dead listeners or wait 5s for nothing.
    if (!st.event_types?.GENERATION_MUTEX_CAPTURED || !st.event_types?.GENERATION_MUTEX_RELEASED) {
        console.warn(`${LOG_PREFIX} GENERATION_MUTEX events not present in this SillyTavern build. Compatibility mode is inactive.`);
        return;
    }

    // Wait for other extensions (e.g. Stepped Thinking) to register their mutex events before hooking them.
    await new Promise(resolve => setTimeout(resolve, 5000));

    // Listen for Stepped Thinking mutex capture
    st.eventSource.on('GENERATION_MUTEX_CAPTURED', () => {
        isSteppedThinkingActive = true;
    });

    // Listen for Stepped Thinking mutex release
    st.eventSource.on('GENERATION_MUTEX_RELEASED', () => {
        isSteppedThinkingActive = false;
        if (typeof onHideNextAiMessageReArm === 'function') {
            onHideNextAiMessageReArm();
        }
    });

    // Success
    console.warn(`${LOG_PREFIX} Initialized.`);
}

// EVENT CHECKS
/**
 * Checks if the stream intercept should be skipped due to other active extensions
 * @param {boolean} compatibilityModeEnabled - Whether compatibility mode is enabled in settings
 * @returns {boolean} True if it should be skipped
 */
export function shouldSkipStreamIntercept(compatibilityModeEnabled) {
    if (!compatibilityModeEnabled) return;

    if (isSteppedThinkingRunning()) {
        console.warn(`${LOG_PREFIX} [shouldSkipStreamIntercept] true because [isSteppedThinkingRunning].`);
        return true;
    }
    return false;
}

/**
 * Checks if MESSAGE_RECEIVED should be ignored due to other active extensions
 * @param {boolean} compatibilityModeEnabled - Whether compatibility mode is enabled in settings
 * @returns {boolean} True if it should be ignored
 */
export function shouldIgnoreMessageReceived(compatibilityModeEnabled) {
    if (!compatibilityModeEnabled) return;

    if (isSteppedThinkingRunning()) {
        console.warn(`${LOG_PREFIX} [shouldIgnoreMessageReceived] true because [isSteppedThinkingRunning].`);
        return true;
    }
    return false;
}

// Bool Stuff
export function isSteppedThinkingRunning() { // Checks if Stepped Thinking generation is currently active
    return isSteppedThinkingActive;
}
