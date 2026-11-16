// Archive · Archive.cs · added in M1
// Tiny launcher. It does what a shortcut would do, minus the console window:
//   1. make sure the local Archive server is running (start `node server.js` hidden if not)
//   2. open Helium in app mode with its own profile, signed in via the launch key
// Compiled locally by build-launcher.bat (csc.exe from .NET Framework 4, C# 5 syntax).
// No network access beyond 127.0.0.1, no registry, no persistence.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Net;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;

[assembly: AssemblyTitle("Archive launcher")]
[assembly: AssemblyDescription("Starts the local Archive server and opens its window")]
[assembly: AssemblyProduct("Archive")]
[assembly: AssemblyVersion("1.0.0.0")]

static class Launcher
{
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    static extern IntPtr FindWindow(string className, string windowTitle);
    [DllImport("user32.dll")]
    static extern bool SetForegroundWindow(IntPtr hWnd);
    [DllImport("user32.dll")]
    static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
    [DllImport("user32.dll")]
    static extern bool IsIconic(IntPtr hWnd);

    [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
    static extern void SHChangeNotify(int wEventId, uint uFlags, string dwItem1, IntPtr dwItem2);

    const int SHCNE_DRIVEREMOVED = 0x00000080;
    const uint SHCNF_PATHW = 0x0005;
    const uint SHCNF_FLUSH = 0x1000;

    static string logPath;

    [STAThread]
    static int Main(string[] args)
    {
        string baseDir = AppDomain.CurrentDomain.BaseDirectory;
        logPath = Path.Combine(baseDir, "data", "logs", "launcher.log");

        // Called by the server after it unmounts X:. Explorer can keep a red-X
        // "gdrive-encrypted (X:)" ghost until a drive-remove notification arrives.
        if (args.Length >= 1 && args[0] == "--drive-removed")
        {
            if (args.Length < 2)
            {
                Log("--drive-removed needs a drive letter");
                return 1;
            }
            try
            {
                string drive = args[1];
                if (drive.Length == 2 && drive[1] == ':') drive += "\\";
                SHChangeNotify(SHCNE_DRIVEREMOVED, SHCNF_PATHW | SHCNF_FLUSH, drive, IntPtr.Zero);
                Log("SHChangeNotify DRIVEREMOVED " + drive);
                return 0;
            }
            catch (Exception ex)
            {
                Log("Drive-removed notification failed: " + ex);
                return 1;
            }
        }

        bool createdNew;
        using (Mutex mutex = new Mutex(true, "Local\\Archive.Launcher.7f3a", out createdNew))
        {
            if (!createdNew)
            {
                Log("Another launcher instance is already running; exiting.");
                return 0;
            }
            try
            {
                return Run(baseDir);
            }
            catch (Exception ex)
            {
                Log("Unexpected error: " + ex);
                Fail("Archive could not start.\n\n" + ex.Message);
                return 1;
            }
        }
    }

    static int Run(string baseDir)
    {
        Dictionary<string, object> cfg = LoadConfig(baseDir);
        int port = GetInt(cfg, "port", 47831);
        string browser = GetStr(cfg, "browserPath", "");
        string profile = GetStr(cfg, "profileDir", Path.Combine(baseDir, "profile")).TrimEnd('\\');
        string node = GetStr(cfg, "nodePath", "node");
        string serverJs = Path.Combine(baseDir, "server.js");

        if (!File.Exists(serverJs))
        {
            Fail("server.js was not found next to Archive.exe:\n" + serverJs);
            return 1;
        }
        if (browser.Length == 0 || !File.Exists(browser))
        {
            Fail("Browser not found:\n" + browser + "\n\nFix \"browserPath\" in config.json.");
            return 1;
        }

        string hello = Hello(port);
        bool serverWasUp = hello != null;
        bool windowOpen = serverWasUp && hello.Contains("\"windowOpen\":true");

        if (!serverWasUp)
        {
            ProcessStartInfo psi = new ProcessStartInfo();
            psi.FileName = node;
            psi.Arguments = "\"" + serverJs + "\"";
            psi.WorkingDirectory = baseDir;
            psi.UseShellExecute = false;
            psi.CreateNoWindow = true;

            Process server;
            try
            {
                server = Process.Start(psi);
            }
            catch (Exception ex)
            {
                Fail("Could not start Node (\"" + node + "\").\n\n" + ex.Message +
                     "\n\nInstall Node.js or set \"nodePath\" in config.json.");
                return 1;
            }
            Log("Started server, pid " + server.Id);

            DateTime deadline = DateTime.UtcNow.AddSeconds(60);
            bool up = false;
            while (DateTime.UtcNow < deadline)
            {
                if (Hello(port) != null) { up = true; break; }
                if (server.HasExited)
                {
                    // It may have exited because another Archive server already owns the port.
                    if (Hello(port) != null) { up = true; break; }
                    Fail("The Archive server stopped right after starting (exit code " + server.ExitCode +
                         ").\n\nSee data\\logs (archive-*.log, startup-error.log), or run\n  node server.js --doctor\nin a terminal.");
                    return 1;
                }
                Thread.Sleep(250);
            }
            if (!up)
            {
                Fail("The Archive server did not answer within 60 seconds.\n\nSee data\\logs, or run\n  node server.js --doctor");
                return 1;
            }
        }

        if (windowOpen && FocusExistingWindow())
        {
            Log("Brought the existing window to the front.");
            return 0;
        }

        string keyFile = Path.Combine(baseDir, "data", "launch.key");
        string key = null;
        for (int i = 0; i < 20 && string.IsNullOrEmpty(key); i++)
        {
            try { key = File.ReadAllText(keyFile).Trim(); }
            catch (Exception) { Thread.Sleep(150); }
        }
        if (string.IsNullOrEmpty(key))
        {
            Fail("Could not read data\\launch.key. The server may have stopped; try again.");
            return 1;
        }

        Directory.CreateDirectory(profile);
        string url = "http://127.0.0.1:" + port + "/launch?k=" + key;

        ProcessStartInfo b = new ProcessStartInfo();
        b.FileName = browser;
        b.Arguments = "--app=" + url + " --user-data-dir=\"" + profile + "\" --no-first-run --no-default-browser-check";
        b.UseShellExecute = false;
        Process.Start(b);
        Log("Opened window.");
        return 0;
    }

    static string Hello(int port)
    {
        try
        {
            HttpWebRequest req = (HttpWebRequest)WebRequest.Create("http://127.0.0.1:" + port + "/api/hello");
            req.Timeout = 1500;
            req.ReadWriteTimeout = 1500;
            req.Proxy = null;
            req.KeepAlive = false;
            using (WebResponse resp = req.GetResponse())
            using (StreamReader r = new StreamReader(resp.GetResponseStream(), Encoding.UTF8))
            {
                string body = r.ReadToEnd();
                return body.Contains("\"app\":\"archive\"") ? body : null;
            }
        }
        catch (Exception)
        {
            return null;
        }
    }

    // App-mode windows are Chromium top-level windows titled "Archive" (the page title never changes).
    static bool FocusExistingWindow()
    {
        IntPtr h = FindWindow("Chrome_WidgetWin_1", "Archive");
        if (h == IntPtr.Zero) return false;
        if (IsIconic(h)) ShowWindow(h, 9); // SW_RESTORE
        SetForegroundWindow(h);
        return true;
    }

    static Dictionary<string, object> LoadConfig(string baseDir)
    {
        string text = File.ReadAllText(Path.Combine(baseDir, "config.json"), Encoding.UTF8);
        JavaScriptSerializer js = new JavaScriptSerializer();
        return (Dictionary<string, object>)js.DeserializeObject(text);
    }

    static string GetStr(Dictionary<string, object> cfg, string key, string fallback)
    {
        object v;
        if (cfg.TryGetValue(key, out v) && v is string && ((string)v).Length > 0) return (string)v;
        return fallback;
    }

    static int GetInt(Dictionary<string, object> cfg, string key, int fallback)
    {
        object v;
        if (cfg.TryGetValue(key, out v) && v != null)
        {
            try { return Convert.ToInt32(v); } catch (Exception) { }
        }
        return fallback;
    }

    static void Log(string msg)
    {
        try
        {
            Directory.CreateDirectory(Path.GetDirectoryName(logPath));
            File.AppendAllText(logPath, DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss") + "  " + msg + Environment.NewLine);
        }
        catch (Exception) { }
    }

    static void Fail(string msg)
    {
        Log("FAIL: " + msg.Replace("\n", " "));
        MessageBox.Show(msg + "\n\nLauncher log: " + logPath, "Archive", MessageBoxButtons.OK, MessageBoxIcon.Error);
    }
}