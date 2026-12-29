# Markdown viewer (PWA)

A single-page app that shows Markdown with correct direction for mixed Arabic/English text.
It bundles a copy of the BiDi engine (`engine/detect.js`, `policy.js`, `dom.js`, `apply.js`) so the `pwa/` folder is completely self-contained and works offline without any other part of the repository.
Everything runs in the page: no network requests for your text, nothing stored.

- Markdown: [marked](https://github.com/markedjs/marked), cleaned with [DOMPurify](https://github.com/cure53/DOMPurify) (copies and licenses in `vendor/`).
- Run locally: serve this `pwa/` folder over `http://localhost` (for example `npx serve .` from this folder) and open the shown URL once so the service worker caches all files. After that, disable the server / go offline and the installed app still opens and works.
- Deploy: serve this folder over HTTPS (e.g. GitHub Pages from this folder or a subfolder). All paths are relative, so it works at any base URL.
- Offline details: `sw.js` precaches every file (HTML, CSS, JS, engine, vendor, icons, manifest) on install, uses network-first with `cache: 'no-cache'` revalidation (so GitHub Pages' `max-age=600` never serves a stale build) and falls back to the cached app shell offline. Bump `CACHE` when releasing changes to force all clients onto the new copy; old caches are deleted on activation.
- Update a library: `npm i <name>@latest` in a scratch folder, check `npm audit`, copy `marked/lib/marked.umd.js` or `dompurify/dist/purify.min.js` into `vendor/`.
