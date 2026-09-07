// ui/contextMenu.js — lightweight anchored popover for the Recast long-press menus.
// A single reused DOM node; content is rebuilt on each open (the pass list may
// have changed since last time). Close listeners are attached on open and removed
// on close, so an idle menu costs nothing — no observers, no timers.

const VIEWPORT_MARGIN = 8;
const ANCHOR_GAP = 6;

let _menuEl = null;
let _closeHandlers = null;
let _onSelect = null;

function ensureMenu() {
    if (_menuEl) return _menuEl;
    _menuEl = document.createElement("div");
    _menuEl.id = "recast_context_menu";
    _menuEl.className = "recast-ctx-menu";
    _menuEl.style.display = "none";
    document.body.appendChild(_menuEl);

    // One delegated click for all items, bound once for the node's lifetime
    _menuEl.addEventListener("click", (e) => {
        const item = e.target.closest(".recast-ctx-item");
        if (!item || item.disabled) return;
        const idx = parseInt(item.dataset.idx, 10);
        if (Number.isNaN(idx)) return;
        const cb = _onSelect;
        closeContextMenu();
        if (typeof cb === "function") cb(idx);
    });

    return _menuEl;
}

export function closeContextMenu() {
    if (_closeHandlers) {
        for (const [target, type, fn, opts] of _closeHandlers) {
            target.removeEventListener(type, fn, opts);
        }
        _closeHandlers = null;
    }
    if (!_menuEl) return;
    _menuEl.style.display = "none";
    _menuEl.classList.remove("rc-ctx-open");
    _onSelect = null;
}

export function isContextMenuOpen() {
    return !!_menuEl && _menuEl.style.display !== "none";
}

// items: [{ label, icon?, title?, disabled? }]; onSelect receives the item index.
export function openContextMenu({ anchor, items, header = null, zIndex = 10002, onSelect = null }) {
    if (!anchor || !Array.isArray(items) || items.length === 0) return;
    const menu = ensureMenu();
    closeContextMenu(); // drop any previous open state first

    menu.innerHTML = "";
    if (header) {
        const headerEl = document.createElement("div");
        headerEl.className = "recast-ctx-header";
        headerEl.textContent = header;
        menu.appendChild(headerEl);
    }

    items.forEach((item, idx) => {
        const row = document.createElement("button");
        row.type = "button";
        row.className = "recast-ctx-item";
        row.dataset.idx = String(idx);
        if (item.disabled) row.disabled = true;
        if (item.title) row.title = item.title;
        if (item.icon) {
            const icon = document.createElement("i");
            icon.className = `fa-solid ${item.icon}`;
            row.appendChild(icon);
        }
        const label = document.createElement("span");
        label.textContent = item.label;
        row.appendChild(label);
        menu.appendChild(row);
    });

    _onSelect = onSelect;

    // Measure after content is built, then place: right-aligned to the anchor,
    // below it, flipping above when the viewport lacks room underneath.
    menu.style.display = "flex";
    menu.style.zIndex = String(zIndex);

    const rect = anchor.getBoundingClientRect();
    const menuWidth = menu.offsetWidth;
    const menuHeight = menu.offsetHeight;

    let left = rect.right - menuWidth;
    left = Math.max(VIEWPORT_MARGIN, Math.min(left, window.innerWidth - menuWidth - VIEWPORT_MARGIN));

    const spaceBelow = window.innerHeight - rect.bottom;
    let top;
    if (spaceBelow < menuHeight + VIEWPORT_MARGIN && rect.top > spaceBelow) {
        top = rect.top - menuHeight - ANCHOR_GAP;
    } else {
        top = rect.bottom + ANCHOR_GAP;
    }
    top = Math.max(VIEWPORT_MARGIN, Math.min(top, window.innerHeight - menuHeight - VIEWPORT_MARGIN));

    menu.style.left = `${Math.round(left)}px`;
    menu.style.top = `${Math.round(top)}px`;

    // Open animation on the next frame so the transition plays (transform/opacity
    // only — compositor-friendly, no layout).
    requestAnimationFrame(() => menu.classList.add("rc-ctx-open"));

    const onPointerDownOutside = (e) => {
        if (menu.contains(e.target)) return;
        closeContextMenu();
    };
    const onKeyDown = (e) => {
        if (e.key === "Escape") {
            e.stopPropagation();
            closeContextMenu();
        }
    };
    const onScrollOrResize = () => closeContextMenu();

    document.addEventListener("pointerdown", onPointerDownOutside, true);
    document.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("scroll", onScrollOrResize, true); // capture: inner scrollers too
    window.addEventListener("resize", onScrollOrResize);

    _closeHandlers = [
        [document, "pointerdown", onPointerDownOutside, true],
        [document, "keydown", onKeyDown, true],
        [window, "scroll", onScrollOrResize, true],
        [window, "resize", onScrollOrResize],
    ];
}
