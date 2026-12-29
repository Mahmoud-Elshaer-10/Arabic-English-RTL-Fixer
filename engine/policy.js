'use strict';

/**
 * Content-script policy: the pure decisions that the content script makes
 * before it touches anything. The module never reads the page; the caller
 * passes plain values in and gets plain values out.
 *
 * Decisions (see tests/content/policy.test.js):
 *   - isExcludedTag: tags whose content is never processed, directly or
 *     through an ancestor;
 *   - isScreenReaderOnlyClass: class tokens that mark text meant for
 *     assistive technology only;
 *   - classifyDisplay: inline, block or other, which tells the caller
 *     whether an element is a text block or a layout container;
 *   - decide: whether a target gets dir="rtl" or is left as it is;
 *   - decideTyping: the same decision for a field while the user types.
 */

(function () {
  /**
   * @typedef {'inline' | 'block' | 'other'} DisplayClass
   * @typedef {'set-rtl' | 'keep'} Decision
   * @typedef {Object} DecisionInput
   * @property {string} detected direction detected from the text
   * @property {string} [computedDirection] direction the element renders with
   */

  /**
   * Tags whose content is never processed: code and preformatted text, script
   * and style holders, embedded and form controls, and non-text content.
   *
   * @type {Set<string>}
   */
  const EXCLUDED_TAGS = new Set([
    'script',
    'style',
    'noscript',
    'template',
    'pre',
    'code',
    'kbd',
    'samp',
    'svg',
    'canvas',
    'math',
    'textarea',
    'input',
    'select',
    'option',
    'iframe',
  ]);

  /**
   * Class tokens that mark screen-reader-only text. They match whole tokens
   * only, so a longer name that contains one of them is not matched.
   *
   * @type {Set<string>}
   */
  const SCREEN_READER_ONLY_CLASSES = new Set(['sr-only', 'visually-hidden']);

  /**
   * Display values that keep the element in the text flow of its parent.
   *
   * @type {Set<string>}
   */
  const INLINE_DISPLAYS = new Set(['inline', 'contents']);

  /**
   * Display values that make the element a text block, the unit that may
   * carry a direction of its own.
   *
   * @type {Set<string>}
   */
  const BLOCK_DISPLAYS = new Set([
    'block',
    'list-item',
    'table-cell',
    'table-caption',
    'flow-root',
    'inline-block',
    '-webkit-box',
  ]);

  /**
   * Input types that hold free text typed by the user. Everything else
   * (password, checkbox, number, date, file...) is left alone.
   *
   * @type {Set<string>}
   */
  const TEXT_INPUT_TYPES = new Set(['text', 'search', 'email', 'url', 'tel']);

  /**
   * True when a tag holds text that must never be processed.
   *
   * @param {string} tagName tag name, in any case
   * @returns {boolean} true when the tag is excluded
   * @throws {TypeError} when the tag name is not a string
   */
  function isExcludedTag(tagName) {
    if (typeof tagName !== 'string') {
      throw new TypeError('isExcludedTag: tagName must be a string');
    }
    return EXCLUDED_TAGS.has(tagName.toLowerCase());
  }

  /**
   * True when a class attribute marks screen-reader-only text. Whole tokens
   * only: a name that merely contains one of the known tokens is not matched.
   *
   * @param {unknown} className raw class attribute value, not always a string
   * @returns {boolean} true when the text is meant for assistive technology
   */
  function isScreenReaderOnlyClass(className) {
    if (typeof className !== 'string' || className === '') return false;
    const tokens = className.split(/\s+/);
    for (const token of tokens) {
      if (SCREEN_READER_ONLY_CLASSES.has(token)) return true;
    }
    return false;
  }

  /**
   * True when an <input> of this type may get dir="auto". Pass the element's
   * normalised type property (an empty string counts as text).
   *
   * @param {string} type input type, in any case
   * @returns {boolean} true for free-text input types, false for the rest
   * @throws {TypeError} when the type is not a string
   */
  function isTextInputType(type) {
    if (typeof type !== 'string') {
      throw new TypeError('isTextInputType: type must be a string');
    }
    const value = type.trim().toLowerCase();
    return value === '' || TEXT_INPUT_TYPES.has(value);
  }

  /**
   * Classifies a display value.
   *
   * Inline elements stay part of their parent flow, block elements carry text
   * of their own, and every other value (flex, grid, table containers, none)
   * is a layout container whose direction must not be changed.
   *
   * @param {string} display display value, in any case
   * @returns {DisplayClass} 'inline', 'block' or 'other'
   * @throws {TypeError} when the display value is not a string
   */
  function classifyDisplay(display) {
    if (typeof display !== 'string') {
      throw new TypeError('classifyDisplay: display must be a string');
    }
    const value = display.trim().toLowerCase();
    if (INLINE_DISPLAYS.has(value)) return 'inline';
    if (BLOCK_DISPLAYS.has(value)) return 'block';
    return 'other';
  }

  /**
   * Decides what to do with a target element.
   *
   * Right-to-left text gets dir="rtl" only when the element does not already
   * render right-to-left. Left-to-right text is never changed.
   *
   * @param {DecisionInput} input decision input
   * @returns {Decision} 'set-rtl' or 'keep'
   * @throws {TypeError} when the input is missing or the detected value is
   *   not exactly 'rtl' or 'ltr'
   */
  function decide(input) {
    if (input === null || typeof input !== 'object') {
      throw new TypeError('decide: an input object is required');
    }
    const detected = input.detected;
    if (detected !== 'rtl' && detected !== 'ltr') {
      throw new TypeError('decide: detected must be exactly "rtl" or "ltr"');
    }
    if (detected === 'ltr') return 'keep';
    return input.computedDirection === 'rtl' ? 'keep' : 'set-rtl';
  }

  /**
   * Decides what to do with a field while the user types in it.
   *
   * Right-to-left text in a field that does not render right-to-left gets the
   * correction; once the text is no longer right-to-left our correction is
   * taken back. Nothing else is ever changed.
   *
   * @param {{detected: string, computedDirection?: string, applied?: boolean}} input
   *   detected: direction of the field's text; computedDirection: direction the
   *   field renders with; applied: our correction is currently on the field
   * @returns {'set-rtl' | 'restore' | 'keep'} what to do
   * @throws {TypeError} when the input is missing or detected is not 'rtl' or 'ltr'
   */
  function decideTyping(input) {
    if (input === null || typeof input !== 'object') {
      throw new TypeError('decideTyping: an input object is required');
    }
    if (input.detected !== 'rtl' && input.detected !== 'ltr') {
      throw new TypeError('decideTyping: detected must be exactly "rtl" or "ltr"');
    }
    if (input.detected === 'ltr') return input.applied ? 'restore' : 'keep';
    if (input.applied) return 'keep';
    return decide(input);
  }

  /* ------------------------------------------------------------------ *
   * Packaging: usable as a plain script and through require()
   * ------------------------------------------------------------------ */

  const BidiPolicy = {
    isExcludedTag,
    isScreenReaderOnlyClass,
    isTextInputType,
    classifyDisplay,
    decide,
    decideTyping,
  };

  if (typeof globalThis !== 'undefined') {
    globalThis.BidiPolicy = BidiPolicy;
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = BidiPolicy;
  }
})();
