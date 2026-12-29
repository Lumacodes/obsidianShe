"use strict";

/**
 * Pure DOM Solarized Osaka Vivid floating menu.
 * Replaces Obsidian's `Menu` (which delegates to macOS white native NSMenu when nativeMenus=true)
 * and native HTML `<select>` controls so every dropdown and context menu matches the dark theme.
 */

let activeCloseFn = null;

function closeActiveNexusMenu() {
  if (typeof activeCloseFn === "function") {
    activeCloseFn();
    activeCloseFn = null;
  }
}

function showNexusMenu({ anchorEl = null, event = null, items = [] } = {}) {
  closeActiveNexusMenu();
  if (!items || !items.length || typeof document === "undefined") return null;

  const menuEl = document.createElement("div");
  menuEl.className = "nexus-menu-popover";
  menuEl.setAttribute("role", "menu");
  menuEl.tabIndex = -1;

  const actionBtns = [];
  let selectedIdx = -1;

  const highlight = (idx) => {
    actionBtns.forEach((b, i) => b.classList.toggle("is-active", i === idx));
    selectedIdx = idx;
  };

  for (const item of items) {
    if (!item || item.type === "separator") {
      const sep = document.createElement("div");
      sep.className = "nexus-menu-sep";
      menuEl.appendChild(sep);
      continue;
    }

    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `nexus-menu-item${item.checked ? " is-checked" : ""}${item.danger ? " is-danger" : ""}`;
    btn.disabled = Boolean(item.disabled);
    btn.setAttribute("role", "menuitem");

    const checkSpan = document.createElement("span");
    checkSpan.className = "nexus-menu-check";
    checkSpan.textContent = item.checked ? "✓" : "";
    btn.appendChild(checkSpan);

    const labelSpan = document.createElement("span");
    labelSpan.className = "nexus-menu-label";
    labelSpan.textContent = String(item.title || "");
    btn.appendChild(labelSpan);

    if (item.meta) {
      const metaSpan = document.createElement("span");
      metaSpan.className = "nexus-menu-meta";
      metaSpan.textContent = String(item.meta);
      btn.appendChild(metaSpan);
    }

    if (!item.disabled && typeof item.onClick === "function") {
      const idx = actionBtns.length;
      actionBtns.push(btn);
      btn.addEventListener("mouseenter", () => highlight(idx));
      btn.addEventListener("click", (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        closeActiveNexusMenu();
        item.onClick(ev);
      });
    }

    menuEl.appendChild(btn);
  }

  document.body.appendChild(menuEl);

  // Position cleanly within viewport bounds
  const vw = window.innerWidth || 1200;
  const vh = window.innerHeight || 800;
  let x = 16;
  let y = 16;
  if (anchorEl && typeof anchorEl.getBoundingClientRect === "function") {
    const r = anchorEl.getBoundingClientRect();
    x = r.left;
    y = r.bottom + 4;
  } else if (event && typeof event.clientX === "number") {
    x = event.clientX;
    y = event.clientY;
  }

  menuEl.style.left = `${x}px`;
  menuEl.style.top = `${y}px`;
  const mr = menuEl.getBoundingClientRect();
  if (mr.right > vw - 8) {
    menuEl.style.left = `${Math.max(8, vw - mr.width - 8)}px`;
  }
  if (mr.bottom > vh - 8) {
    const aboveY = anchorEl ? anchorEl.getBoundingClientRect().top - mr.height - 4 : y - mr.height;
    menuEl.style.top = `${Math.max(8, aboveY)}px`;
  }

  const onOutsidePointer = (ev) => {
    if (!menuEl.contains(ev.target)) {
      closeActiveNexusMenu();
    }
  };
  const onKeyDown = (ev) => {
    if (ev.key === "Escape") {
      ev.preventDefault();
      ev.stopPropagation();
      closeActiveNexusMenu();
    } else if (ev.key === "ArrowDown" && actionBtns.length) {
      ev.preventDefault();
      highlight((selectedIdx + 1) % actionBtns.length);
    } else if (ev.key === "ArrowUp" && actionBtns.length) {
      ev.preventDefault();
      highlight((selectedIdx - 1 + actionBtns.length) % actionBtns.length);
    } else if (ev.key === "Enter" && selectedIdx >= 0 && actionBtns[selectedIdx]) {
      ev.preventDefault();
      actionBtns[selectedIdx].click();
    }
  };
  const onBlurOrScroll = () => closeActiveNexusMenu();

  setTimeout(() => {
    document.addEventListener("mousedown", onOutsidePointer, true);
    document.addEventListener("contextmenu", onOutsidePointer, true);
    document.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("blur", onBlurOrScroll);
  }, 0);

  activeCloseFn = () => {
    document.removeEventListener("mousedown", onOutsidePointer, true);
    document.removeEventListener("contextmenu", onOutsidePointer, true);
    document.removeEventListener("keydown", onKeyDown, true);
    window.removeEventListener("blur", onBlurOrScroll);
    menuEl.remove();
  };

  menuEl.focus({ preventScroll: true });
  return closeActiveNexusMenu;
}

module.exports = { showNexusMenu, closeActiveNexusMenu };
