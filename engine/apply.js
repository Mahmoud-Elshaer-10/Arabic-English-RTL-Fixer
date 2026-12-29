"use strict";

/**
 * Writes and undoes the direction changes. The only file that modifies the page.
 * (The ChatGPT override in chatgpt.js is not a direction change but a CSS
 * stylesheet, so it lives on its own and reuses the adoptedStyleSheets pattern.)
 *
 * Every element we change gets the marker attribute data-bidi-fixer, and what
 * it had before is kept in a WeakMap so that restoring puts the page back
 * exactly as it was. If the site changed dir (or an inline style) after us, the
 * site's value wins and we leave it alone.
 *
 * Four kinds of change:
 *   - dir="rtl" on text blocks (applyRtl), optionally with keepAlign: the block
 *     keeps the physical alignment it had (left for the default "start") through
 *     an inline text-align. Reads happen before any write;
 *   - dir="auto" on fields and editor roots (applyAuto);
 *   - an inline direction: rtl on a field while the user types (setTypingRtl /
 *     clearTyping). It beats the site's own dir, and sites did not rewrite it.
 *     On an editor root it also sets data-bidi-typing, which switches on one
 *     shared stylesheet rule for the editor's direct children and dir="auto"
 *     paragraphs and, when the root renders with unicode-bidi: plaintext (which
 *     ignores direction), an inline unicode-bidi: isolate on the root. The
 *     paragraphs themselves are never written: rich editors rebuild nodes they
 *     own when their attributes change, which made a rewrite loop;
 *   - dir="rtl" chosen by the user on one element (applyManual). It also gets
 *     data-bidi-manual, so the automatic re-processing never undoes it; only
 *     clearManual / resetManual (or restoreAll with includeManual) remove it.
 */
