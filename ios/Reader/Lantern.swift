import SwiftUI
import WebKit
import AVFoundation

@main
struct LanternApp: App {
    @State private var file: URL?
    var body: some Scene {
        WindowGroup {
            ReaderView(file: $file)
                .onOpenURL { if $0.isFileURL { file = $0 } }
                .onAppear { try? AVAudioSession.sharedInstance().setCategory(.playback, mode: .spokenAudio) }
        }
    }
}
struct ReaderView: UIViewControllerRepresentable {
    @Binding var file: URL?
    func makeUIViewController(context: Context) -> ReaderController { ReaderController() }
    func updateUIViewController(_ controller: ReaderController, context: Context) {
        guard let next = file else { return }
        controller.enqueue(next)
        DispatchQueue.main.async { if file == next { file = nil } }
    }
}

@MainActor
final class ReaderController: UIViewController, WKUIDelegate, WKNavigationDelegate, WKDownloadDelegate {
    private let home = URL(string: "https://lantern-reader-nve.pages.dev/")!
    private var web: WKWebView!
    private var downloads: [ObjectIdentifier: URL] = [:]
    private var pending: [URL] = []
    private var ready = false, importing = false
    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .systemBackground
        let config = WKWebViewConfiguration()
        config.allowsInlineMediaPlayback = true
        config.limitsNavigationsToAppBoundDomains = true
        web = WKWebView(frame: .zero, configuration: config)
        web.navigationDelegate = self; web.uiDelegate = self
        view.addSubview(web)
        web.translatesAutoresizingMaskIntoConstraints = false
        let area = view.safeAreaLayoutGuide
        NSLayoutConstraint.activate([web.topAnchor.constraint(equalTo: area.topAnchor), web.bottomAnchor.constraint(equalTo: area.bottomAnchor), web.leadingAnchor.constraint(equalTo: area.leadingAnchor), web.trailingAnchor.constraint(equalTo: area.trailingAnchor)])
        reload()
    }
    private func reload() { ready = false; web.load(URLRequest(url: home)) }
    func enqueue(_ url: URL) {
        guard url.isFileURL, !pending.contains(url) else { return }
        pending.append(url); importNext()
    }
    private func importNext() {
        guard ready, !importing, !pending.isEmpty, web.url?.host == home.host else { return }
        let file = pending.removeFirst()
        let access = file.startAccessingSecurityScopedResource()
        defer { if access { file.stopAccessingSecurityScopedResource() } }
        guard let size = try? file.resourceValues(forKeys: [.fileSizeKey]).fileSize, size <= 16 * 1024 * 1024,
              let data = try? Data(contentsOf: file) else { message("Open this book with Add files inside Lantern Reader."); return }
        importing = true
        let js = """
        for (let i=0; i<200 && !document.documentElement.dataset.ready; i++) await new Promise(r=>setTimeout(r,50));
        if (!document.documentElement.dataset.ready) throw Error('Not ready');
        const upload = document.getElementById('file'), transfer = new DataTransfer();
        transfer.items.add(new File([Uint8Array.from(atob(bytes), c=>c.charCodeAt(0))],name));
        upload.files = transfer.files;
        await upload.onchange({target:upload});
        """
        web.callAsyncJavaScript(js, arguments:["name":file.lastPathComponent,"bytes":data.base64EncodedString()], in:nil, in:.page) { [weak self] result in
            guard let self else { return }; self.importing = false
            if case .failure = result { self.message("Use Add files to import the book.") }
            self.importNext()
        }
    }
    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) { ready = true; importNext() }
    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = action.request.url else { decisionHandler(.cancel); return }
        if action.shouldPerformDownload && url.scheme == "blob" { decisionHandler(.download); return }
        decisionHandler(url.scheme == "https" && url.host == home.host && url.port == nil ? .allow : .cancel)
    }
    func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) { download.delegate = self }
    func download(_ download: WKDownload, decideDestinationUsing response: URLResponse, suggestedFilename: String, completionHandler: @escaping (URL?) -> Void) {
        let name = URL(fileURLWithPath:suggestedFilename).lastPathComponent
        guard ["mp3", "epub"].contains((name as NSString).pathExtension.lowercased()) else { completionHandler(nil); return }
        let target = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory:true)
        do { try FileManager.default.createDirectory(at:target,withIntermediateDirectories:true) } catch { completionHandler(nil); return }
        let url = target.appendingPathComponent(name)
        downloads[ObjectIdentifier(download)] = url; completionHandler(url)
    }
    func downloadDidFinish(_ download: WKDownload) {
        guard let url = downloads.removeValue(forKey:ObjectIdentifier(download)) else { return }
        let sheet = UIActivityViewController(activityItems:[url], applicationActivities:nil)
        sheet.popoverPresentationController?.sourceView = view
        sheet.popoverPresentationController?.sourceRect = CGRect(x:view.bounds.midX,y:view.bounds.midY,width:1,height:1)
        sheet.completionWithItemsHandler = { _,_,_,_ in try? FileManager.default.removeItem(at:url.deletingLastPathComponent()) }
        present(sheet, animated:true)
    }
    func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
        if let url = downloads.removeValue(forKey:ObjectIdentifier(download)) { try? FileManager.default.removeItem(at:url.deletingLastPathComponent()) }
        message("Could not export the file.")
    }
    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        if (error as NSError).code == NSURLErrorCancelled { return }
        let dialog = UIAlertController(title:"Couldn’t open Lantern Reader", message:"Check your connection and try again.", preferredStyle:.alert)
        dialog.addAction(UIAlertAction(title:"Try again",style:.default) { [weak self] _ in self?.reload() }); present(dialog, animated:true)
    }
    private func message(_ text: String, done: @escaping () -> Void = {}) {
        let alert = UIAlertController(title:"Lantern Reader", message:text, preferredStyle:.alert)
        alert.addAction(UIAlertAction(title:"OK",style:.default) { _ in done() }); present(alert, animated:true)
    }
    func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage text: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping () -> Void) { message(text, done:completionHandler) }
    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage text: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (Bool) -> Void) {
        let alert = UIAlertController(title:"Lantern Reader", message:text, preferredStyle:.alert)
        alert.addAction(UIAlertAction(title:"Cancel",style:.cancel) { _ in completionHandler(false) });alert.addAction(UIAlertAction(title:"OK",style:.default) { _ in completionHandler(true) });present(alert, animated:true)
    }
    func webView(_ webView: WKWebView, runJavaScriptTextInputPanelWithPrompt text: String, defaultText: String?, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (String?) -> Void) {
        let alert = UIAlertController(title:"Lantern Reader", message:text, preferredStyle:.alert)
        alert.addTextField { field in field.text = defaultText;field.isSecureTextEntry = text.localizedCaseInsensitiveContains("password") }
        alert.addAction(UIAlertAction(title:"Cancel",style:.cancel) { _ in completionHandler(nil) });alert.addAction(UIAlertAction(title:"OK",style:.default) { [weak alert] _ in completionHandler(alert?.textFields?.first?.text) });present(alert, animated:true)
    }
}
