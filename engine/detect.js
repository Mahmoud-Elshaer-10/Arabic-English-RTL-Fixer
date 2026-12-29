"use strict";

/**
 * Direction-detection engine.
 *
 * Decides the reading direction of a mixed Arabic/Latin text block and reports
 * the counts that produced the decision. The engine is pure: it never touches
 * the page, never alters the text it is given, and has no dependencies.
 *
 * Rules (see tests/engine/detect.test.js):
 *   1. No Arabic words        -> 'ltr'
 *   2. First strong is Arabic -> 'rtl'
 *   3. First strong is Latin  -> 'rtl' when Arabic words >= Latin words, else 'ltr'
 *      (context: when the caller says the surrounding container is right-to-left,
 *      'rtl' already when twice the Arabic words reach the Latin words, so a
 *      heading such as "SQL Editor (Arabic words SQL)" inside an Arabic message
 *      follows the message)
 *      A Latin-first sentence is also 'rtl' when it holds an Arabic core word,
 *      a capitalized Latin term, more Arabic words than prose Latin words, and
 *      a clean bridge: an Arabic word outside parentheses, followed by terms
 *      only, then another Arabic word outside parentheses (as in
 *      "Gemini 4 Hydrogen اجتاز Tool Calling أساسي"). This
 *      separates an Arabic sentence with technical terms from an English
 *      sentence holding an Arabic phrase, without a word list.
 *
 * Ignored in the counts only (the caller's text is never modified): fenced code
 * blocks, inline code, links and e-mail addresses. Digits, diacritics and
 * tatweel never form a word of their own.
 */

