"use strict";

/**
 * Reads the page and decides which text blocks should receive dir="rtl".
 *
 * Read-only: nothing here changes the page (apply.js does the writing), so all
 * style reads happen before any write. Needs BidiEngine (direction detection)
 * and BidiPolicy (exclusions and decisions), loaded before this file.
 *
 * How a block is found: every text node walks up through inline elements to its
 * nearest non-inline ancestor. When that ancestor is a block-level box it is the
 * text's block; a flex/grid/table container is left alone because dir on it would
 * reverse its layout. All text that resolves to the same block is joined and
 * handed to the engine. Class names and DOM structure are never used.
 *
 * Fields: when the page has Arabic text, text inputs, textareas and the root of
 * each contenteditable editor are returned too (they get dir="auto", never their
 * children). Fields that already carry a dir attribute are left alone.
 *
 * Known limit (measured later): text inside an excluded descendant that is itself
 * a block (pre, textarea, editor) is not looked at when judging a container.
 */
(function () {
  // Cheap superset of the Arabic-script ranges, used only to skip pages and
  // blocks that cannot contain Arabic. BidiEngine is the exact authority.
  const MAYBE_ARABIC =
    /[\u0600-\u06FF\u0750-\u077F\u0870-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]/;
  const HAS_NON_SPACE = /\S/;

  /**
   * @typedef {Object} Block
   * @property {Element} el the block-level element
   * @property {string[]} texts text of the nodes that belong to it, in order
   * @property {boolean} hasArabic some text node may contain Arabic
   * @property {'container' | null} skip why this block may never be changed
   * @property {boolean} rtl the engine detected RTL
   */

  /**
   * @param {Element} el element to test
   * @returns {boolean} true when the element itself must not be processed
   */
  function isExcludedItself(el) {
    return (
      BidiPolicy.isExcludedTag(el.localName) ||
      BidiPolicy.isScreenReaderOnlyClass(el.getAttribute("class")) ||
      el.isContentEditable
    );
  }

  /**
   * True when the element or any ancestor is excluded. Results are memoised so
   * each element is examined once per scan.
   *
   * @param {Element} el element to test
   * @param {Map<Element, boolean>} memo shared cache
   * @returns {boolean} true when text inside this element must be ignored
   */
  function isExcluded(el, memo) {
    const path = [];
    let result = false;
    for (let cur = el; cur; cur = cur.parentElement) {
      const known = memo.get(cur);
      if (known !== undefined) {
        result = known;
        break;
      }
      path.push(cur);
      if (isExcludedItself(cur)) {
        result = true;
        break;
      }
    }
    for (const el2 of path) memo.set(el2, result);
    return result;
  }

  /**
   * Finds the block a text node belongs to, starting from its parent element.
   *
   * @param {Element} start parent element of the text node
   * @param {Map<Element, {el: Element, skip: 'container' | null} | null>} memo shared cache
   * @returns {{el: Element, skip: 'container' | null} | null} the block, or null when none
   */
  function resolveBlock(start, memo) {
    const path = [];
    let found = null;
    for (let el = start; el; el = el.parentElement) {
      const known = memo.get(el);
      if (known !== undefined) {
        found = known;
        break;
      }
      path.push(el);
      const kind = BidiPolicy.classifyDisplay(getComputedStyle(el).display);
      if (kind === "inline") continue;
      found = { el, skip: kind === "block" ? null : "container" };
      break;
    }
    for (const el of path) memo.set(el, found);
    return found;
  }

  /**
   * @param {Element} el candidate block
   * @returns {boolean} true when the element is really shown to the user
   */
  function isRendered(el) {
    if (
      typeof el.checkVisibility === "function" &&
      !el.checkVisibility({ visibilityProperty: true })
    ) {
      return false;
    }
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  /**
   * True for the elements that hold what the user types: text inputs (not
   * password and other types), textareas and the root of a contenteditable
   * editor (never its children).
   *
   * @param {Element} el element to test
   * @returns {boolean} true when the element is a text field or an editor root
   */
  function isField(el) {
    const tag = el.localName;
    if (tag === "input") return BidiPolicy.isTextInputType(el.type);
    if (tag === "textarea") return true;
    return (
      el.isContentEditable &&
      !(el.parentElement && el.parentElement.isContentEditable)
    );
  }

  /**
   * The field an input event came from.
   *
   * @param {EventTarget | null} target event target
   * @returns {Element | null} the field or editor root, or null
   */
  function fieldRootOf(target) {
    if (!target || target.nodeType !== 1) return null;
    let el = /** @type {Element} */ (target);
    while (
      el.isContentEditable &&
      el.parentElement &&
      el.parentElement.isContentEditable
    ) {
      el = el.parentElement;
    }
    return isField(el) ? el : null;
  }

  /**
   * Finds the fields that may get dir="auto": the fields (see isField) that do
   * not carry a dir attribute already.
   *
   * @param {ParentNode} base subtree to search
   * @returns {Element[]} fields to change
   */
  function findFields(base) {
    const fields = [];
    if (
      base.nodeType === 1 &&
      base.matches("input, textarea, [contenteditable]")
    ) {
      const el = /** @type {Element} */ (base);
      if (!el.hasAttribute("dir") && isField(el)) fields.push(el);
    }
    for (const el of base.querySelectorAll(
      "input, textarea, [contenteditable]",
    )) {
      if (!el.hasAttribute("dir") && isField(el)) fields.push(el);
    }
    return fields;
  }

  /**
   * Gets the smallest enclosing text block to re-scan after a DOM mutation.
   * Starting at the changed element and walking out through inline boxes keeps
   * all text in its block together when a streaming renderer changes one span.
   *
   * @param {Node} node changed node or mutation target
   * @returns {Element | null} enclosing block/container to scan
   */
  function scanRootOf(node) {
    let el =
      node.nodeType === 1 ? /** @type {Element} */ (node) : node.parentElement;
    for (; el; el = el.parentElement) {
      const kind = BidiPolicy.classifyDisplay(getComputedStyle(el).display);
      if (kind !== "inline") return el;
    }
    return null;
  }

  /**
   * Scans a subtree and returns the elements that should get dir="rtl" and,
   * when the page has Arabic text, the fields that should get dir="auto".
   *
   * @param {Node} [root] subtree to scan (default: document.body)
   * @returns {{candidates: Element[], fields: Element[], stats: Object, hidden: Element[]}}
   *   elements to change, counters, and the right-to-left blocks skipped because
   *   they were not shown (they may be shown later without any text change)
   */
  function scan(root) {
    const started = performance.now();
    const base = root || document.body;
    const stats = {
      textNodes: 0,
      excludedTextNodes: 0,
      blocks: 0,
      rtlBlocks: 0,
      candidates: 0,
      fields: 0,
      skippedContainer: 0,
      skippedRoot: 0,
      skippedMixed: 0,
      skippedHidden: 0,
      ms: 0,
      hasArabic: false,
    };
    const hidden = [];
    const done = (candidates, fields) => {
      stats.candidates = candidates.length;
      stats.fields = fields.length;
      stats.ms = Math.round((performance.now() - started) * 10) / 10;
      return { candidates, fields, stats, hidden };
    };
    if (!base) return done([], []);

    // Pass 1: text only. A page with no possible Arabic costs one text walk.
    const nodes = [];
    let anyArabic = false;
    const walker = document.createTreeWalker(base, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const value = node.nodeValue;
      if (!value || !HAS_NON_SPACE.test(value)) continue;
      nodes.push(node);
      if (!anyArabic && MAYBE_ARABIC.test(value)) anyArabic = true;
    }
    stats.textNodes = nodes.length;
    if (!anyArabic) return done([], []);

    // Pass 2: group text nodes by block.
    const excludedMemo = new Map();
    const blockMemo = new Map();
    /** @type {Map<Element, Block>} */
    const blocks = new Map();
    for (const node of nodes) {
      const parent = node.parentElement;
      if (!parent || isExcluded(parent, excludedMemo)) {
        stats.excludedTextNodes++;
        continue;
      }
      const target = resolveBlock(parent, blockMemo);
      if (!target) continue;
      let block = blocks.get(target.el);
      if (!block) {
        block = {
          el: target.el,
          texts: [],
          hasArabic: false,
          skip: target.skip,
          rtl: false,
        };
        blocks.set(target.el, block);
      }
      block.texts.push(node.nodeValue);
      if (!block.hasArabic && MAYBE_ARABIC.test(node.nodeValue))
        block.hasArabic = true;
    }
    stats.blocks = blocks.size;

    // Pass 3: detect, then mark every ancestor that has a non-RTL block below it.
    // Such an ancestor must not get dir, because its children would inherit it.
    // The same pass notes whether the page really has Arabic letters (the cheap
    // test above also accepts Arabic digits and punctuation).
    const hasNonRtlBelow = new Set();
    let pageHasArabic = false;
    /** @type {Map<Element, boolean>} parent direction, read once per parent */
    const parentRtlMemo = new Map();
    const parentIsRtl = (el) => {
      const parent = el.parentElement;
      if (!parent) return false;
      let known = parentRtlMemo.get(parent);
      if (known === undefined) {
        known = getComputedStyle(parent).direction === "rtl";
        parentRtlMemo.set(parent, known);
      }
      return known;
    };
    for (const block of blocks.values()) {
      if (block.hasArabic) {
        const text = block.texts.join("");
        let direction = BidiEngine.detectDirection(text);
        // A mixed line that mostly has Latin words (a heading like "SQL Editor
        // (Arabic words)") follows an RTL container; the parent is read only
        // for the blocks that have Arabic and were just judged left-to-right.
        if (direction === "ltr" && parentIsRtl(block.el)) {
          direction = BidiEngine.detectDirection(text, { parentRtl: true });
        }
        block.rtl = direction === "rtl";
        if (
          !pageHasArabic &&
          (block.rtl || BidiEngine.analyze(text).arabicWords > 0)
        )
          pageHasArabic = true;
      }
      if (block.rtl) {
        stats.rtlBlocks++;
        continue;
      }
      for (
        let up = block.el.parentElement;
        up && !hasNonRtlBelow.has(up);
        up = up.parentElement
      ) {
        hasNonRtlBelow.add(up);
      }
    }
    stats.hasArabic = pageHasArabic;

    // Pass 4: decide.
    const candidates = [];
    for (const block of blocks.values()) {
      if (!block.rtl) continue;
      if (block.skip === "container") {
        stats.skippedContainer++;
        continue;
      }
      if (block.el === document.body || block.el === document.documentElement) {
        stats.skippedRoot++;
        continue;
      }
      if (hasNonRtlBelow.has(block.el)) {
        stats.skippedMixed++;
        continue;
      }
      const verdict = BidiPolicy.decide({
        detected: "rtl",
        computedDirection: getComputedStyle(block.el).direction,
      });
      if (verdict !== "set-rtl") continue;
      if (!isRendered(block.el)) {
        stats.skippedHidden++;
        hidden.push(block.el);
        continue;
      }
      candidates.push(block.el);
    }
    // Pass 5: an inline element the site marked dir="auto" or "ltr" inside an
    // RTL block (YouTube titles) isolates its text by the first strong letter,
    // so dir on the block alone does not help. Give it dir="rtl" too when its
    // own text is right-to-left.
    const have = new Set(candidates);
    for (const block of blocks.values()) {
      if (
        !block.rtl ||
        block.skip ||
        block.el === document.body ||
        block.el === document.documentElement ||
        hasNonRtlBelow.has(block.el)
      )
        continue;
      for (const el of block.el.querySelectorAll('[dir="auto"], [dir="ltr"]')) {
        if (have.has(el) || isExcluded(el, excludedMemo)) continue;
        const style = getComputedStyle(el);
        if (style.direction === "rtl") continue;
        if (BidiPolicy.classifyDisplay(style.display) !== "inline") continue;
        if (BidiEngine.detectDirection(el.textContent || "") !== "rtl")
          continue;
        if (!isRendered(el)) continue;
        candidates.push(el);
        have.add(el);
      }
    }
    return done(candidates, pageHasArabic ? findFields(base) : []);
  }

  const BidiDom = {
    scan,
    scanRootOf,
    findFields,
    isField,
    fieldRootOf,
    isRendered,
  };
  BidiDom.MAYBE_ARABIC = MAYBE_ARABIC;
  if (typeof globalThis !== "undefined") globalThis.BidiDom = BidiDom;
  if (typeof module !== "undefined" && module.exports) module.exports = BidiDom;
})();