(function () {
  const MARK = "data-bidi-fixer";
  const MANUAL_MARK = "data-bidi-manual";
  const TYPING_MARK = "data-bidi-typing";
  const TYPING_RULE =
    "[" +
    TYPING_MARK +
    '] > *, [' +
    TYPING_MARK +
    '] [dir="auto"] { direction: rtl !important; unicode-bidi: isolate !important; text-align: right !important; }';

  /**
   * @typedef {{previous: string, priority: string, set: string, setPriority: string}} InlineRecord
   *   an inline style we wrote: the value and priority it had, and what we set
   * @typedef {Object} Saved
   * @property {string | null} dir previous dir attribute (null = none)
   * @property {string | null} set the dir value we wrote (null = we wrote none)
   * @property {InlineRecord | null} align text-align we wrote, or null
   * @property {InlineRecord | null} style typing direction we wrote, or null
   * @property {InlineRecord | null} bidi unicode-bidi we wrote on an editor root, or null
   * @property {string | null} typingDir dir="auto" temporarily removed from a textarea
   */

  /** @type {WeakMap<Element, Saved>} */
  const saved = new WeakMap();

  /** @type {CSSStyleSheet | null} */
  let typingSheet = null;

  /** Adds the shared typing stylesheet to the page (once). */
  function ensureTypingSheet() {
    if (!typingSheet) {
      typingSheet = new CSSStyleSheet();
      typingSheet.replaceSync(TYPING_RULE);
    }
    if (!document.adoptedStyleSheets.includes(typingSheet)) {
      document.adoptedStyleSheets = [
        ...document.adoptedStyleSheets,
        typingSheet,
      ];
    }
  }

  /** Removes the shared typing stylesheet when no editor needs it any more. */
  function dropTypingSheetIfIdle() {
    if (!typingSheet || document.querySelector("[" + TYPING_MARK + "]")) return;
    document.adoptedStyleSheets = document.adoptedStyleSheets.filter(
      (s) => s !== typingSheet,
    );
  }

  /**
   * Only "start" and "end" change their physical side when the direction flips.
   *
   * @param {string} computedTextAlign computed text-align of the element
   * @returns {string | null} physical value that keeps today's side, or null
   */
  function physicalAlign(computedTextAlign) {
    if (computedTextAlign === "start") return "left";
    if (computedTextAlign === "end") return "right";
    return null;
  }

  /**
   * Writes an inline style property and returns what it held before.
   *
   * @param {HTMLElement} el element to change
   * @param {string} prop CSS property name
   * @param {string} value value to write
   * @param {string} [priority] '' or 'important'
   * @returns {InlineRecord} the record needed to undo it
   */
  function writeInline(el, prop, value, priority) {
    const record = {
      previous: el.style.getPropertyValue(prop),
      priority: el.style.getPropertyPriority(prop),
      set: value,
      setPriority: priority || "",
    };
    el.style.setProperty(prop, value, priority || "");
    return record;
  }

  /**
   * Undoes writeInline, unless the site changed the property after us.
   *
   * @param {HTMLElement} el element to restore
   * @param {string} prop CSS property name
   * @param {InlineRecord | null} record what writeInline returned
   * @returns {boolean} true when the property was put back
   */
  function undoInline(el, prop, record) {
    if (
      !record ||
      el.style.getPropertyValue(prop) !== record.set ||
      el.style.getPropertyPriority(prop) !== record.setPriority
    )
      return false;
    if (record.previous === "") el.style.removeProperty(prop);
    else el.style.setProperty(prop, record.previous, record.priority);
    if (el.getAttribute("style") === "") el.removeAttribute("style");
    return true;
  }

  /**
   * Shared writer: puts dir="value" on every element, remembering what was there.
   *
   * @param {Element[]} elements elements to change
   * @param {'rtl' | 'auto'} value dir value to write
   * @param {boolean} keepAlign keep the original physical alignment
   * @returns {number} how many elements were changed
   */
  function applyDir(elements, value, keepAlign) {
    // Reads first.
    const work = [];
    for (const el of elements) {
      const dir = el.getAttribute("dir");
      if (el.hasAttribute(MARK) && dir === value) continue; // already ours
      const align = keepAlign
        ? physicalAlign(getComputedStyle(el).textAlign)
        : null;
      work.push({ el, dir, align });
    }

    // Then writes.
    for (const { el, dir, align } of work) {
      const previous = saved.get(el);
      /** @type {Saved} */
      const state = {
        dir,
        set: value,
        align: null,
        style: previous ? previous.style : null,
        bidi: previous ? previous.bidi : null,
        typingDir: previous ? previous.typingDir : null,
      };
      if (align) state.align = writeInline(el, "text-align", align);
      saved.set(el, state);
      el.setAttribute("dir", value);
      el.setAttribute(MARK, "1");
    }
    return work.length;
  }

  /**
   * @param {Element[]} elements text blocks that should render right-to-left
   * @param {{keepAlign?: boolean}} [options] keepAlign: keep the original alignment
   * @returns {number} how many elements were changed
   */
  function applyRtl(elements, options) {
    return applyDir(elements, "rtl", Boolean(options && options.keepAlign));
  }

  /**
   * @param {Element[]} elements fields and editor roots that follow their own text
   * @returns {number} how many elements were changed
   */
  function applyAuto(elements) {
    return applyDir(elements, "auto", false);
  }

  /**
   * @param {Element} el field currently being typed in
   * @returns {boolean} true when our typing direction is on the field
   */
  function isTypingApplied(el) {
    const state = saved.get(el);
    return Boolean(state && state.style);
  }

  /**
   * Makes a field render right-to-left while the user types in it.
   *
   * @param {HTMLElement} el field or editor root
   * @returns {boolean} true when something was written
   */
  function setTypingRtl(el) {
    // A Writing Block editor root (chatgpt.com + .ProseMirror[contenteditable]
    // while the ChatGPT override sheet is active) is exempt: its list direction
    // is owned by the four list rules + the paragraphs' own dir="auto", and a
    // forced root-direction override would leak into nested lists. BidiChatGpt
    // is read at call time (chatgpt.js loads after this file, before the
    // callers), so the guard covers every caller (typing.js and observe.js).
    if (
      typeof BidiChatGpt !== "undefined" &&
      BidiChatGpt.isWritingBlock(el)
    ) {
      return false;
    }
    if (isTypingApplied(el)) return false;
    /** @type {Saved} */
    const state = saved.get(el) || {
      dir: el.getAttribute("dir"),
      set: null,
      align: null,
      style: null,
      bidi: null,
      typingDir: null,
    };
    // On <textarea>, dir="auto" maps to unicode-bidi: plaintext. That makes
    // each paragraph follow its first strong character, so it defeats the
    // inline RTL direction when a sentence starts with Latin text.
    if (el.localName === "textarea" && el.getAttribute("dir") === "auto") {
      state.typingDir = "auto";
      el.removeAttribute("dir");
    }
    state.style = writeInline(el, "direction", "rtl");
    saved.set(el, state);
    el.setAttribute(MARK, "1");
    if (el.isContentEditable) {
      // plaintext takes the paragraph direction from the first strong letter and
      // ignores direction, so a Latin-first Arabic sentence would stay LTR.
      if (getComputedStyle(el).unicodeBidi === "plaintext") {
        state.bidi = writeInline(el, "unicode-bidi", "isolate");
      }
      el.setAttribute(TYPING_MARK, "1");
      ensureTypingSheet();
    }
    return true;
  }

  /**
   * Takes our typing direction back off a field.
   *
   * @param {HTMLElement} el field or editor root
   * @returns {boolean} true when something was undone
   */
  function clearTyping(el) {
    const state = saved.get(el);
    if (!state || !state.style) return false;
    undoInline(el, "direction", state.style);
    undoInline(el, "unicode-bidi", state.bidi);
    state.style = null;
    state.bidi = null;
    el.removeAttribute(TYPING_MARK);
    dropTypingSheetIfIdle();
    if (state.typingDir != null) {
      // Restore only if the site has not supplied a replacement dir meanwhile.
      if (!el.hasAttribute("dir")) el.setAttribute("dir", state.typingDir);
      state.typingDir = null;
    }
    if (state.set === null) {
      el.removeAttribute(MARK);
      saved.delete(el);
    }
    return true;
  }

  /**
   * Puts one element back as it was before we changed it.
   *
   * @param {Element} el element carrying our mark
   * @returns {{restored: number, siteChanged: number}} what happened to its dir
   */
  function restoreOne(el) {
    const result = { restored: 0, siteChanged: 0 };
    const state = saved.get(el) || {
      dir: null,
      set: "rtl",
      align: null,
      style: null,
      bidi: null,
      typingDir: null,
    };
    if (
      state.typingDir !== null &&
      state.typingDir !== undefined &&
      !el.hasAttribute("dir")
    ) {
      el.setAttribute("dir", state.typingDir);
    }
    if (state.set !== null) {
      if (el.getAttribute("dir") === state.set) {
        if (state.dir === null) el.removeAttribute("dir");
        else el.setAttribute("dir", state.dir);
        result.restored = 1;
      } else {
        result.siteChanged = 1;
      }
    }
    undoInline(el, "text-align", state.align);
    undoInline(el, "direction", state.style);
    undoInline(el, "unicode-bidi", state.bidi);
    el.removeAttribute(TYPING_MARK);
    el.removeAttribute(MANUAL_MARK);
    el.removeAttribute(MARK);
    saved.delete(el);
    return result;
  }

  /**
   * @param {ParentNode} [root] subtree to restore (default: document)
   * @param {{preserveTyping?: boolean, includeManual?: boolean}} [options]
   *   preserveTyping: leave active typing overrides in place;
   *   includeManual: also undo elements the user changed by hand (kept by default)
   * @returns {{restored: number, siteChanged: number}} counters
   */
  function restoreAll(root, options) {
    let restored = 0;
    let siteChanged = 0;
    const base = root || document;
    const elements = [];
    if (base.nodeType === 1 && /** @type {Element} */ (base).hasAttribute(MARK))
      elements.push(base);
    elements.push(...base.querySelectorAll("[" + MARK + "]"));
    for (const el of elements) {
      if (!(options && options.includeManual) && el.hasAttribute(MANUAL_MARK)) continue;
      if (options && options.preserveTyping) {
        const state = saved.get(el);
        if (state && state.style) continue;
      }
      const result = restoreOne(el);
      restored += result.restored;
      siteChanged += result.siteChanged;
    }
    dropTypingSheetIfIdle();
    return { restored, siteChanged };
  }

  /**
   * Makes one element right-to-left by the user's choice. It stays that way
   * until clearManual or resetManual, whatever the automatic pass decides.
   *
   * @param {Element} el element picked by the user
   */
  function applyManual(el) {
    applyDir([el], "rtl", false);
    el.setAttribute(MANUAL_MARK, "1");
  }

  /**
   * @param {Element} el element to test
   * @returns {boolean} true when the user changed this element by hand
   */
  function isManual(el) {
    return el.hasAttribute(MANUAL_MARK);
  }

  /**
   * Undoes the user's change on one element.
   *
   * @param {Element} el element changed by applyManual
   */
  function clearManual(el) {
    if (!isManual(el)) return;
    restoreOne(el);
    dropTypingSheetIfIdle();
  }

  /** @returns {number} how many manual changes were undone */
  function resetManual() {
    const elements = Array.from(document.querySelectorAll("[" + MANUAL_MARK + "]"));
    for (const el of elements) restoreOne(el);
    dropTypingSheetIfIdle();
    return elements.length;
  }

  /** @returns {boolean} true when at least one element is currently changed by us */
  function isApplied() {
    return document.querySelector("[" + MARK + "]") !== null;
  }

  const BidiApply = {
    applyRtl,
    applyAuto,
    isTypingApplied,
    setTypingRtl,
    clearTyping,
    restoreAll,
    applyManual,
    isManual,
    clearManual,
    resetManual,
    isApplied,
  };
  if (typeof globalThis !== "undefined") globalThis.BidiApply = BidiApply;
  if (typeof module !== "undefined" && module.exports)
    module.exports = BidiApply;
})();