(function () {
  /**
   * @typedef {'rtl' | 'ltr'} Direction
   * @typedef {'arabic' | 'latin' | null} StrongScript
   * @typedef {Object} Analysis
   * @property {number} arabicWords number of Arabic words in the counted text
   * @property {number} latinWords number of Latin words in the counted text
   * @property {StrongScript} firstStrong script of the first strong character
   * @property {number} arabicCoreWords Arabic words outside balanced parentheses
   * @property {number} latinProseWords Latin words that start lowercase or open a line
   * @property {number} latinTerms capitalized Latin words inside a line
   * @property {boolean} cleanBridge Arabic outside parentheses, terms only,
   *   then Arabic outside parentheses again
   */

  /* ------------------------------------------------------------------ *
   * Character classes
   * ------------------------------------------------------------------ */

  /**
   * Arabic-script letter, by code point.
   *
   * A narrow whitelist: only letters qualify. Arabic punctuation, signs,
   * digits, tashkeel and tatweel are excluded, so they never count as a word
   * and never act as a strong character.
   *
   * @param {number} cp code point
   * @returns {boolean} true when the code point is an Arabic letter
   */
  function isArabicLetter(cp) {
    if (cp >= 0x0620 && cp <= 0x063f) return true; // Arabic letters and marks
    if (cp >= 0x0641 && cp <= 0x064a) return true; // Arabic letters
    if (cp >= 0x066e && cp <= 0x066f) return true; // Arabic letters
    if (cp >= 0x0671 && cp <= 0x06d3) return true; // Arabic letters, Persian, Urdu
    if (cp === 0x06d5) return true; // Arabic letter ae
    if (cp >= 0x06e5 && cp <= 0x06e6) return true; // Arabic letters
    if (cp >= 0x06ee && cp <= 0x06ef) return true; // Arabic letters
    if (cp >= 0x06fa && cp <= 0x06ff) return true; // Arabic letters
    if (cp >= 0x0750 && cp <= 0x077f) return true; // Arabic Supplement
    if (cp >= 0x0870 && cp <= 0x088e) return true; // Arabic Extended-B
    if (cp >= 0x08a0 && cp <= 0x08c9) return true; // Arabic Extended-A
    if (cp >= 0xfb50 && cp <= 0xfbb1) return true; // Presentation Forms-A
    if (cp >= 0xfbd3 && cp <= 0xfd3d) return true; // Presentation Forms-A
    if (cp >= 0xfd50 && cp <= 0xfd8f) return true; // Presentation Forms-A
    if (cp >= 0xfd92 && cp <= 0xfdc7) return true; // Presentation Forms-A
    if (cp >= 0xfdf0 && cp <= 0xfdfb) return true; // Presentation Forms-A
    if (cp >= 0xfe70 && cp <= 0xfe74) return true; // Presentation Forms-B
    if (cp >= 0xfe76 && cp <= 0xfefc) return true; // Presentation Forms-B
    return false;
  }

  /**
   * Marks allowed inside an Arabic word without splitting it: tatweel (0640),
   * harakat (064B-065F) and superscript alef (0670).
   *
   * @param {number} cp code point
   * @returns {boolean} true when the code point is an Arabic word mark
   */
  function isArabicMark(cp) {
    return cp === 0x0640 || (cp >= 0x064b && cp <= 0x065f) || cp === 0x0670;
  }

  /**
   * Latin letter: ASCII letters plus the Latin-1 Supplement and Latin Extended
   * blocks (00C0-024F), without the multiplication and division signs.
   *
   * @param {number} cp code point
   * @returns {boolean} true when the code point is a Latin letter
   */
  function isLatinLetter(cp) {
    if (cp >= 0x41 && cp <= 0x5a) return true;
    if (cp >= 0x61 && cp <= 0x7a) return true;
    if (cp < 0x00c0 || cp > 0x024f) return false;
    if (cp === 0x00d7) return false; // multiplication sign
    if (cp === 0x00f7) return false; // division sign
    return true;
  }

  /**
   * Whether a Latin word starts with a capital letter. Using the case mapping
   * covers the accented and extended Latin letters without a hand-written
   * list; uncased letters count as lowercase (prose).
   *
   * @param {number} cp code point starting a Latin word
   * @returns {boolean} true when the letter is uppercase
   */
  function isUpperLatin(cp) {
    const ch = String.fromCodePoint(cp);
    return ch !== ch.toLowerCase();
  }

  /**
   * Whitespace, as understood by the link and e-mail scanners.
   *
   * @param {number} cp code point
   * @returns {boolean} true when the code point is whitespace
   */
  function isSpace(cp) {
    if (cp === 0x20) return true;
    if (cp >= 0x09 && cp <= 0x0d) return true;
    if (cp === 0xa0 || cp === 0x1680) return true;
    if (cp >= 0x2000 && cp <= 0x200a) return true;
    if (cp === 0x2028 || cp === 0x2029) return true;
    if (cp === 0x202f || cp === 0x205f || cp === 0x3000) return true;
    return false;
  }

  /**
   * True when a link may start at this position, that is when the previous
   * character is not a letter, a digit or an underscore.
   *
   * @param {string} text the text being scanned
   * @param {number} index candidate position
   * @returns {boolean} true when the position starts a new token
   */
  function isTokenStart(text, index) {
    if (index <= 0) return true;
    const prev = text.charCodeAt(index - 1);
    if (prev >= 0x41 && prev <= 0x5a) return false; // A-Z
    if (prev >= 0x61 && prev <= 0x7a) return false; // a-z
    if (prev >= 0x30 && prev <= 0x39) return false; // 0-9
    if (prev === 0x5f) return false; // _
    return true;
  }

  /* ------------------------------------------------------------------ *
   * Noise removal (counting copy only - the input is never modified)
   * ------------------------------------------------------------------ */

  /**
   * Replaces every fenced code block, including its fences, with a space.
   * An unclosed fence is kept as plain text.
   *
   * @param {string} text source text
   * @returns {string} text without fenced code blocks
   */
  function removeFencedCode(text) {
    const fence = "```";
    let out = "";
    let cursor = 0;
    for (;;) {
      const open = text.indexOf(fence, cursor);
      if (open === -1) break;
      const close = text.indexOf(fence, open + fence.length);
      if (close === -1) {
        // Unclosed fence: keep the marker and carry on.
        out += text.slice(cursor, open + fence.length);
        cursor = open + fence.length;
        continue;
      }
      out += text.slice(cursor, open);
      out += " ";
      cursor = close + fence.length;
    }
    return out + text.slice(cursor);
  }

  /**
   * Replaces every inline code span with a space. An unclosed backtick keeps the
   * rest of the text intact instead of swallowing it.
   *
   * @param {string} text source text
   * @returns {string} text without inline code spans
   */
  function removeInlineCode(text) {
    let out = "";
    let cursor = 0;
    for (;;) {
      const open = text.indexOf("`", cursor);
      if (open === -1) break;
      const close = text.indexOf("`", open + 1);
      if (close === -1) break; // Unclosed backtick: leave the remainder untouched.
      out += text.slice(cursor, open);
      out += " ";
      cursor = close + 1;
    }
    return out + text.slice(cursor);
  }

  /**
   * Replaces every link with a space. Links are http:// and https:// addresses
   * and addresses that start with www.
   *
   * The next position of each marker is computed once and kept; a marker is
   * searched again only after the cursor has moved past its position, so a text
   * with many links costs one pass, not one pass per link.
   *
   * @param {string} text source text
   * @returns {string} text without links
   */
  function removeLinks(text) {
    const markers = ["http://", "https://", "www."];
    const length = text.length;
    let out = "";
    let cursor = 0;

    /** @type {number[]} next usable position of each marker, -1 when none */
    const next = [];
    for (const marker of markers) {
      let at = text.indexOf(marker);
      while (at !== -1 && !isTokenStart(text, at)) {
        at = text.indexOf(marker, at + 1);
      }
      next.push(at);
    }

    for (;;) {
      let start = -1;
      for (const at of next) {
        if (at !== -1 && (start === -1 || at < start)) start = at;
      }
      if (start === -1) break;

      let end = start;
      while (end < length && !isSpace(text.charCodeAt(end))) end++;
      out += text.slice(cursor, start);
      out += " ";
      cursor = end;

      // Re-search only the markers the cursor has passed.
      for (let k = 0; k < markers.length; k++) {
        if (next[k] === -1 || next[k] >= cursor) continue;
        let at = text.indexOf(markers[k], cursor);
        while (at !== -1 && !isTokenStart(text, at)) {
          at = text.indexOf(markers[k], at + 1);
        }
        next[k] = at;
      }
    }
    return out + text.slice(cursor);
  }

  /**
   * Replaces every e-mail address with a space.
   *
   * The text is read once, token by token (a token is a run of non-whitespace
   * characters). A token is an address when it holds an '@' that is not its
   * first character and a '.' somewhere after that '@'. Every character is
   * visited exactly once, so the cost is linear however many '@' a token has.
   * Tokens that are not addresses (for example "@name" mentions) are kept.
   *
   * @param {string} text source text
   * @returns {string} text without e-mail addresses
   */
  function removeEmails(text) {
    const length = text.length;
    let out = "";
    let cursor = 0; // everything before cursor is already emitted
    let i = 0;

    while (i < length) {
      while (i < length && isSpace(text.charCodeAt(i))) i++;
      if (i >= length) break;

      const start = i;
      let hasAt = false; // an '@' that is not the first character of the token
      let dotAfterAt = false;
      while (i < length && !isSpace(text.charCodeAt(i))) {
        const code = text.charCodeAt(i);
        if (code === 0x40) {
          if (i > start) hasAt = true;
        } else if (code === 0x2e && hasAt) {
          dotAfterAt = true;
        }
        i++;
      }

      if (hasAt && dotAfterAt) {
        out += text.slice(cursor, start);
        out += " ";
        cursor = i;
      }
    }
    return out + text.slice(cursor);
  }

  /**
   * Builds the copy that is counted: code, links and e-mail addresses are
   * hidden from the counts only, the caller's text stays untouched.
   *
   * @param {string} text source text
   * @returns {string} the counted copy
   */
  function countedCopy(text) {
    return removeEmails(removeLinks(removeInlineCode(removeFencedCode(text))));
  }

  /* ------------------------------------------------------------------ *
   * Public API
   * ------------------------------------------------------------------ */

  /**
   * Counts the Arabic and Latin words of a text and reports its first strong
   * character. Code, links and e-mail addresses are ignored in the counts.
   *
   * @param {string} text text to analyse
   * @returns {Analysis} word counts and first strong script
   * @throws {TypeError} when the text is not a string
   */
  function analyze(text) {
    if (typeof text !== "string") {
      throw new TypeError("analyze: text must be a string");
    }

    const source = countedCopy(text);
    let arabicWords = 0;
    let latinWords = 0;
    /** @type {StrongScript} */
    let firstStrong = null;
    let arabicCoreWords = 0;
    let latinProseWords = 0;
    let cleanBridge = false;
    let atLineHead = true;
    let parenDepth = 0;
    // 0 before the first Arabic word, 1 inside an Arabic run,
    // 2 after a Latin word that follows Arabic (the bridge).
    let bridgeState = 0;
    let bridgeStartCore = false;
    let proseBridge = false;
    let index = 0;

    while (index < source.length) {
      const cp = source.codePointAt(index);
      const width = cp > 0xffff ? 2 : 1;

      if (isLatinLetter(cp)) {
        const prose = atLineHead || !isUpperLatin(cp);
        latinWords += 1;
        if (prose) latinProseWords += 1;
        if (firstStrong === null) firstStrong = "latin";
        if (bridgeState === 1) bridgeState = 2;
        if (prose && bridgeState >= 1) proseBridge = true;
        atLineHead = false;
        index += width;
        while (index < source.length) {
          const next = source.codePointAt(index);
          if (!isLatinLetter(next)) break;
          index += next > 0xffff ? 2 : 1;
        }
        continue;
      }

      if (isArabicLetter(cp)) {
        arabicWords += 1;
        if (parenDepth === 0) arabicCoreWords += 1;
        if (firstStrong === null) firstStrong = "arabic";
        // Only a new Arabic run after a terms-only bridge whose Arabic end
        // points are both outside parentheses qualifies.
        if (bridgeState === 2 && !proseBridge && bridgeStartCore && parenDepth === 0) {
          cleanBridge = true;
        }
        bridgeState = 1;
        bridgeStartCore = parenDepth === 0;
        proseBridge = false;
        atLineHead = false;
        index += width;
        while (index < source.length) {
          const next = source.codePointAt(index);
          if (!isArabicLetter(next) && !isArabicMark(next)) break;
          index += next > 0xffff ? 2 : 1;
        }
        continue;
      }

      if (cp === 0x28) parenDepth += 1; // '('
      if (cp === 0x29 && parenDepth > 0) parenDepth -= 1; // ')'
      if (cp === 0x0a || cp === 0x0d) atLineHead = true;
      index += width;
    }

    return {
      arabicWords,
      latinWords,
      firstStrong,
      arabicCoreWords,
      latinProseWords,
      latinTerms: latinWords - latinProseWords,
      cleanBridge,
    };
  }

  /**
   * Detects the reading direction of a text block.
   *
   * @param {string} text text to inspect
   * @param {{parentRtl?: boolean}} [options] parentRtl: the container the text sits
   *   in renders right-to-left; it only matters for Latin-first text with some
   *   Arabic, where it lowers the bar from "as many Arabic as Latin words" to
   *   "twice the Arabic words reach the Latin words"
   * @returns {Direction} 'rtl' or 'ltr'
   * @throws {TypeError} when the text is not a string
   */
  function detectDirection(text, options) {
    const result = analyze(text);
    if (result.arabicWords === 0) return "ltr";
    if (result.firstStrong === "arabic") return "rtl";
    if (result.firstStrong === "latin") {
      if (result.arabicWords >= result.latinWords) return "rtl";
      if (
        result.arabicCoreWords >= 1 &&
        result.latinTerms >= 1 &&
        result.arabicWords > result.latinProseWords &&
        result.cleanBridge
      ) {
        return "rtl";
      }
      const parentRtl = Boolean(options && options.parentRtl);
      return parentRtl && result.arabicWords * 2 >= result.latinWords ? "rtl" : "ltr";
    }
    return "ltr";
  }

  /* ------------------------------------------------------------------ *
   * Packaging: usable as a plain script and through require()
   * ------------------------------------------------------------------ */

  const BidiEngine = { detectDirection, analyze };

  if (typeof globalThis !== "undefined") {
    globalThis.BidiEngine = BidiEngine;
  }

  if (typeof module !== "undefined" && module.exports) {
    module.exports = BidiEngine;
  }
})();
