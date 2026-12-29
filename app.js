'use strict';

/**
 * Markdown viewer for mixed Arabic/English text.
 *
 * The text is turned into HTML by marked, cleaned by DOMPurify, put in the
 * preview, and then every right-to-left block of the preview gets dir="rtl" from
 * the same scan and writer the browser extension uses (BidiDom, BidiApply). The
 * preview itself is left-to-right, so English blocks stay as they are. The editor
 * follows the same typing-direction fix as the extension so switching from an
 * English word to Arabic flips the field to RTL.
 * Everything runs in this page: no network requests, no storage.
 * Needs marked, DOMPurify and the engine files, loaded before this one.
 */
(function () {
  const $ = (id) => document.getElementById(id);
  const src = $('src');
  const out = $('out');
  const main = $('main');
  const narrow = matchMedia('(max-width: 799px)');
  const standalone = matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;

  // Links open in a new tab, without giving the opened page access to this one.
  DOMPurify.addHook('afterSanitizeAttributes', (node) => {
    if (node.tagName === 'A' && node.hasAttribute('href')) {
      node.setAttribute('target', '_blank');
      node.setAttribute('rel', 'noopener noreferrer');
    }
  });

  // Same typing-direction rule as the extension: dir="auto" fixes the whole
  // textarea to its first strong character, so a Latin-first Arabic text stays
  // LTR. setTypingRtl lifts dir="auto" while the field is RTL; clearTyping puts
  // it back once the text is LTR again.
  function syncInputDirection() {
    const verdict = BidiPolicy.decideTyping({
      detected: BidiEngine.detectDirection(src.value),
      computedDirection: getComputedStyle(src).direction,
      applied: BidiApply.isTypingApplied(src),
    });
    if (verdict === 'set-rtl') BidiApply.setTypingRtl(src);
    else if (verdict === 'restore') BidiApply.clearTyping(src);
  }

  function render() {
    syncInputDirection();
    const text = src.value;
    const hasText = text.trim() !== '';
    $('empty').hidden = hasText;
    out.hidden = !hasText;
    if (!hasText) {
      out.replaceChildren();
      return;
    }
    out.innerHTML = DOMPurify.sanitize(marked.parse(text), {
      FORBID_TAGS: ['style', 'form'],
      FORBID_ATTR: ['style'],
    });
    // Scanning needs the preview to be shown: a hidden pane has no layout.
    const { candidates } = BidiDom.scan(out);
    BidiApply.applyRtl(candidates);
  }

  let timer = 0;
  function renderSoon() {
    clearTimeout(timer);
    timer = setTimeout(render, 80);
  }

  function setView(view) {
    main.dataset.view = view;
    for (const button of $('seg').children) {
      button.setAttribute('aria-pressed', String(button.dataset.view === view));
    }
    render();
  }

  function say(message) {
    $('note').textContent = message;
    $('note').hidden = !message;
  }

  src.addEventListener('input', renderSoon);
  src.addEventListener('compositionend', renderSoon);
  src.addEventListener('paste', () => {
    // Pasting into an empty box on a narrow screen: show the result.
    if (narrow.matches && src.value.trim() === '') setTimeout(() => setView('preview'), 100);
  });
  narrow.addEventListener('change', render);
  $('seg').addEventListener('click', (event) => {
    const view = event.target.dataset && event.target.dataset.view;
    if (view) setView(view);
  });

  $('paste').addEventListener('click', async () => {
    say('');
    try {
      src.value = await navigator.clipboard.readText();
      setView('preview');
    } catch (error) {
      say('تعذّرت القراءة من الحافظة. اضغط Ctrl+V داخل مربع الكتابة.');
      setView('edit');
      src.focus();
    }
  });
  $('clear').addEventListener('click', () => {
    say('');
    src.value = '';
    setView('edit');
    src.focus();
  });

  /* ---------- install ---------- */

  let installEvent = null;
  window.addEventListener('beforeinstallprompt', (event) => {
    event.preventDefault();
    installEvent = event;
    $('install').hidden = false;
  });
  $('install').addEventListener('click', async () => {
    if (!installEvent) return;
    installEvent.prompt();
    await installEvent.userChoice;
    installEvent = null;
    $('install').hidden = true;
  });
  window.addEventListener('appinstalled', () => { $('install').hidden = true; });
  const onIos = /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  if (onIos && !standalone) $('iosHint').hidden = false;

  /* ---------- opening a .md file with the installed app ---------- */

  if ('launchQueue' in window) {
    launchQueue.setConsumer(async (params) => {
      if (!params.files.length) return;
      src.value = await (await params.files[0].getFile()).text();
      setView('preview');
    });
  }

  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
  if (matchMedia('(pointer: fine)').matches) src.focus();
  render();
})();
