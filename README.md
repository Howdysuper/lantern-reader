# Lantern Reader

**[Open Lantern Reader](https://lantern-reader-nve.pages.dev/)** · [Windows download](https://github.com/Howdysuper/lantern-reader/releases/latest) · [Listen to Heart](docs/number-sample.mp3) · [Privacy and deletion](PRIVACY.md)

Turn your own books into spoken chapters. Open the sample, press Play and switch between a plain reading and a performance with different voices for dialogue. No account is needed to read or listen.

![Lantern Reader showing its included sample The Night Lift](docs/desktop.png)

## Install

- **Windows, macOS, Linux or ChromeOS:** open [the reader](https://lantern-reader-nve.pages.dev/) in Chrome or Edge. Choose **Install app** when offered, or install the site from the browser menu. The installed web app runs in its own window.
- **Windows shortcut:** the [portable launcher](https://github.com/Howdysuper/lantern-reader/releases/latest) opens the same site in a Chrome or Edge app window. It is unsigned and does not install a separate browser or contain the voice model. Prefer the install option above if Windows does not recognize the publisher.
- **Android:** open the reader in Chrome, then choose **Add to Home screen** and **Install**.
- **iPhone or iPad:** open the reader in Safari, tap **Share**, then **Add to Home Screen**. Open it from that icon before importing your books.

These are direct distribution options, not app-store listings. Use the same browser profile to return to your library. Keep a backup of your books.

## Start listening

1. Choose **Add files**, **Add a folder**, or **Paste text**. Use DRM-free EPUB, TXT, Markdown, DOCX, HTML, or a ZIP of chapters you have permission to read.
2. Pick a voice in **Voice settings**. Try Heart for narration and Bella for dialogue. Change names, playback speed and pauses to suit a book. Large numbers are spoken in words without changing the printed page.
3. Press Play. Click any line to jump to it. On a keyboard, Space pauses and the arrow keys step between lines.
4. For offline listening, download the studio voice pack while online. Allow roughly 150 MB on phones or up to 390 MB on computers, plus storage for books and generated audio. **Prepare** can render chapters ahead. Browser voices may need a network connection.
5. Set **Stop playing** to minutes or chapters. A paused minute timer resumes with playback. After it expires, Play starts a fresh countdown. Select **Never** to disable it.

**Updates:** check from Voice settings, then choose **Update app** when ready. Close other reader windows first. Checking alone does not stop playback.

**Optional sync is limited.** The hosted service has five account slots in total, not five per reader. It may be full. Local reading, importing and voice playback still work. Signed-in users can sync books, settings and progress, and optionally audio. Passwords cannot be reset. [Data and deletion](PRIVACY.md).

## Run your own copy

Use Node.js 26. From a fresh checkout:

```sh
node setup.mjs
node --test test/run.mjs test/sync.mjs test/core.mjs
node server.mjs
```

Open http://localhost:4820. The local server binds to loopback. It supplies the headers needed for the audio engine. It does not run cloud accounts or service-worker updates. On Windows, **Start Reader.cmd** starts the server after setup.

The setup script downloads the runtime files listed in [the manifest](vendor/manifest.json) from the hosted reader and checks each SHA-256 digest. It does not fetch your books. Use `node setup.mjs --check` to verify them without a download. Model files and voice profiles are fetched later when needed. [Third-party notices](THIRD_PARTY.md).

For a separate Cloudflare Pages deployment, copy `wrangler.example.toml` to `wrangler.toml`. Set your own project name, D1 and KV bindings, initialize D1 with `schema.sql` and supply a logged-in Wrangler 4 installation via `npm install --no-save wrangler@4` or the WRANGLER path to its JS entry point. Review account limits before accepting users. Run `node publish.mjs` only to deploy to your project. For previews, configure separate preview storage first. Do not commit live bindings or credentials.

[Windows source](desktop/) · [Android project](android/) · [iOS project](ios/) · [Report a problem](https://github.com/Howdysuper/lantern-reader/issues)

Please leave books, account details and private screenshots out of public issues.
