using System;
using System.Diagnostics;
using System.IO;
using System.Windows.Forms;
using System.Reflection;
[assembly: AssemblyTitle("Lantern Reader")]
[assembly: AssemblyProduct("Lantern Reader")]
[assembly: AssemblyVersion("1.0.0.0")]
[assembly: AssemblyDescription("Open Lantern Reader in its own browser app window")]
internal static class Lantern {
    const string Site = "https://lantern-reader-nve.pages.dev/";
    static string Browser() {
        foreach (var binary in new[]{@"Google\Chrome\Application\chrome.exe", @"Microsoft\Edge\Application\msedge.exe"}) {
            foreach (var dir in new[]{Environment.SpecialFolder.ProgramFiles, Environment.SpecialFolder.ProgramFilesX86, Environment.SpecialFolder.LocalApplicationData}) {
                var root = Environment.GetFolderPath(dir);
                if (String.IsNullOrEmpty(root)) continue;
                var file = Path.Combine(root,binary);
                if (File.Exists(file)) return file;
            }
        }
        return null;
    }
    [STAThread] static int Main(string[] args) {
        var browser = Browser();
        var target = browser == null ? new ProcessStartInfo(Site) { UseShellExecute = true } :
            new ProcessStartInfo(browser, "--app=" + Site) { UseShellExecute = false };
        if (args.Length == 1 && args[0] == "--self-test") {
            return browser != null && target.Arguments == "--app=" + Site && File.Exists(browser) ? 0 : 1;
        }
        try { Process.Start(target); return 0; }
        catch (Exception) { MessageBox.Show("Open this address in Chrome or Edge:\n" + Site, "Lantern Reader"); return 1; }
    }
}
