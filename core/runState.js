// core/runState.js — the single owner of ephemeral pipeline-run state.
//
// A run is never persisted in chat metadata; it only protects one async pipeline from
// cancellation, chat switches, and stale Review Changes callbacks. Cancellation is the
// run's AbortController — there is exactly one active run, so aborting it aborts the
// pipeline.
//
// Epoch guard: ST swaps the chat contents IN PLACE on chat load (getChat uses
// chat.splice), so we key on chatId, not on the array reference. When the user
// switches chats mid-run every write must stop — otherwise the pipeline would
// edit/save a *different* chat. Note: two chats with chatId === undefined are
// indistinguishable, but that only happens for unsaved/unnamed chats — practically
// unreachable mid-pipeline.
import { getContext } from "../../../../extensions.js";

let activeRun = null;
let busy = false;

export function createRunSnapshot({ chatId, messageId = null, message = null }) {
    return {
        chatId,
        messageId,
        phase: "generation",
        restored: false,
        controller: new AbortController(),
        // Only the swipe id survives from the pre-run message — the single field the
        // restore path needs; the text itself lives in originalText/originalFullText.
        originalSwipeId: typeof message?.swipe_id === "number" ? message.swipe_id : null,
        originalText: message?.mes ?? "",
        originalFullText: message?.mes ?? "",
        lastSuccessfulText: message?.mes ?? "",
        prefixText: "",
        passes: null,   // what a Retry of this run will re-run
        snapshots: [],  // [chainInput, afterPass1, ...] — step navigation + tail retry
        passNames: [],
        wiCache: null,  // one WI scan per pipeline run, not per pass
    };
}

export function getActiveRun() {
    return activeRun;
}

export function setActiveRun(run) {
    activeRun = run;
}

// End-of-run reset. Every terminal path must go through this: a stale run for a
// previous chat would make isChatSwitched() true forever and block all writes.
export function clearActiveRun() {
    activeRun = null;
    busy = false;
}

export function isBusy() {
    return busy;
}

export function setBusy(value) {
    busy = value;
}

export function isRunCurrent(run) {
    return !!run && activeRun === run && run.chatId === getContext().chatId;
}

export function isRunCancelled(run) {
    return !run || run.controller.signal.aborted;
}

export function cancelActiveRun() {
    activeRun?.controller.abort();
}

export function isChatSwitched() {
    return !!activeRun && getContext().chatId !== activeRun.chatId;
}

// Message lookup that refuses to touch a chat other than the one the run belongs to.
export function getRunMessage(run) {
    if (!isRunCurrent(run) || run.messageId === null) return null;
    return getContext().chat[run.messageId] ?? null;
}

export function getPipelineMsg(mesId) {
    if (isChatSwitched()) {
        console.warn("Recast: chat switched during pipeline — skipping write to avoid corrupting another chat.");
        return null;
    }
    return getContext().chat[mesId];
}
