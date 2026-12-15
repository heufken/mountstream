// Archive · Archive.cs · added in M1
// Tiny launcher. It does what a shortcut would do, minus the console window:
//   1. make sure the local Archive server is running (start `node server.js` hidden if not)
//   2. open a Chromium app window with its own profile, signed in via the launch key
// Compiled locally by build-launcher.bat (csc.exe from .NET Framework 4, C# 5 syntax).
// The launcher contacts only 127.0.0.1 and keeps the app profile separate.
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
using Microsoft.Win32.SafeHandles;

[assembly: AssemblyTitle("Archive launcher")]
[assembly: AssemblyDescription("Starts the local Archive server and opens its window")]
[assembly: AssemblyProduct("Archive")]
[assembly: AssemblyVersion("1.0.0.0")]

static class Launcher
{
    const int BootstrapPort = 47831;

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

    const int LogLimit = 1024 * 1024;
    const uint GenericWrite = 0x40000000;
    const uint ReadAttributes = 0x80;
    const uint OpenReparsePoint = 0x00200000;

    [StructLayout(LayoutKind.Sequential)]
    struct FileInformation
    {
        public FileAttributes Attributes;
        public System.Runtime.InteropServices.ComTypes.FILETIME Created, Accessed, Written;
        public uint Volume, SizeHigh, SizeLow, Links, IndexHigh, IndexLow;
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
    static extern SafeFileHandle CreateFile(string path, uint access, FileShare share, IntPtr security,
        FileMode mode, uint flags, IntPtr template);
    [DllImport("kernel32.dll")]
    static extern bool GetFileInformationByHandle(SafeFileHandle file, out FileInformation info);

    static string logPath;

