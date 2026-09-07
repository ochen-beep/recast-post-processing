// chatScroll.js — keep the chat scroll position where the user put it while the
// pipeline writes to the message DOM.
//
// Two tools:
// - isUserAtBottom(): whether the user is effectively at the bottom of the chat.
//   Guards *our own* autoscrolls (stream rendering), so following the stream stays
//   automatic but scrolled-away reading is never yanked back down.
// - pinChatScroll(ms): freezes the scroll position for a moment. Needed for updates
//   that end in MESSAGE_EDITED — other extensions react to that event and scroll the
//   chat themselves (memory extensions, etc.), and calls we don't make can't be
//   guarded, only reverted.
//
// Zero cost at rest: listeners exist only while a pin is active (a couple of
// seconds at most) and are removed on release — no observers, no idle timers.

const BOTTOM_THRESHOLD_PX = 50;

// Every element that can be the active chat scroller: #chat itself first (ST scrolls
// it directly — starting at parentElement misses the real scroller), then any
// scrollable ancestor (custom themes wrap #chat differently), then the document.
function collectChatScrollers() {
    const scrollers = [];
    const push = (el) => {
        if (el && !scrollers.includes(el)) scrollers.push(el);
    };

    const chat = document.getElementById("chat");
    if (chat) {
        push(chat);
        let el = chat.parentElement;
        while (el && el !== document.body) {
            const overflowY = window.getComputedStyle(el).overflowY;
            if (overflowY === "auto" || overflowY === "scroll") push(el);
            el = el.parentElement;
        }
    }
    push(document.scrollingElement || document.documentElement);

    return scrollers;
}

// False only when some actually-scrollable container shows we are away from the bottom.
export function isUserAtBottom() {
    for (const el of collectChatScrollers()) {
        const scrollable = el.clientHeight > 0 && el.scrollHeight > el.clientHeight + 1;
        if (scrollable && (el.scrollHeight - el.scrollTop - el.clientHeight) > BOTTOM_THRESHOLD_PX) {
            return false;
        }
    }
    return true;
}

let pin = null; // { scrollers: [{ el, top }], timer, release }

export function pinChatScroll(durationMs = 2000) {
    if (isUserAtBottom()) return; // the user is following along — nothing to hold

    const scrollers = collectChatScrollers()
        .filter(el => el.clientHeight > 0 && el.scrollHeight > el.clientHeight + 1)
        .map(el => ({ el, top: el.scrollTop }));
    if (scrollers.length === 0) return;

    // Re-pinning refreshes the held positions and extends the timer, so a long
    // pipeline stays protected without ever holding longer than durationMs after
    // its last update.
    if (pin) {
        for (const s of scrollers) {
            const held = pin.scrollers.find(h => h.el === s.el);
            if (held) held.top = s.top;
            else pin.scrollers.push(s);
        }
        clearTimeout(pin.timer);
        pin.timer = setTimeout(pin.release, durationMs);
        return;
    }

    // Revert anything that moves a held scroller. Comparing before writing breaks
    // the event feedback loop (a revert fires another scroll event).
    const onScroll = () => {
        if (!pin) return;
        for (const s of pin.scrollers) {
            if (s.el.scrollTop !== s.top) s.el.scrollTop = s.top;
        }
    };

    // Any direct user input releases the pin instantly — user intent wins.
    const SCROLL_KEYS = ["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " ", "Space"];
    const onUserInput = (e) => {
        if (e.type === "keydown" && !SCROLL_KEYS.includes(e.key)) return;
        pin.release();
    };

    function release() {
        if (!pin) return;
        clearTimeout(pin.timer);
        window.removeEventListener("scroll", onScroll, true);
        window.removeEventListener("wheel", onUserInput, true);
        window.removeEventListener("pointerdown", onUserInput, true);
        window.removeEventListener("keydown", onUserInput, true);
        pin = null;
    }

    pin = { scrollers, timer: setTimeout(release, durationMs), release };

    // Capture phase: scroll events don't bubble, and user input must be caught
    // before anything stops it.
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("wheel", onUserInput, true);
    window.addEventListener("pointerdown", onUserInput, true);
    window.addEventListener("keydown", onUserInput, true);
}
