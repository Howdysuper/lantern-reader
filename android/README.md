# Android development project

Trusted Web Activity using Android Browser Helper. Requires a compatible browser. Use JDK 21, Android SDK 37, build tools 36.0.0 and Gradle 9.3.1. Open this directory in Android Studio or run `gradle :app:bundleRelease` here with ANDROID_HOME set. The release bundle is intentionally unsigned.

Before Google Play submission:

1. Confirm the package name, enroll the app in Play App Signing, and sign an upload bundle with a private upload key kept out of Git.
2. Put the SHA-256 fingerprint of the **Play app signing certificate**, not the upload key, in the example below. Serve the result as JSON at https://lantern-reader-nve.pages.dev/.well-known/assetlinks.json without a redirect. Add that path to the publish script's static file list so deployments keep it. Do not publish placeholder values. Without verification the browser may show a toolbar.
3. Verify a Play-installed build on Android, including file import, audio controls, deletion and offline use. Complete the Play listing, privacy and data safety forms and required testing before production.

```json
[{
  "relation": ["delegate_permission/common.handle_all_urls"],
  "target": {"namespace":"android_app","package_name":"io.github.howdysuper.lanternreader","sha256_cert_fingerprints":["REPLACE_WITH_PLAY_SIGNING_CERTIFICATE_SHA256"]}
}]
```