    [STAThread]
    static int Main(string[] args)
    {
        string baseDir = AppDomain.CurrentDomain.BaseDirectory;
        logPath = Path.Combine(baseDir, "data", "logs", "launcher.log");

        // Explorer can keep a disconnected drive icon until the notification arrives.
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
        int port = GetPort(cfg);
        string mode = GetStr(cfg, "browserMode", "");
        string configured = mode == "" || mode == "custom"
            ? ResolvePath(baseDir, GetStr(cfg, "browserPath", "")) : null;
        string profile = ResolvePath(baseDir, GetStr(cfg, "profileDir", "profile")) ?? Path.Combine(baseDir, "profile");
        string node = GetStr(cfg, "nodePath", "node");
        string serverJs = Path.Combine(baseDir, "server.js");

        if (!File.Exists(serverJs))
        {
            Fail("server.js was not found next to Archive.exe:\n" + serverJs);
            return 1;
        }
        bool customAvailable = IsChromium(configured);
        if (mode == "") mode = customAvailable ? "custom" : "auto";
        string browser = mode == "system" ? null :
            mode == "custom" ? (customAvailable ? configured : null) : FindChromium();

        string hello = Hello(port);
        bool serverWasUp = hello != null;
        bool windowOpen = serverWasUp && hello.Contains("\"windowOpen\":true");

        if (!serverWasUp)
        {
            ProcessStartInfo psi = new ProcessStartInfo();
            psi.FileName = node;
            psi.Arguments = QuotePath(serverJs);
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
                if (WaitForHello(ref port)) { up = true; break; }
                if (server.HasExited)
                {
                    // It may have exited because another Archive server already owns the port.
                    if (WaitForHello(ref port)) { up = true; break; }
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

        if (mode != "system" && windowOpen && FocusExistingWindow())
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

        string url = "http://127.0.0.1:" + port + "/launch?k=" + Uri.EscapeDataString(key);
        if (browser != null)
        {
            try
            {
                Directory.CreateDirectory(profile);
                ProcessStartInfo b = new ProcessStartInfo(browser);
                b.Arguments = "--app=" + url + " --user-data-dir=" + QuotePath(profile) +
                    " --no-first-run --no-default-browser-check";
                b.UseShellExecute = false;
                Process.Start(b);
                Log("Opened app window.");
                return 0;
            }
            catch (System.ComponentModel.Win32Exception) { Log("Could not open Chromium."); }
            catch (IOException) { Log("Could not create the browser profile."); }
            catch (UnauthorizedAccessException) { Log("Could not access the browser profile."); }
        }
        if (mode != "system" && MessageBox.Show(
            "Archive could not open a supported Chromium browser in app mode.\n\n" +
            "Open Archive in your default browser instead? This uses your normal browser profile and can leave browsing history.",
            "Archive", MessageBoxButtons.YesNo, MessageBoxIcon.Warning, MessageBoxDefaultButton.Button2) != DialogResult.Yes)
        {
            return 1;
        }
        Process.Start(new ProcessStartInfo(url) { UseShellExecute = true });
        Log("Opened system browser.");
        return 0;
    }

    static bool WaitForHello(ref int port)
    {
        if (Hello(port) != null) return true;
        // Node also validates settings not used by the launcher. An invalid file uses the bootstrap port.
        if (port == BootstrapPort || Hello(BootstrapPort) == null) return false;
        port = BootstrapPort;
        return true;
    }

    static string QuotePath(string path)
    {
        // Backslashes before the closing quote must be doubled.
        int suffix = path.Length - path.TrimEnd('\\').Length;
        return "\"" + path + new string('\\', suffix) + "\"";
    }

    static string ResolvePath(string baseDir, string path)
    {
        if (string.IsNullOrEmpty(path)) return null;
        try { return Path.GetFullPath(Path.Combine(baseDir, path)); }
        catch (ArgumentException) { return null; }
        catch (NotSupportedException) { return null; }
        catch (PathTooLongException) { return null; }
    }

    static bool IsChromium(string path)
    {
        if (path == null) return false;
        switch (Path.GetFileName(path).ToLowerInvariant())
        {
            case "chrome.exe":
            case "msedge.exe":
            case "chromium.exe":
            case "helium.exe":
            case "brave.exe":
            case "vivaldi.exe":
                return File.Exists(path);
            default:
                return false;
        }
    }

    static string FindChromium()
    {
        foreach (string name in new[] { "ProgramFiles", "ProgramFiles(x86)", "ProgramW6432", "LOCALAPPDATA" })
        {
            string dir = Environment.GetEnvironmentVariable(name);
            if (string.IsNullOrEmpty(dir)) continue;
            string edge = Path.Combine(dir, "Microsoft", "Edge", "Application", "msedge.exe");
            if (File.Exists(edge)) return edge;
            string chrome = Path.Combine(dir, "Google", "Chrome", "Application", "chrome.exe");
            if (File.Exists(chrome)) return chrome;
        }
        return null;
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
        try
        {
            string text = File.ReadAllText(Path.Combine(baseDir, "config.json"), Encoding.UTF8);
            JavaScriptSerializer js = new JavaScriptSerializer();
            var cfg = js.DeserializeObject(text) as Dictionary<string, object>;
            if (cfg != null) return cfg;
        }
        catch (IOException) { }
        catch (UnauthorizedAccessException) { }
        catch (ArgumentException) { }
        catch (InvalidOperationException) { }
        return new Dictionary<string, object>();
    }

    static string GetStr(Dictionary<string, object> cfg, string key, string fallback)
    {
        object v;
        if (cfg.TryGetValue(key, out v) && v is string && ((string)v).Length > 0) return (string)v;
        return fallback;
    }

    static int GetPort(Dictionary<string, object> cfg)
    {
        object value;
        if (cfg.TryGetValue("port", out value) &&
            (value is int || value is long || value is decimal || value is double))
        {
            double port = Convert.ToDouble(value);
            if (port >= 1024 && port <= 65535 && port == Math.Truncate(port)) return (int)port;
        }
        return BootstrapPort;
    }

    static bool EnsureLogDirectory(DirectoryInfo dir)
    {
        DirectoryInfo parent = dir.Parent;
        if (parent != null && !EnsureLogDirectory(parent)) return false;
        if (!dir.Exists) dir.Create();
        return (File.GetAttributes(dir.FullName) & FileAttributes.ReparsePoint) == 0;
    }

    // .NET Framework's FileInfo does not expose hard-link counts.
    static FileStream OpenLog(string path, FileMode mode)
    {
        SafeFileHandle handle = CreateFile(path, GenericWrite | ReadAttributes, FileShare.Read, IntPtr.Zero,
            mode, OpenReparsePoint, IntPtr.Zero);
        FileInformation info;
        if (handle.IsInvalid || !GetFileInformationByHandle(handle, out info) || info.Links != 1 ||
            (info.Attributes & (FileAttributes.Directory | FileAttributes.ReparsePoint)) != 0)
        {
            handle.Dispose();
            throw new IOException("Not a private log file.");
        }
        return new FileStream(handle, FileAccess.Write);
    }

    static void Log(string msg)
    {
        try
        {
            if (!EnsureLogDirectory(new DirectoryInfo(Path.GetDirectoryName(logPath)))) return;
            byte[] line = Encoding.UTF8.GetBytes(DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss") + "  " + msg + Environment.NewLine);
            int length = line.Length;
            if (length > LogLimit)
            {
                length = LogLimit - 2;
                while ((line[length] & 0xc0) == 0x80) length--;
                line[length++] = (byte)'\r';
                line[length++] = (byte)'\n';
            }
            using (FileStream file = OpenLog(logPath, FileMode.OpenOrCreate))
            {
                if (file.Length + length <= LogLimit)
                {
                    file.Seek(0, SeekOrigin.End);
                    file.Write(line, 0, length);
                    return;
                }
            }

            string previous = logPath + ".1";
            if (File.Exists(previous))
            {
                using (OpenLog(previous, FileMode.Open)) { }
                File.Replace(logPath, previous, null);
            }
            else File.Move(logPath, previous);
            using (FileStream file = OpenLog(logPath, FileMode.CreateNew)) file.Write(line, 0, length);
        }
        catch (Exception) { }
    }

    static void Fail(string msg)
    {
        Log("FAIL: " + msg.Replace("\n", " "));
        MessageBox.Show(msg + "\n\nLauncher log: " + logPath, "Archive", MessageBoxButtons.OK, MessageBoxIcon.Error);
    }
}