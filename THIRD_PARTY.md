# Runtime credits

The manifest pins runtime assets by hash rather than checking large browser libraries and weights into Git. Each dependency remains under its own terms.

- [Kokoro-82M](https://huggingface.co/hexgrad/Kokoro-82M) by hexgrad, [ONNX model and voices](https://huggingface.co/onnx-community/Kokoro-82M-v1.0-ONNX), [kokoro-js](https://github.com/hexgrad/kokoro) (Apache-2.0, see [license](vendor/LICENSE-kokoro-js.txt)). Lantern repacks the vocoder weights at half precision for its WebAssembly core. See core/extract.py.
- [ONNX Runtime Web](https://github.com/microsoft/onnxruntime) (MIT; [license](https://github.com/microsoft/onnxruntime/blob/main/LICENSE) and [other notices](https://github.com/microsoft/onnxruntime/blob/main/ThirdPartyNotices.txt)).
- [LAME](https://lame.sourceforge.io/) via [lamejs](https://github.com/gideonstele/lamejs), loaded as a separate JavaScript module ([notice](vendor/LICENSE-lamejs.txt), [LGPL](https://www.gnu.org/licenses/lgpl-3.0.html)).
- [Literata](https://github.com/google/fonts/tree/main/ofl/literata) and [Schibsted Grotesk](https://github.com/google/fonts/tree/main/ofl/schibstedgrotesk) (SIL Open Font License 1.1).
- Android builds use [Android Browser Helper](https://github.com/GoogleChrome/android-browser-helper) and AndroidX (Apache-2.0).

Before redistributing runtime binaries, review the complete upstream licenses, corresponding source and notices, including transitive dependencies. This repository does not relicense third-party works.
