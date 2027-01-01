# iOS development project

This is a development build, not an App Store listing. The reader runs in a domain-limited WKWebView with Files document handling, a spoken-audio session and native sharing for EPUB and MP3 exports. Files handoff is limited to 16 MB; use Add files for larger books. Browser and app storage are separate.

On macOS with Xcode and XcodeGen: run `xcodegen generate` in this directory, then open LanternReader.xcodeproj. The manual CI workflow builds only for Simulator. For distribution, confirm the bundle ID is available, select the enrolled developer team, test on devices, archive and upload from Xcode. Never commit certificates or profiles.

Before submission test local voice downloads, file import, exporting, account deletion, background controls, offline restart and interruptions on real devices. Ensure background audio runs only for genuine playback, not silent keep-alive; the web app uses silence during buffering, locked pauses and preparation and needs platform review. Verify native functionality, accessibility, privacy, third-party licensing and encryption disclosures. Review is not guaranteed.
