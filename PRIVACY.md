# Lantern Reader: privacy and deleting your data

This page covers the [hosted reader](https://lantern-reader-nve.pages.dev/) and the Windows launcher that opens it. Other deployments have their own operators.

### Reading on one device

No account is required. Imported books, position, settings and generated audio are stored in your browser profile. The Windows launcher opens the hosted reader and does not manage a separate library. Clearing site data can erase your only local copy. Keep the originals or use **Save as EPUB**.

### Speech and network requests

The studio voices generate speech on your device. To load the app or download voice files your browser contacts Cloudflare Pages and Hugging Face or their delivery networks. They receive normal request information such as your IP address. Using a browser or system voice can send the text being spoken to that voice provider. Use a downloaded studio voice if you want local speech. The app does not include advertising or third-party analytics scripts.

### Optional accounts

Signing in enables sync. The service uses Cloudflare D1 and KV. Book content, reading position, shared settings and optional audio are encrypted on the device for sync. The server still processes account names, authentication records, a wrapped encryption key, session and item identifiers, timestamps, item sizes, and hashed network addresses for abuse prevention. A session cookie keeps you signed in. A password reset is not available. Sign out before sharing a device; signing out alone does not remove your local books.

### Delete an account or a book

1. Open [Lantern Reader](https://lantern-reader-nve.pages.dev/) online. On a phone choose **Chapters**. Sign in to the account if necessary.
2. Choose **Account**, then **Delete account**. Enter the password in the reader to confirm. This requests removal of the account, sessions and synced items. Local books on each device stay there. Hosting providers may retain backups or operational records under their own policies.
3. To remove a local book, select it and choose **Delete book**. When signed in, deletions can sync. To erase everything from one browser, sign out first and clear that browser's site data for lantern-reader-nve.pages.dev. Repeat on other devices if needed. This also removes downloaded voices and unsynced work.

For non-sensitive help, use the [issue tracker](https://github.com/Howdysuper/lantern-reader/issues). Issues are public. Never post passwords, book text, personal identifiers or other private data. For security issues use the project's private vulnerability reporting option if available.
