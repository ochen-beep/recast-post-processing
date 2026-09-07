// util/longPress.js — delegated long-press (hold) gesture helper.
// One code path for mouse and touch via Pointer Events (iOS Safari 13.2+).
// All listeners live on document, so elements injected later — e.g. buttons
// cloned from #message_template on every chat re-render — are covered without
// per-element wiring.
//
// Interaction contract:
// - short tap/click: untouched (existing click handlers keep working)
// - hold ~500ms (mouse or touch): onLongPress(element)
// - right-click (mouse) or Menu/Shift+F10 key (keyboard): onLongPress(element)
//   — the free keyboard-accessible path (WCAG: normal click stays the simple path)
//
// On touch, hold the button with CSS (see .recast-msg-btn / #recast_diff_retry):
//   user-select: none; -webkit-touch-callout: none; touch-action: manipulation;
// without those, iOS fires pointercancel early (selection loupe hijacks the gesture).

export function initLongPress(selector, onLongPress, { delay = 500, slop = 10 } = {}) {
    let press = null; // { x, y, pointerId, timer }
    let lastPointerType = null;
    let suppressClickUntil = 0;

    const matches = (target) => (target instanceof Element ? target.closest(selector) : null);

    const cancel = () => {
        if (press) {
            clearTimeout(press.timer);
            press = null;
        }
    };

    document.addEventListener("pointerdown", (e) => {
        if (e.button !== 0) return; // right button arrives via contextmenu instead
        const el = matches(e.target);
        if (!el) return;
        cancel();
        lastPointerType = e.pointerType;
        const x = e.clientX;
        const y = e.clientY;
        press = {
            x,
            y,
            pointerId: e.pointerId,
            timer: setTimeout(() => {
                press = null;
                suppressClickUntil = performance.now() + 500;
                onLongPress(el);
            }, delay),
        };
    }, { passive: true });

    // Finger wandered beyond the slop radius (scroll/drag intent) — drop the hold.
    document.addEventListener("pointermove", (e) => {
        if (!press || e.pointerId !== press.pointerId) return;
        const dx = e.clientX - press.x;
        const dy = e.clientY - press.y;
        if (dx * dx + dy * dy > slop * slop) cancel();
    }, { passive: true });

    document.addEventListener("pointerup", (e) => {
        if (press && e.pointerId === press.pointerId) cancel();
    }, { passive: true });

    // System gesture took over the pointer stream (scroll, zoom) — drop the hold.
    document.addEventListener("pointercancel", (e) => {
        if (press && e.pointerId === press.pointerId) cancel();
    }, { passive: true });

    // After a hold fires, the browser still emits a click on release — eat it so
    // the plain-click action (run the full pipeline) doesn't also trigger. Capture
    // phase + stopImmediatePropagation also keeps ST's outside-click handler from
    // collapsing the .extraMesButtons row on the same press.
    document.addEventListener("click", (e) => {
        if (performance.now() < suppressClickUntil && matches(e.target)) {
            e.preventDefault();
            e.stopImmediatePropagation();
        }
    }, { capture: true });

    // Desktop right-click and keyboard Menu key open the menu directly. On touch
    // this is the synthetic menu Android fires after a hold — our timer already
    // handled it, so just swallow the native one.
    document.addEventListener("contextmenu", (e) => {
        const el = matches(e.target);
        if (!el) return;
        e.preventDefault();
        cancel();
        if (lastPointerType === "touch") return;
        onLongPress(el);
    });
}
