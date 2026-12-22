// AgentBoard.exe: the taskbar part of agent-board (Windows 10/11, .NET Framework 4.6.2+, WebView2).
//
// - A notification-area icon and a taskbar button (pin it). Clicking either opens the board above it;
//   clicking anywhere else, Esc, or the button again closes it (the window goes back to the taskbar).
// - Both carry the state: amber with a number when agents wait for you, blue with a number while
//   agents work, grey when all rest, red "!" when the local server does not answer.
// - Notifications (an agent waits for you, an agent finished, a notice in the 알림 tab) come from the server's
//   /api/tray; clicking one opens its room. A red number on the icons counts the unread notices.
// - "옆에 고정" (the page's pin, or the tray menu): the board becomes a tall window that stays on top of
//   the others, moved by its header and sized by its edges, and does not close when clicked outside. Its
//   place is remembered, and a board left pinned comes back pinned at the next start. While it is shown,
//   no pop-ups appear (it shows them itself); minimised, they do.
// - The board itself is server.mjs's page (http://127.0.0.1:<port>/) in a WebView2. The page asks this
//   host to bring a window forward ({type:"focus",pid}), to close ({type:"hide"}), to pin ({type:"pin",on}),
//   to be moved ({type:"drag"}) or to open a link in the browser ({type:"url",url}). The mouse's back and
//   forward buttons pressed on the edge around the page are passed on to it ({type:"nav",dir}).
// - Starts the server when nothing listens on its port. One that listens but does not answer is given five
//   minutes (a busy PC makes it slow), then replaced. Size is kept in %LOCALAPPDATA%\AgentBoard\window.json.
// - "--watch" (the scheduled task AgentBoard-Watch, every five minutes) shows nothing: it starts the app again
//   when it is gone, ends and starts it when its window hangs, and leaves it alone after 끝내기 (see Watch).
//
// Written for the C# 5 compiler that ships with Windows (csc.exe of .NET Framework); see build.ps1.
using System;
using System.Collections;
using System.Collections.Generic;
using System.Diagnostics;
using System.Linq;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Text;
using System.IO;
using System.Net;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace AgentBoard
{
    static class Program
    {
        public static readonly int ShowMessage = Native.RegisterWindowMessage("AgentBoard.Show");

        [STAThread]
        static void Main(string[] args)
        {
            if (Array.IndexOf(args, "--watch") >= 0) { try { Watch.Run(); } catch (Exception ex) { Log("watch: " + ex.Message); } return; }
            bool background = Array.IndexOf(args, "--background") >= 0;
            bool created;
            using (var mutex = new Mutex(true, "Local\\AgentBoard.Tray", out created))
            {
                if (!created)
                {
                    // Already running: a second start (Start menu, shortcut) opens the board, a background start does nothing.
                    if (!background)
                    {
                        Native.AllowSetForegroundWindow(-1);
                        Native.PostMessage((IntPtr)0xffff, ShowMessage, IntPtr.Zero, IntPtr.Zero);
                    }
                    return;
                }
                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);
                Application.SetUnhandledExceptionMode(UnhandledExceptionMode.CatchException);
                Application.ThreadException += delegate(object s, ThreadExceptionEventArgs e) { Log("ui error: " + e.Exception); };
                AppDomain.CurrentDomain.UnhandledException += delegate(object s, UnhandledExceptionEventArgs e) { Log("fatal: " + e.ExceptionObject); };
                Log("start" + (background ? " (background)" : ""));
                Watch.ClearQuit();
                Application.Run(new BoardForm(!background));
                Log("exit");
            }
        }

        /// %LOCALAPPDATA%\AgentBoard\tray.log, the last 200 lines.
        public static void Log(string line)
        {
            try
            {
                string f = Path.Combine(Config.Dir, "tray.log");
                var lines = new List<string>(File.Exists(f) ? File.ReadAllLines(f, Encoding.UTF8) : new string[0]);
                lines.Add(DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss") + " " + line);
                if (lines.Count > 200) lines.RemoveRange(0, lines.Count - 200);
                File.WriteAllLines(f, lines.ToArray(), Encoding.UTF8);
            }
            catch { }
        }
    }

    /// The scheduled task AgentBoard-Watch runs "AgentBoard.exe --watch" every five minutes.
    static class Watch
    {
        static string QuitFile { get { return Path.Combine(Config.Dir, "quit"); } }
        static string RevivedFile { get { return Path.Combine(Config.Dir, "revived"); } }

        /// 끝내기 was chosen: stay closed until the next start (logon, or by hand).
        public static void MarkQuit() { try { File.WriteAllText(QuitFile, DateTime.Now.ToString("s")); } catch (Exception ex) { Program.Log("quit mark: " + ex.Message); } }
        public static void ClearQuit() { try { File.Delete(QuitFile); } catch (Exception ex) { Program.Log("quit mark: " + ex.Message); } }

        /// Why the watch started this copy ("gone" or "hung"), once; null for an ordinary start.
        public static string TakeReason()
        {
            try
            {
                if (!File.Exists(RevivedFile)) return null;
                bool fresh = (DateTime.Now - File.GetLastWriteTime(RevivedFile)).TotalMinutes < 5;
                string why = File.ReadAllText(RevivedFile).Trim();
                File.Delete(RevivedFile);
                return fresh ? why : null;
            }
            catch { return null; }
        }

        public static void Run()
        {
            if (File.Exists(QuitFile) || JustLoggedOn()) return;
            Mutex m;
            bool running = Mutex.TryOpenExisting("Local\\AgentBoard.Tray", out m);
            if (m != null) m.Dispose();
            if (!running) { Start("gone"); return; }
            int me, session;
            using (var self = Process.GetCurrentProcess()) { me = self.Id; session = self.SessionId; }
            foreach (var p in Process.GetProcessesByName("AgentBoard"))
                using (p)
                {
                    if (p.Id == me || p.SessionId != session || !Native.IsHung(p.Id, 10000)) continue;
                    Program.Log("watch: the window does not answer, ending pid " + p.Id);
                    p.Kill();
                    p.WaitForExit(15000);
                    Start("hung");
                    return;
                }
        }

        /// The logon task starts the app by itself: stay out of its way for the first two minutes.
        static bool JustLoggedOn()
        {
            int session;
            using (var self = Process.GetCurrentProcess()) session = self.SessionId;
            bool shell = false;
            foreach (var p in Process.GetProcessesByName("explorer"))
                using (p)
                {
                    try { if (p.SessionId == session && (DateTime.Now - p.StartTime).TotalMinutes >= 2) shell = true; } catch { }
                }
            return !shell;
        }

        /// Through the scheduled task AgentBoard, so the app does not belong to this short-lived run.
        static void Start(string why)
        {
            File.WriteAllText(RevivedFile, why);
            var psi = new ProcessStartInfo(Path.Combine(Environment.SystemDirectory, "schtasks.exe"), "/run /tn AgentBoard");
            psi.UseShellExecute = false;
            psi.CreateNoWindow = true;
            using (var p = Process.Start(psi))
            {
                bool ok = p.WaitForExit(30000) && p.ExitCode == 0;
                Program.Log("watch: " + (why == "hung" ? "hung" : "not running") + (ok ? ", starting it again" : ", but the scheduled task AgentBoard did not start"));
                if (!ok) File.Delete(RevivedFile);
            }
        }
    }

    class Config
    {
        public string Root = "";
        public int Port = 47393;
        public string Node = "node";

        public static string Dir
        {
            get { return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "AgentBoard"); }
        }

        public static Config Load()
        {
            var c = new Config();
            try
            {
                var d = new JavaScriptSerializer().Deserialize<Dictionary<string, object>>(File.ReadAllText(Path.Combine(Dir, "config.json"), Encoding.UTF8));
                object v;
                if (d.TryGetValue("root", out v) && v != null) c.Root = v.ToString();
                if (d.TryGetValue("port", out v) && v != null) c.Port = Convert.ToInt32(v);
                if (d.TryGetValue("node", out v) && v != null && v.ToString().Length > 0) c.Node = v.ToString();
            }
            catch { }
            return c;
        }
    }

    class BoardForm : Form
    {
        const int WM_SYSCOMMAND = 0x0112, SC_MINIMIZE = 0xF020, SC_RESTORE = 0xF120, WM_NCHITTEST = 0x84, HTCLIENT = 1;
        const int WM_NCLBUTTONDOWN = 0xA1, WM_GETMINMAXINFO = 0x24, WM_DPICHANGED = 0x02E0, WM_XBUTTONUP = 0x020C, WM_NCXBUTTONUP = 0x00AC;
        static readonly int TaskbarCreated = Native.RegisterWindowMessage("TaskbarButtonCreated");

        readonly Config cfg = Config.Load();
        readonly JavaScriptSerializer json = new JavaScriptSerializer();
        readonly WebView2 web = new WebView2();
        readonly NotifyIcon tray = new NotifyIcon();
        readonly System.Windows.Forms.Timer poll = new System.Windows.Forms.Timer();
        readonly bool dark = Native.AppsUseDarkTheme();
        Native.ITaskbarList3 taskbar;
        Size logicalSize;
        int screenPref;   // 0: the screen of the button pressed; n: the n-th screen from the left
        int seq = -1, failures;
        DateTime silentSince = DateTime.MinValue, polledAt = DateTime.MinValue;   // the server has not answered since
        bool polling, webReady, openAtStart, exiting;
        string badge = "";
        IntPtr trayIconHandle = IntPtr.Zero, overlayHandle = IntPtr.Zero;
        DateTime hiddenAt = DateTime.MinValue, startedServerAt = DateTime.MinValue, holdUntil = DateTime.MinValue;
        int holdPid;
        DateTime retookAt = DateTime.MinValue;
        int retakes;                       // focus taken back in a row, without the person doing anything
        readonly System.Windows.Forms.Timer retake = new System.Windows.Forms.Timer { Interval = 2000 };
        Point lastAnchor;
        bool lastFromTray = true;
        bool pinned;                       // "옆에 고정": a tall window on top, not closed by clicks outside
        Rectangle pinBounds = Rectangle.Empty;
        string balloonRoom = "";           // the room of the last pop-up, opened when it is clicked
        ToolStripMenuItem pinItem;
        // clicks anywhere while the board is open (a low-level mouse hook): a click outside closes it, whether
        // or not it still has focus; moving the mouse does not
        IntPtr mouseHook = IntPtr.Zero;
        Native.LowLevelProc hookProc;      // kept alive: Windows calls it after HookClicks returns
        int lastDownTick;
        Point lastDownAt;
        bool sawDown;

        public BoardForm(bool show)
        {
            openAtStart = show;
            Text = "에이전트 현황";
            FormBorderStyle = FormBorderStyle.None;
            ShowInTaskbar = true;
            StartPosition = FormStartPosition.Manual;
            BackColor = dark ? Color.FromArgb(32, 32, 32) : Color.FromArgb(243, 243, 243);
            try { Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath); } catch { }
            logicalSize = LoadSize();
            screenPref = LoadScreenPref();
            LoadPin();
            WindowState = FormWindowState.Minimized;   // lives in the taskbar from the start
            web.Dock = DockStyle.Fill;
            web.DefaultBackgroundColor = BackColor;
            Controls.Add(web);

            tray.Icon = Icon;
            tray.Text = "에이전트 현황";
            tray.Visible = true;
            tray.MouseClick += OnTrayClick;
            tray.BalloonTipClicked += delegate
            {
                ShowBoard(TrayAnchor(), true);
                if (webReady) { try { web.CoreWebView2.PostWebMessageAsJson(json.Serialize(new Dictionary<string, object> { { "type", "open" }, { "room", balloonRoom } })); } catch { } }
            };
            var menu = new ContextMenuStrip();
            menu.Items.Add("열기", null, delegate { ShowBoard(TrayAnchor(), true); });
            pinItem = new ToolStripMenuItem("옆에 고정", null, delegate { SetPinned(!pinned); });
            menu.Items.Add(pinItem);
            menu.Opening += delegate { pinItem.Checked = pinned; };
            menu.Items.Add("새로 고침", null, delegate { if (webReady) web.CoreWebView2.Reload(); Poll(); });
            var screenMenu = new ToolStripMenuItem("현황판 띄울 화면");
            screenMenu.DropDownItems.Add("-");   // filled when opened: monitors can change
            screenMenu.DropDownOpening += delegate
            {
                screenMenu.DropDownItems.Clear();
                foreach (var opt in ScreenOptions())
                {
                    int n = opt.Key;
                    var item = new ToolStripMenuItem(opt.Value);
                    item.Checked = n == screenPref;
                    item.Click += delegate { SetScreenPref(n); };
                    screenMenu.DropDownItems.Add(item);
                }
            };
            menu.Items.Add(screenMenu);
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add("끝내기", null, delegate { exiting = true; Watch.MarkQuit(); tray.Visible = false; Application.Exit(); });
            tray.ContextMenuStrip = menu;

            poll.Interval = 5000;
            poll.Tick += delegate { Poll(); };
            Deactivate += delegate
            {
                if (pinned || Native.IsIconic(Handle)) return;   // the pinned window stays where it is
                // The person clicked somewhere else just now, or switched with Alt / Win: close, as asked.
                // Focus taken without that (an app popping up, Orca showing a pane after a jump) is not: keep the
                // board open and take focus back. The click hook tells clicks from mere mouse moves; without it,
                // any input with the pointer outside counts.
                bool jumpTarget = DateTime.Now < holdUntil && holdPid > 0 && Native.ForegroundPid() == holdPid;
                long idle = Native.MsSinceLastInput();
                bool keyed = idle < 500 && ((ModifierKeys & Keys.Alt) != 0 || Native.WinKeyDown());
                bool clicked = mouseHook != IntPtr.Zero ? ClickedOutside(1500) : idle < 500 && !Bounds.Contains(Cursor.Position);
                if (!jumpTarget && (clicked || keyed)) { Program.Log("close: focus to " + Native.ForegroundName() + (keyed ? " (Alt/Win)" : " after a click outside")); HideBoard(); return; }
                Program.Log("keep open: focus taken by " + Native.ForegroundName() + (jumpTarget ? " (jump target)" : " without a click (" + idle + " ms)"));
                RetakeFocus();
            };
            retake.Tick += delegate
            {
                retake.Stop();
                if (pinned || Native.IsIconic(Handle) || Native.GetForegroundWindow() == Handle) return;
                retookAt = DateTime.Now;
                PutOnTop();
            };
            FormClosed += delegate { HookClicks(false); };
            ResizeEnd += delegate { SaveSize(); };
            Load += OnLoad;
            FormClosing += delegate(object s, FormClosingEventArgs e)
            {
                // "창 닫기" on the taskbar button or Alt+F4 puts the board away; only 끝내기 (tray menu) quits
                if (!exiting && e.CloseReason == CloseReason.UserClosing) { e.Cancel = true; HideBoard(); return; }
                Program.Log("closing: " + e.CloseReason);
            };
            FormClosed += delegate { tray.Visible = false; };
        }

        protected override CreateParams CreateParams
        {
            get
            {
                var cp = base.CreateParams;
                cp.Style |= 0x00020000 | 0x00080000;   // WS_MINIMIZEBOX | WS_SYSMENU: the taskbar button can minimise and restore it
                cp.ClassStyle |= 0x00020000;           // CS_DROPSHADOW
                return cp;
            }
        }

        async void OnLoad(object sender, EventArgs e)
        {
            SetEdges();
            Native.RoundCorners(Handle);
            InitTaskbar();
            EnsureServer();
            poll.Start();
            Poll();
            string revived = Watch.TakeReason();
            if (revived != null) ShowToast(new ToastInfo { Title = "현황판을 다시 켰어요", Body = revived == "hung" ? "멈춰 있어서 껐다 켰어요" : "꺼져 있어서 다시 켰어요", Mark = "현" });
            try { await InitWeb(); } catch (Exception ex) { tray.ShowBalloonTip(8000, "에이전트 현황", "화면을 띄우지 못했어요 (WebView2): " + ex.Message, ToolTipIcon.Error); }
            // left pinned last time: back in its place (at logon without taking the keyboard from anyone)
            if (pinned) ShowPinned(openAtStart);
            else if (openAtStart) ShowBoard(TrayAnchor(), true);
        }

        /// Edges to resize by: the pop-up stands on the taskbar (no bottom edge); the pinned window has all four.
        /// 10 px wide (in the page's colour), set again when the window moves to a screen of another scale.
        void SetEdges()
        {
            float scale = DpiScale;
            int e = (int)(10 * scale);
            Padding = new Padding(e, e, e, pinned ? e : 0);
        }

        float DpiScale { get { return Native.DpiOf(Handle) / 96f; } }

        // ---------- web page ----------
        async Task InitWeb()
        {
            var env = await CoreWebView2Environment.CreateAsync(null, Path.Combine(Config.Dir, "WebView2"));
            await web.EnsureCoreWebView2Async(env);
            var s = web.CoreWebView2.Settings;
            s.AreDefaultContextMenusEnabled = false;
            s.IsZoomControlEnabled = false;
            s.IsStatusBarEnabled = false;
            s.AreDevToolsEnabled = false;
            web.CoreWebView2.WebMessageReceived += OnWebMessage;
            web.CoreWebView2.NewWindowRequested += delegate(object o, CoreWebView2NewWindowRequestedEventArgs a) { a.Handled = true; };
            web.CoreWebView2.NavigationCompleted += delegate(object o, CoreWebView2NavigationCompletedEventArgs a)
            {
                if (!a.IsSuccess) { var t = new System.Windows.Forms.Timer { Interval = 2500 }; t.Tick += delegate { t.Dispose(); Navigate(); }; t.Start(); }
                else { SendScreens(); SendMode(); SendToast(); }
            };
            webReady = true;
            Navigate();
        }

        void Navigate()
        {
            if (webReady) web.CoreWebView2.Navigate("http://127.0.0.1:" + cfg.Port + "/");
        }

        void OnWebMessage(object sender, CoreWebView2WebMessageReceivedEventArgs e)
        {
            try
            {
                var d = json.Deserialize<Dictionary<string, object>>(e.WebMessageAsJson);
                object type;
                if (!d.TryGetValue("type", out type)) return;
                if ("hide".Equals(type)) HideBoard();
                else if ("hold".Equals(type))
                {
                    object hp;
                    holdPid = d.TryGetValue("pid", out hp) ? Convert.ToInt32(hp) : 0;
                    holdUntil = DateTime.Now.AddSeconds(8);   // a jump is starting: that app may take focus meanwhile
                    // the app being opened may bring its window up (an editor showing a folder): Windows lets it
                    // only when the foreground app, this board, allows it
                    Native.AllowSetForegroundWindow(-1);
                }
                else if ("focus".Equals(type)) { object pid; RaiseBehind(d.TryGetValue("pid", out pid) ? Convert.ToInt32(pid) : 0); }
                else if ("screen".Equals(type)) { object v; if (d.TryGetValue("value", out v)) SetScreenPref(Convert.ToInt32(v)); }
                else if ("screens?".Equals(type)) SendScreens();
                else if ("mode?".Equals(type)) SendMode();
                else if ("toast?".Equals(type)) SendToast();
                else if ("toast-set".Equals(type)) SetToast(d);
                else if ("toast-reset".Equals(type)) ResetToastPlace();
                else if ("pin".Equals(type)) { object on; SetPinned(d.TryGetValue("on", out on) && Convert.ToBoolean(on)); }
                else if ("drag".Equals(type) && pinned && !Native.IsIconic(Handle))
                {
                    // the header was pressed: move the window as its title bar would
                    Native.ReleaseCapture();
                    Native.SendMessage(Handle, 0xA1, (IntPtr)2, IntPtr.Zero);   // WM_NCLBUTTONDOWN, HTCAPTION
                }
                else if ("url".Equals(type)) { object u; if (d.TryGetValue("url", out u)) OpenUrl(Convert.ToString(u)); }
            }
            catch { }
        }

        /// A link from a notice, in the default browser (web addresses only). The pop-up gets out of the way;
        /// the pinned window stays.
        void OpenUrl(string url)
        {
            Uri uri;
            if (!Uri.TryCreate(url, UriKind.Absolute, out uri) || (uri.Scheme != Uri.UriSchemeHttp && uri.Scheme != Uri.UriSchemeHttps)) return;
            try
            {
                Native.AllowSetForegroundWindow(-1);
                using (Process.Start(new ProcessStartInfo(uri.AbsoluteUri) { UseShellExecute = true })) { }
                Program.Log("url: opened " + uri.Host);
            }
            catch (Exception ex) { Program.Log("url: " + ex.Message); return; }
            if (!pinned) HideBoard();
        }

        void SendMode()
        {
            if (!webReady) return;
            try { web.CoreWebView2.PostWebMessageAsJson(json.Serialize(new Dictionary<string, object> { { "type", "mode" }, { "pinned", pinned } })); } catch { }
        }

        // ---------- the pinned window ----------
        void SetPinned(bool on)
        {
            if (pinned == on) { SendMode(); return; }
            pinned = on;
            Program.Log(on ? "pin" : "unpin");
            if (on)
            {
                HookClicks(false);
                retake.Stop();
                if (pinBounds.IsEmpty || !OnSomeScreen(pinBounds)) pinBounds = DefaultPinBounds();
                ShowPinned(true);
            }
            else
            {
                SetEdges();
                // back to the pop-up above the taskbar, open
                bool fromTray = lastAnchor.IsEmpty || lastFromTray;
                var r = Placement(lastAnchor.IsEmpty ? TrayAnchor() : lastAnchor, fromTray);
                if (Native.IsIconic(Handle)) { RestoreTo(r); Native.ShowWindow(Handle, 9); KeepAt(r); }
                else Bounds = r;
                PutOnTop();
                if (webReady) { try { web.CoreWebView2.PostWebMessageAsString("shown"); } catch { } }
            }
            SaveWindowFile();
            SendMode();
        }

        /// Shows the pinned window in its place, above every other window.
        void ShowPinned(bool activate)
        {
            SetEdges();
            if (pinBounds.IsEmpty || !OnSomeScreen(pinBounds)) pinBounds = DefaultPinBounds();
            if (Native.IsIconic(Handle)) { RestoreTo(pinBounds); Native.ShowWindow(Handle, activate ? 9 : 4); KeepAt(pinBounds); }   // SW_RESTORE / SW_SHOWNOACTIVATE
            else Bounds = pinBounds;
            TopMost = true;
            uint flags = 0x0001u | 0x0002u | 0x0040u | (activate ? 0u : 0x0010u);   // NOSIZE | NOMOVE | SHOWWINDOW (| NOACTIVATE)
            Native.SetWindowPos(Handle, (IntPtr)(-1), 0, 0, 0, 0, flags);         // HWND_TOPMOST
            if (activate) { Native.ForceForeground(Handle); Activate(); }
            if (webReady) { try { web.CoreWebView2.PostWebMessageAsString("shown"); } catch { } }
        }

        /// First pinning: a tall window along the right edge of the screen the pointer is on.
        Rectangle DefaultPinBounds()
        {
            var sc = Screen.FromPoint(Cursor.Position);
            Rectangle wa = sc.WorkingArea;
            float s = Native.DpiOfPoint(new Point(wa.Left + wa.Width / 2, wa.Top + wa.Height / 2)) / 96f;
            int gap = (int)(10 * s);
            int w = Math.Min((int)(380 * s), wa.Width - 2 * gap);
            return new Rectangle(wa.Right - w - gap, wa.Top + gap, w, wa.Height - 2 * gap);
        }

        static bool OnSomeScreen(Rectangle r)
        {
            foreach (var sc in Screen.AllScreens)
            {
                var i = Rectangle.Intersect(sc.WorkingArea, r);
                if (i.Width >= 120 && i.Height >= 80) return true;
            }
            return false;
        }

        /// A jump: the target window comes up right behind the board, which stays open and keeps focus;
        /// clicking that window (or anywhere else) then closes the board as usual.
        void RaiseBehind(int pid)
        {
            if (pid > 0)
            {
                try
                {
                    var p = Process.GetProcessById(pid);
                    IntPtr h = p.MainWindowHandle;
                    if (h != IntPtr.Zero)
                    {
                        // Really bring it up, as a click on its taskbar button would: restored (a maximised window
                        // comes back maximised) and handed the foreground, which the board holds and may give away.
                        // Restoring quietly without focus left a minimised Electron window (Orca) down.
                        holdPid = pid;
                        holdUntil = DateTime.Now.AddSeconds(3);   // its taking focus now is the jump, not a click elsewhere
                        bool wasMin = Native.IsIconic(h);
                        if (wasMin) Native.ShowWindow(h, 9);   // SW_RESTORE
                        Native.ForceForeground(h);
                        Program.Log("jump: brought up " + p.ProcessName + (wasMin ? " (was minimised)" : "")
                            + (Native.IsIconic(h) ? " - still minimised" : "") + (Native.ForegroundPid() == pid ? "" : " - not in front (" + Native.ForegroundName() + " is)"));
                    }
                    else Program.Log("jump: " + p.ProcessName + " has no window to raise");
                }
                catch (Exception ex) { Program.Log("jump: cannot raise: " + ex.Message); }
            }
            else Program.Log("jump: nothing to raise (an app is being opened, or the server could not go there)");
            // the pinned window stays on top by itself and leaves the focus to the window it went to
            if (pinned || Native.IsIconic(Handle)) { holdUntil = DateTime.MinValue; return; }
            PutOnTop();   // above the target, and focused again if the target took focus (Orca does when asked to show a pane)
            holdUntil = DateTime.Now.AddMilliseconds(1500);   // the target may still take focus a moment later
        }

        // ---------- showing and hiding ----------
        void OnTrayClick(object sender, MouseEventArgs e)
        {
            if (e.Button != MouseButtons.Left) return;
            Program.Log("tray icon: click");
            if (pinned)
            {
                // the pinned window: down to the taskbar when it is in front, otherwise up
                if (Native.IsIconic(Handle) || Native.GetForegroundWindow() != Handle) ShowPinned(true); else HideBoard();
                return;
            }
            // A click on the icon first takes focus from an open board (which then hides): that click means "close".
            if ((DateTime.Now - hiddenAt).TotalMilliseconds < 400) return;
            if (!Native.IsIconic(Handle)) HideBoard();
            else ShowBoard(Cursor.Position, true);
        }

        Point TrayAnchor()
        {
            var wa = Screen.PrimaryScreen.WorkingArea;
            return new Point(wa.Right - 16, wa.Bottom);
        }

        /// Screens from left to right (then top to bottom): what "화면 1, 2, ..." mean.
        static Screen[] OrderedScreens()
        {
            var list = (Screen[])Screen.AllScreens.Clone();   // a copy: AllScreens may be shared
            Array.Sort(list, delegate(Screen a, Screen b) { return a.Bounds.X != b.Bounds.X ? a.Bounds.X.CompareTo(b.Bounds.X) : a.Bounds.Y.CompareTo(b.Bounds.Y); });
            return list;
        }

        /// The choices, for the tray menu and the page: 0 and one per screen.
        static List<KeyValuePair<int, string>> ScreenOptions()
        {
            var list = OrderedScreens();
            var opts = new List<KeyValuePair<int, string>> { new KeyValuePair<int, string>(0, "누른 버튼이 있는 화면") };
            for (int i = 0; i < list.Length; i++)
            {
                string where = list.Length == 1 ? "" : i == 0 ? "왼쪽" : i == list.Length - 1 ? "오른쪽" : "가운데";
                string tags = string.Join(" · ", new[] { where, list[i].Primary ? "주 화면" : "" }.Where(delegate(string t) { return t.Length > 0; }).ToArray());
                opts.Add(new KeyValuePair<int, string>(i + 1, "화면 " + (i + 1) + (tags.Length > 0 ? " (" + tags + ")" : "")));
            }
            return opts;
        }

        void SetScreenPref(int n)
        {
            screenPref = n < 0 || n > OrderedScreens().Length ? 0 : n;
            SaveWindowFile();
            Program.Log("screen: " + (screenPref == 0 ? "button" : screenPref.ToString()));
            // move the open board there now, measured from the button it was opened from
            if (!pinned && !Native.IsIconic(Handle)) { bool fromTray = lastAnchor.IsEmpty || lastFromTray; Bounds = Placement(lastAnchor.IsEmpty ? TrayAnchor() : lastAnchor, fromTray); PutOnTop(); }
            SendScreens();
        }

        void SendScreens()
        {
            if (!webReady) return;
            var list = new List<object>();
            foreach (var o in ScreenOptions()) list.Add(new Dictionary<string, object> { { "value", o.Key }, { "label", o.Value } });
            try { web.CoreWebView2.PostWebMessageAsJson(json.Serialize(new Dictionary<string, object> { { "type", "screens" }, { "current", screenPref }, { "options", list } })); } catch { }
        }

        Rectangle Placement(Point anchor, bool fromTray)
        {
            var sc = Screen.FromPoint(anchor);
            var all = OrderedScreens();
            if (screenPref > 0 && screenPref <= all.Length && all[screenPref - 1].DeviceName != sc.DeviceName)
                return CornerOf(all[screenPref - 1]);   // the chosen screen is not the button's: its bottom-right corner
            Rectangle wa = sc.WorkingArea, b = sc.Bounds;
            float s = Native.DpiOfPoint(anchor) / 96f;
            int gap = (int)(10 * s);
            int w = Math.Min((int)(logicalSize.Width * s), wa.Width - 2 * gap);
            int h = Math.Min((int)(logicalSize.Height * s), wa.Height - 2 * gap);
            int x = fromTray ? anchor.X - w + (int)(28 * s) : anchor.X - w / 2;
            int y = wa.Bottom - h - gap;                              // taskbar at the bottom (usual)
            if (wa.Top > b.Top) y = wa.Top + gap;                     // taskbar at the top
            if (wa.Left > b.Left) x = wa.Left + gap;                  // on the left
            else if (wa.Right < b.Right) x = wa.Right - w - gap;      // on the right
            x = Math.Max(wa.Left + gap, Math.Min(x, wa.Right - w - gap));
            return new Rectangle(x, y, w, h);
        }

        /// Bottom-right of a screen, above its taskbar (or below / beside it when the taskbar is elsewhere).
        Rectangle CornerOf(Screen sc)
        {
            Rectangle wa = sc.WorkingArea, b = sc.Bounds;
            float s = Native.DpiOfPoint(new Point(wa.Left + wa.Width / 2, wa.Top + wa.Height / 2)) / 96f;
            int gap = (int)(10 * s);
            int w = Math.Min((int)(logicalSize.Width * s), wa.Width - 2 * gap);
            int h = Math.Min((int)(logicalSize.Height * s), wa.Height - 2 * gap);
            int y = wa.Top > b.Top ? wa.Top + gap : wa.Bottom - h - gap;
            return new Rectangle(wa.Right - w - gap, y, w, h);
        }

        void ShowBoard(Point anchor, bool fromTray)
        {
            if (pinned) { ShowPinned(true); return; }
            lastAnchor = anchor;
            lastFromTray = fromTray;
            var r = Placement(anchor, fromTray);
            if (Native.IsIconic(Handle))
            {
                RestoreTo(r);
                Native.ShowWindow(Handle, 9);   // SW_RESTORE
                KeepAt(r);
            }
            else Bounds = r;
            PutOnTop();
            if (webReady) { try { web.CoreWebView2.PostWebMessageAsString("shown"); } catch { } }
        }

        /// WinForms remembers where the form was when it was minimised (HideBoard sets WindowState) and moves it
        /// back there right after Windows restores it. That took the board away from the button it was opened
        /// from, to wherever it was first shown (the tray corner at start): it opened in place, then slid right.
        /// So once restored, put it where it belongs.
        /// Before a restore: make WinForms' remembered place the new one, so it does not pass through the old
        /// place on the way (its private field in .NET Framework; KeepAt below still corrects it if this fails).
        void RestoreTo(Rectangle r)
        {
            Native.SetNormalBounds(Handle, r);
            try
            {
                var f = typeof(Form).GetField("restoredWindowBounds", System.Reflection.BindingFlags.Instance | System.Reflection.BindingFlags.NonPublic);
                if (f != null && f.FieldType == typeof(Rectangle) && ((Rectangle)f.GetValue(this)).Width > 0) f.SetValue(this, r);
            }
            catch { }
        }

        void KeepAt(Rectangle r)
        {
            if (Native.IsIconic(Handle) || Bounds == r) return;
            Program.Log("restore: moved from " + Bounds + " back to " + r);
            Bounds = r;
        }

        /// Focus taken without the person's input: take it back, but not in a tug of war with an app that keeps
        /// grabbing it (then once more 2 s later, and after three in a row leave it; a click outside still closes).
        void RetakeFocus()
        {
            if ((DateTime.Now - retookAt).TotalSeconds > 10) retakes = 0;
            if (retakes >= 3) return;
            retakes++;
            if ((DateTime.Now - retookAt).TotalSeconds < 2) { retake.Stop(); retake.Start(); return; }
            retookAt = DateTime.Now;
            BeginInvoke(new Action(delegate { if (!Native.IsIconic(Handle)) PutOnTop(); }));
        }

        bool ClickedOutside(int withinMs)
        {
            return sawDown && unchecked(Environment.TickCount - lastDownTick) < withinMs && !Bounds.Contains(lastDownAt);
        }

        void HookClicks(bool on)
        {
            if (on && mouseHook == IntPtr.Zero)
            {
                if (hookProc == null) hookProc = OnLowLevelMouse;
                sawDown = false;
                retakes = 0;   // the board was just opened
                mouseHook = Native.SetWindowsHookEx(14, hookProc, Native.GetModuleHandle(null), 0);   // WH_MOUSE_LL
                if (mouseHook == IntPtr.Zero) Program.Log("click hook: not available (" + Marshal.GetLastWin32Error() + ")");
            }
            else if (!on && mouseHook != IntPtr.Zero)
            {
                Native.UnhookWindowsHookEx(mouseHook);
                mouseHook = IntPtr.Zero;
            }
        }

        IntPtr OnLowLevelMouse(int code, IntPtr w, IntPtr l)
        {
            // must return fast: every mouse event on the PC waits for it
            if (code >= 0)
            {
                int msg = w.ToInt32();
                if (msg == 0x201 || msg == 0x204 || msg == 0x207 || msg == 0x20B)   // left / right / middle / X button down
                {
                    var info = (Native.MouseHookInfo)Marshal.PtrToStructure(l, typeof(Native.MouseHookInfo));
                    lastDownTick = Environment.TickCount;
                    lastDownAt = new Point(info.X, info.Y);
                    sawDown = true;
                    // the board on top but without focus (an app took it): a click outside still closes it
                    if (!Bounds.Contains(lastDownAt) && Native.GetForegroundWindow() != Handle)
                        BeginInvoke(new Action(delegate { if (!Native.IsIconic(Handle) && Native.GetForegroundWindow() != Handle) { Program.Log("close: click outside while " + Native.ForegroundName() + " had focus"); HideBoard(); } }));
                }
            }
            return Native.CallNextHookEx(mouseHook, code, w, l);
        }

        /// Above every other window, focused (the board closes when it loses focus, so it must have it).
        void PutOnTop()
        {
            if (pinned) { ShowPinned(true); return; }
            HookClicks(true);
            TopMost = true;
            Native.SetWindowPos(Handle, (IntPtr)(-1), 0, 0, 0, 0, 0x0001 | 0x0002 | 0x0040);   // HWND_TOPMOST, NOSIZE | NOMOVE | SHOWWINDOW
            if (Native.GetForegroundWindow() != Handle) Native.ForceForeground(Handle);
            Activate();
            if (webReady) web.Focus();
        }

        void HideBoard()
        {
            if (Native.IsIconic(Handle)) return;
            hiddenAt = DateTime.Now;
            HookClicks(false);
            retake.Stop();
            if (webReady) { try { web.CoreWebView2.PostWebMessageAsString("hidden"); } catch { } }
            if (pinned) { pinBounds = Bounds; SaveWindowFile(); }   // stays pinned: comes back in this place
            TopMost = false;
            Native.SetWindowPos(Handle, (IntPtr)(-2), 0, 0, 0, 0, 0x0001 | 0x0002 | 0x0010);   // HWND_NOTOPMOST
            WindowState = FormWindowState.Minimized;
        }

        protected override void WndProc(ref Message m)
        {
            if (m.Msg == Program.ShowMessage)
            {
                if (pinned) { if (Native.IsIconic(Handle) || Native.GetForegroundWindow() != Handle) ShowPinned(true); else HideBoard(); return; }
                if (!Native.IsIconic(Handle)) HideBoard(); else ShowBoard(Cursor.Position, false);
                return;
            }
            if (m.Msg == TaskbarCreated) { InitTaskbar(); ApplyBadge(true); }
            if (m.Msg == WM_SYSCOMMAND)
            {
                int cmd = m.WParam.ToInt32() & 0xFFF0;
                if (cmd == SC_RESTORE) Program.Log("taskbar button: restore" + (Native.IsIconic(Handle) ? "" : " (already open)"));
                if (cmd == SC_RESTORE && Native.IsIconic(Handle) && pinned)
                {
                    // the taskbar button brings the pinned window back to its place
                    RestoreTo(pinBounds);
                    base.WndProc(ref m);
                    KeepAt(pinBounds);
                    ShowPinned(true);
                    return;
                }
                if (cmd == SC_RESTORE && Native.IsIconic(Handle))
                {
                    // The taskbar button: a click right after the board hid itself (it lost focus to that click) means "close".
                    if ((DateTime.Now - hiddenAt).TotalMilliseconds < 400) { Program.Log("taskbar button: closing click"); return; }
                    var anchor = Cursor.Position;
                    lastAnchor = anchor;
                    lastFromTray = false;
                    var r = Placement(anchor, false);
                    RestoreTo(r);
                    base.WndProc(ref m);
                    KeepAt(r);
                    PutOnTop();
                    if (webReady) { try { web.CoreWebView2.PostWebMessageAsString("shown"); } catch { } }
                    return;
                }
                if (cmd == SC_MINIMIZE)
                {
                    hiddenAt = DateTime.Now;
                    if (pinned && !Native.IsIconic(Handle)) { pinBounds = Bounds; SaveWindowFile(); }
                    TopMost = false;
                    HookClicks(false);
                    retake.Stop();
                    if (webReady) { try { web.CoreWebView2.PostWebMessageAsString("hidden"); } catch { } }
                }
            }
            if (m.Msg == WM_NCHITTEST)
            {
                base.WndProc(ref m);
                if (m.Result.ToInt32() == HTCLIENT) m.Result = (IntPtr)HitTest(PointToClient(Cursor.Position));
                return;
            }
            if (m.Msg == WM_NCLBUTTONDOWN)
            {
                // An edge pressed: Windows starts no sizing from it for a window without a sizing frame
                // (WS_THICKFRAME), so ask for the sizing loop itself (SC_SIZE + WMSZ_LEFT..BOTTOMRIGHT = HTLEFT..HTBOTTOMRIGHT - 9).
                int ht = m.WParam.ToInt32();
                if (ht >= 10 && ht <= 17) { Native.SendMessage(Handle, WM_SYSCOMMAND, (IntPtr)(0xF000 + ht - 9), m.LParam); return; }
            }
            if (m.Msg == WM_GETMINMAXINFO)
            {
                // not smaller than 220 x 200 (at this screen's scale) when sized by hand
                base.WndProc(ref m);
                float s = Native.DpiOf(m.HWnd) / 96f;   // also sent while the window is being created
                Marshal.WriteInt32(m.LParam, 24, (int)(220 * s));   // MINMAXINFO.ptMinTrackSize
                Marshal.WriteInt32(m.LParam, 28, (int)(200 * s));
                return;
            }
            if (m.Msg == WM_DPICHANGED) { base.WndProc(ref m); SetEdges(); return; }
            if (m.Msg == WM_XBUTTONUP || m.Msg == WM_NCXBUTTONUP)
            {
                // the mouse's back / forward buttons on the edge around the page: the page's own back and forward
                // (on the page itself the page gets them)
                int button = (m.WParam.ToInt32() >> 16) & 0xFFFF;   // XBUTTON1 = back, XBUTTON2 = forward
                if (webReady) { try { web.CoreWebView2.PostWebMessageAsJson(json.Serialize(new Dictionary<string, object> { { "type", "nav" }, { "dir", button == 1 ? "back" : "forward" } })); } catch { } }
                m.Result = (IntPtr)1;
                return;
            }
            base.WndProc(ref m);
        }

        int HitTest(Point p)
        {
            int e = Math.Max(4, Padding.Left);
            bool left = p.X < e, right = p.X >= ClientSize.Width - e, top = p.Y < e;
            bool bottom = pinned && p.Y >= ClientSize.Height - e;   // the pop-up stands on the taskbar: no bottom edge
            if (top && left) return 13;      // HTTOPLEFT
            if (top && right) return 14;     // HTTOPRIGHT
            if (bottom && left) return 16;   // HTBOTTOMLEFT
            if (bottom && right) return 17;  // HTBOTTOMRIGHT
            if (top) return 12;              // HTTOP
            if (bottom) return 15;           // HTBOTTOM
            if (left) return 10;             // HTLEFT
            if (right) return 11;            // HTRIGHT
            return HTCLIENT;
        }

        // ---------- size ----------
        Size LoadSize()
        {
            try
            {
                var d = json.Deserialize<Dictionary<string, object>>(File.ReadAllText(Path.Combine(Config.Dir, "window.json")));
                return new Size(Math.Max(220, Convert.ToInt32(d["width"])), Math.Max(200, Convert.ToInt32(d["height"])));
            }
            catch
            {
                var wa = Screen.PrimaryScreen.WorkingArea;
                float s = Native.DpiOfPoint(new Point(wa.Left + 1, wa.Top + 1)) / 96f;
                return new Size(430, (int)(wa.Height * 0.7 / s));
            }
        }

        int LoadScreenPref()
        {
            try
            {
                var d = json.Deserialize<Dictionary<string, object>>(File.ReadAllText(Path.Combine(Config.Dir, "window.json")));
                object v;
                return d.TryGetValue("screen", out v) ? Convert.ToInt32(v) : 0;
            }
            catch { return 0; }
        }

        void SaveWindowFile()
        {
            var d = new Dictionary<string, object> { { "width", logicalSize.Width }, { "height", logicalSize.Height }, { "screen", screenPref }, { "pinned", pinned } };
            if (!pinBounds.IsEmpty) d["pin"] = new Dictionary<string, object> { { "x", pinBounds.X }, { "y", pinBounds.Y }, { "w", pinBounds.Width }, { "h", pinBounds.Height } };
            d["toast"] = new Dictionary<string, object> { { "seconds", toastSeconds }, { "hold", toastHold }, { "screen", toastScreen }, { "corner", toastCorner }, { "dx", toastDx }, { "dy", toastDy } };
            try { File.WriteAllText(Path.Combine(Config.Dir, "window.json"), json.Serialize(d)); } catch { }
        }

        /// The pinned window's place (screen pixels), whether the board was left pinned, and the pop-up settings.
        void LoadPin()
        {
            try
            {
                var d = json.Deserialize<Dictionary<string, object>>(File.ReadAllText(Path.Combine(Config.Dir, "window.json")));
                object v;
                pinned = d.TryGetValue("pinned", out v) && Convert.ToBoolean(v);
                var p = d.TryGetValue("pin", out v) ? v as Dictionary<string, object> : null;
                if (p != null) pinBounds = new Rectangle(Convert.ToInt32(p["x"]), Convert.ToInt32(p["y"]), Math.Max(220, Convert.ToInt32(p["w"])), Math.Max(200, Convert.ToInt32(p["h"])));
                var t = d.TryGetValue("toast", out v) ? v as Dictionary<string, object> : null;
                if (t != null)
                {
                    toastSeconds = Math.Max(1, Math.Min(10, Convert.ToInt32(t["seconds"])));
                    toastHold = Convert.ToBoolean(t["hold"]);
                    toastScreen = Math.Max(0, Convert.ToInt32(t["screen"]));
                    string c = Convert.ToString(t["corner"]);
                    toastCorner = c == "br" || c == "bl" || c == "tr" || c == "tl" ? c : "br";
                    toastDx = Math.Max(0, Convert.ToInt32(t["dx"]));
                    toastDy = Math.Max(0, Convert.ToInt32(t["dy"]));
                }
            }
            catch { }
        }

        void SaveSize()
        {
            if (WindowState != FormWindowState.Normal) return;
            if (pinned) { pinBounds = Bounds; SaveWindowFile(); return; }   // moved or resized freely
            float s = DpiScale;
            logicalSize = new Size((int)(Width / s), (int)(Height / s));
            SaveWindowFile();
            // keep it standing on the taskbar after a resize from the top
            var r = Placement(new Point(Left + Width / 2, Bottom), false);
            Bounds = new Rectangle(Left, r.Top, Width, r.Height);   // never taller than the screen above its taskbar
        }

        // ---------- server ----------
        /// Starts the server when nothing listens on its port. One that listens but stays silent is only slow
        /// at first (a second copy could not take the port anyway): after five minutes a new copy replaces it.
        void EnsureServer()
        {
            if ((DateTime.Now - startedServerAt).TotalSeconds < 60) return;
            if (cfg.Root.Length == 0 || !File.Exists(Path.Combine(cfg.Root, "server.mjs"))) return;
            int owner = Native.PortOwner(cfg.Port);
            if (owner != 0)
            {
                if (silentSince == DateTime.MinValue || (DateTime.Now - silentSince).TotalMinutes < 5) return;
                Program.Log("server: no answer for 5 minutes, replacing pid " + owner);
                silentSince = DateTime.MinValue;   // the new copy gets its own five minutes
            }
            startedServerAt = DateTime.Now;
            try
            {
                var psi = new ProcessStartInfo(cfg.Node, "--no-warnings \"" + Path.Combine(cfg.Root, "server.mjs") + "\"");
                psi.UseShellExecute = false;
                psi.CreateNoWindow = true;
                psi.WindowStyle = ProcessWindowStyle.Hidden;
                psi.WorkingDirectory = cfg.Root;
                psi.EnvironmentVariables["AGENT_BOARD_PORT"] = cfg.Port.ToString();
                if (owner != 0) psi.EnvironmentVariables["AGENT_BOARD_REPLACE"] = owner.ToString();   // server.mjs checks it is its own before ending it
                using (Process.Start(psi)) { }   // a second copy exits by itself when one already answers
            }
            catch { }
        }

        string Get(string path)
        {
            var req = (HttpWebRequest)WebRequest.Create("http://127.0.0.1:" + cfg.Port + path);
            req.Proxy = null;
            req.Timeout = 10000;
            using (var res = (HttpWebResponse)req.GetResponse())
            using (var rd = new StreamReader(res.GetResponseStream(), Encoding.UTF8))
                return rd.ReadToEnd();
        }

        async void Poll()
        {
            if (polling) return;
            polling = true;
            if ((DateTime.Now - polledAt).TotalMinutes > 2) silentSince = DateTime.MinValue;   // the PC slept: count afresh
            polledAt = DateTime.Now;
            try
            {
                int since = seq;
                string body = await Task.Run(() => Get("/api/tray?since=" + since));
                silentSince = DateTime.MinValue;
                var d = json.Deserialize<Dictionary<string, object>>(body);
                failures = 0;
                int working = Convert.ToInt32(d["working"]), attention = Convert.ToInt32(d["attention"]);
                object uv;
                int unread = d.TryGetValue("unread", out uv) && uv != null ? Convert.ToInt32(uv) : 0;
                string tip = d["tooltip"] as string ?? "에이전트 현황";
                SetBadge((attention > 0 ? "a" + attention : working > 0 ? "w" + working : "idle") + "|" + unread);
                // NotifyIcon.Text throws past 63 characters here (.NET Framework): that once failed every poll,
                // so no notification ever showed and the server was started again and again
                try { tray.Text = tip.Length > 63 ? tip.Substring(0, 62) + "…" : tip; } catch (Exception ex) { Program.Log("tooltip: " + ex.Message); }
                object av;
                var askList = d.TryGetValue("asks", out av) ? av as ArrayList : null;
                if (askList != null) foreach (Dictionary<string, object> q in askList) ShowAsk(q);
                var events = d["events"] as ArrayList;
                if (seq >= 0 && events != null && events.Count > 0)
                {
                    if (pinned && !Native.IsIconic(Handle))
                        Program.Log("notify (shown in the pinned window): " + events.Count);   // the pinned window shows it: no pop-up
                    else if (events.Count > 3)
                    {
                        // a burst: one pop-up that opens the room list
                        var rooms = new List<string>();
                        foreach (Dictionary<string, object> e in events) { string t = Str(e, "title"); if (!rooms.Contains(t)) rooms.Add(t); }
                        ShowToast(new ToastInfo { Title = "새 알림 " + events.Count + "개", Body = string.Join(" · ", rooms.Take(4).ToArray()), Room = "", Icon = "info", Mark = "알" });
                    }
                    else foreach (Dictionary<string, object> e in events)
                    {
                        string room = Str(e, "room"), agent = Str(e, "agent"), icon = Str(e, "icon"), title = Str(e, "title");
                        ShowToast(new ToastInfo { Title = title, Body = Str(e, "body"), Room = room, Icon = room.StartsWith("ai:") ? "ai" : icon, Agent = agent, Mark = MarkOf(title, agent), Kind = Str(e, "kind") });
                    }
                }
                seq = Convert.ToInt32(d["seq"]);
            }
            catch (Exception ex)
            {
                failures++;
                var we = ex as WebException;   // an error page is an answer too: only silence counts
                if (we != null && we.Status != WebExceptionStatus.ProtocolError) { if (silentSince == DateTime.MinValue) silentSince = DateTime.Now; }
                else silentSince = DateTime.MinValue;
                if (failures == 2) Program.Log("status: " + ex.GetType().Name + ": " + ex.Message);
                if (failures >= 2) { SetBadge("error"); EnsureServer(); }
            }
            finally { polling = false; }
        }

        // ---------- pop-ups (drawn here, not Windows notifications) ----------
        // At most three cards stacked from a corner of a screen; each goes after toastSeconds (kept while the
        // pointer is on it, if toastHold). Dragging one moves the stack and remembers the place as a distance
        // from the nearest corner of that screen (which becomes the pop-ups' screen). Clicking one opens its room:
        // in the pinned window when pinned, otherwise in the pop-up board.
        readonly List<ToastForm> toasts = new List<ToastForm>();
        int toastSeconds = 2, toastScreen = 0, toastDx = 12, toastDy = 12;   // screen 0: the primary screen
        bool toastHold = true;
        string toastCorner = "br";

        static string Str(Dictionary<string, object> d, string k)
        {
            object v;
            return d.TryGetValue(k, out v) && v != null ? Convert.ToString(v) : "";
        }

        /// The letter on an AI pop-up's square: the AI's name ("Claude: 내 차례예요" -> "C").
        static string MarkOf(string title, string agent)
        {
            string t = (title ?? "").Trim();
            return t.Length > 0 ? t.Substring(0, 1).ToUpperInvariant() : "?";
        }

        Screen ToastScreen()
        {
            var all = OrderedScreens();
            return toastScreen > 0 && toastScreen <= all.Length ? all[toastScreen - 1] : Screen.PrimaryScreen;
        }

        void ShowToast(ToastInfo info)
        {
            try
            {
                var t = new ToastForm(info, dark);
                t.Clicked += OnToastClicked;
                t.Gone += delegate(ToastForm f) { toasts.Remove(f); LayoutToasts(null); };
                t.Dropped += OnToastDropped;
                toasts.Insert(0, t);
                while (toasts.Count > 3) { var old = toasts[toasts.Count - 1]; toasts.RemoveAt(toasts.Count - 1); old.Close(); }
                LayoutToasts(null);
                t.Appear(toastSeconds, toastHold);
                Program.Log("pop-up: " + info.Title);
            }
            catch (Exception ex) { Program.Log("pop-up: " + ex.Message); }
        }

        /// Places the cards: the newest at the remembered spot, older ones stacked away from the corner.
        void LayoutToasts(ToastForm skip)
        {
            var wa = ToastScreen().WorkingArea;
            float s = Native.DpiOfPoint(new Point(wa.Left + wa.Width / 2, wa.Top + wa.Height / 2)) / 96f;
            int gap = (int)(8 * s);
            bool right = toastCorner[1] == 'r', bottom = toastCorner[0] == 'b';
            int y = bottom ? wa.Bottom - (int)(toastDy * s) : wa.Top + (int)(toastDy * s);
            // questions first (nearest the corner), then the pop-ups
            var cards = new List<IStackCard>();
            foreach (var a in asks) cards.Add(a);
            foreach (var t in toasts) cards.Add(t);
            foreach (var t in cards)
            {
                var size = t.SizeFor(s);
                int x = right ? wa.Right - (int)(toastDx * s) - size.Width : wa.Left + (int)(toastDx * s);
                int top = bottom ? y - size.Height : y;
                x = Math.Max(wa.Left, Math.Min(x, wa.Right - size.Width));
                top = Math.Max(wa.Top, Math.Min(top, wa.Bottom - size.Height));
                if (t != skip) t.PlaceAt(new Rectangle(x, top, size.Width, size.Height));
                y = bottom ? top - gap : top + size.Height + gap;
            }
        }

        // ---------- questions before something takes the screen (POST /api/ask) ----------
        readonly List<AskForm> asks = new List<AskForm>();
        readonly HashSet<string> askSeen = new HashSet<string>();

        /// Shows an open question once: a card with its buttons and the time left; shown also over the pinned window.
        void ShowAsk(Dictionary<string, object> q)
        {
            string id = Str(q, "id");
            if (id.Length == 0 || askSeen.Contains(id)) return;
            askSeen.Add(id);
            try
            {
                var buttons = new List<KeyValuePair<string, string>>();
                var bl = q.ContainsKey("buttons") ? q["buttons"] as ArrayList : null;
                if (bl != null) foreach (Dictionary<string, object> b in bl) buttons.Add(new KeyValuePair<string, string>(Str(b, "id"), Str(b, "label")));
                int left = Convert.ToInt32(q.ContainsKey("left") ? q["left"] : 180);
                var f = new AskForm(id, Str(q, "title"), Str(q, "body"), buttons, DateTime.Now.AddSeconds(left), dark);
                string raise = Str(q, "raise");
                string first = buttons.Count > 0 ? buttons[0].Key : "";
                f.Answered += delegate(AskForm a, string answer)
                {
                    // the click lets this app hand the foreground on: bring the asked-for program forward (the first button)
                    Native.AllowSetForegroundWindow(-1);
                    if (answer == first && raise.Length > 0) RaiseProgram(raise);
                    PostAnswer(a.Id, answer);
                };
                f.FormClosed += delegate { asks.Remove(f); LayoutToasts(null); };
                asks.Insert(0, f);
                LayoutToasts(null);
                f.Appear();
                Program.Log("question: " + Str(q, "title"));
            }
            catch (Exception ex) { Program.Log("question: " + ex.Message); }
        }

        void RaiseProgram(string name)
        {
            try
            {
                foreach (var p in Process.GetProcessesByName(name))
                {
                    IntPtr h = p.MainWindowHandle;
                    if (h == IntPtr.Zero) continue;
                    if (Native.IsIconic(h)) Native.ShowWindow(h, 9);
                    Native.ForceForeground(h);
                    Program.Log("question: brought " + name + " forward" + (Native.ForegroundPid() == p.Id ? "" : " - not in front"));
                    return;
                }
                Program.Log("question: no window of " + name);
            }
            catch (Exception ex) { Program.Log("question: raise " + name + ": " + ex.Message); }
        }

        void PostAnswer(string id, string answer)
        {
            string body = json.Serialize(new Dictionary<string, object> { { "id", id }, { "answer", answer } });
            Task.Run(delegate
            {
                try
                {
                    var req = (HttpWebRequest)WebRequest.Create("http://127.0.0.1:" + cfg.Port + "/api/ask/answer");
                    req.Method = "POST";
                    req.Proxy = null;
                    req.Timeout = 10000;
                    req.ContentType = "application/json";
                    req.Headers["X-Agent-Board"] = "1";
                    byte[] data = Encoding.UTF8.GetBytes(body);
                    using (var st = req.GetRequestStream()) st.Write(data, 0, data.Length);
                    using (var res = (HttpWebResponse)req.GetResponse()) { }
                    Program.Log("question answered: " + answer);
                }
                catch (Exception ex) { Program.Log("question answer failed: " + ex.Message); }
            });
        }

        void OnToastClicked(ToastForm t)
        {
            string room = t.Info.Room;
            toasts.Remove(t);
            t.Close();
            LayoutToasts(null);
            ShowBoard(TrayAnchor(), true);   // the pinned window when pinned, otherwise the pop-up board
            if (webReady) { try { web.CoreWebView2.PostWebMessageAsJson(json.Serialize(new Dictionary<string, object> { { "type", "open" }, { "room", room } })); } catch { } }
        }

        /// A card was dragged: its place becomes the stack's, measured from the nearest corner of its screen.
        void OnToastDropped(ToastForm t)
        {
            var r = t.Bounds;
            var sc = Screen.FromRectangle(r);
            var wa = sc.WorkingArea;
            float s = Native.DpiOfPoint(new Point(wa.Left + wa.Width / 2, wa.Top + wa.Height / 2)) / 96f;
            bool right = r.Left + r.Width / 2 > wa.Left + wa.Width / 2, bottom = r.Top + r.Height / 2 > wa.Top + wa.Height / 2;
            toastCorner = (bottom ? "b" : "t") + (right ? "r" : "l");
            toastDx = Math.Max(0, (int)((right ? wa.Right - r.Right : r.Left - wa.Left) / s));
            toastDy = Math.Max(0, (int)((bottom ? wa.Bottom - r.Bottom : r.Top - wa.Top) / s));
            var all = OrderedScreens();
            int idx = Array.FindIndex(all, delegate(Screen x) { return x.DeviceName == sc.DeviceName; });
            if (ToastScreen().DeviceName != sc.DeviceName) toastScreen = sc.Primary ? 0 : idx + 1;
            toasts.Remove(t);
            toasts.Insert(0, t);
            LayoutToasts(t);
            SaveWindowFile();
            SendToast();
            Program.Log("pop-up moved: " + toastCorner + " " + toastDx + "," + toastDy + " on screen " + toastScreen);
        }

        void SetToast(Dictionary<string, object> d)
        {
            object v;
            if (d.TryGetValue("seconds", out v)) toastSeconds = Math.Max(1, Math.Min(10, Convert.ToInt32(v)));
            if (d.TryGetValue("hold", out v)) toastHold = Convert.ToBoolean(v);
            if (d.TryGetValue("screen", out v)) { int n = Convert.ToInt32(v); toastScreen = n < 0 || n > OrderedScreens().Length ? 0 : n; }
            SaveWindowFile();
            LayoutToasts(null);
            SendToast();
        }

        void ResetToastPlace()
        {
            toastCorner = "br"; toastDx = 12; toastDy = 12;
            SaveWindowFile();
            LayoutToasts(null);
            SendToast();
        }

        void SendToast()
        {
            if (!webReady) return;
            var list = new List<object> { new Dictionary<string, object> { { "value", 0 }, { "label", "주 화면" } } };
            foreach (var o in ScreenOptions()) if (o.Key > 0) list.Add(new Dictionary<string, object> { { "value", o.Key }, { "label", o.Value } });
            try { web.CoreWebView2.PostWebMessageAsJson(json.Serialize(new Dictionary<string, object> { { "type", "toast" }, { "seconds", toastSeconds }, { "hold", toastHold }, { "screen", toastScreen }, { "options", list } })); } catch { }
        }

        // ---------- icon and badge ----------
        void InitTaskbar()
        {
            try { taskbar = (Native.ITaskbarList3)new Native.TaskbarList(); taskbar.HrInit(); } catch { taskbar = null; }
        }

        void SetBadge(string state)
        {
            if (state == badge) return;
            badge = state;
            ApplyBadge(false);
        }

        void ApplyBadge(bool overlayOnly)
        {
            Color c; string text;
            string state = badge, unreadText = "";
            int bar = badge.IndexOf('|');
            if (bar >= 0)
            {
                state = badge.Substring(0, bar);
                int unread;
                if (int.TryParse(badge.Substring(bar + 1), out unread) && unread > 0) unreadText = unread > 9 ? "9+" : unread.ToString();
            }
            if (state == "error") { c = Color.FromArgb(220, 38, 38); text = "!"; }
            else if (state.StartsWith("a")) { c = Color.FromArgb(217, 119, 6); text = state.Substring(1); }
            else if (state.StartsWith("w")) { c = Color.FromArgb(37, 99, 235); text = state.Substring(1); }
            else { c = Color.FromArgb(107, 114, 128); text = ""; }
            if (text.Length > 2) text = "99";
            if (!overlayOnly)
            {
                IntPtr old = trayIconHandle;
                trayIconHandle = Draw(32, c, text, true, unreadText);
                tray.Icon = Icon.FromHandle(trayIconHandle);
                if (old != IntPtr.Zero) Native.DestroyIcon(old);
            }
            if (taskbar == null) return;
            IntPtr oldOverlay = overlayHandle;
            bool any = text.Length > 0 || unreadText.Length > 0;
            overlayHandle = any ? Draw(32, c, text, false, unreadText) : IntPtr.Zero;
            string what = text.Length > 0 ? (state.StartsWith("a") ? "내 차례 " : state == "error" ? "연결 안 됨" : "작업 중 ") + (state == "error" ? "" : text) : "";
            if (unreadText.Length > 0) what = (what.Length > 0 ? what + " · " : "") + "안 읽은 알림 " + unreadText;
            try { taskbar.SetOverlayIcon(Handle, overlayHandle, what); } catch { }
            if (oldOverlay != IntPtr.Zero) Native.DestroyIcon(oldOverlay);
        }

        /// The tray icon: a rounded square in the state's colour with the count (or a pulse line).
        /// The overlay: a round badge with the count. Unread notices add a red dot with their number at the
        /// top right, like a chat app's (the overlay with nothing else to show is that red dot alone).
        static IntPtr Draw(int size, Color c, string text, bool square, string unread)
        {
            if (unread.Length == 0) return Draw(size, c, text, square);
            using (var bmp = new Bitmap(size, size))
            using (var g = Graphics.FromImage(bmp))
            {
                g.SmoothingMode = SmoothingMode.AntiAlias;
                g.TextRenderingHint = TextRenderingHint.AntiAliasGridFit;
                g.Clear(Color.Transparent);
                if (square || text.Length > 0)
                {
                    // the state, a little smaller, at the bottom left
                    IntPtr inner = Draw(size, c, text, square);
                    using (var ico = Icon.FromHandle(inner))
                    using (var ib = ico.ToBitmap())
                        g.DrawImage(ib, new Rectangle(0, (int)(size * 0.22f), (int)(size * 0.78f), (int)(size * 0.78f)));
                    Native.DestroyIcon(inner);
                }
                float d = square || text.Length > 0 ? size * 0.6f : size - 1;
                var dot = new RectangleF(size - d, 0, d - 0.5f, d - 0.5f);
                using (var red = new SolidBrush(Color.FromArgb(239, 68, 68))) g.FillEllipse(red, dot);
                float fs = unread.Length == 1 ? d * 0.66f : d * 0.5f;
                using (var f = new Font("Segoe UI", fs, FontStyle.Bold, GraphicsUnit.Pixel))
                using (var sf = new StringFormat { Alignment = StringAlignment.Center, LineAlignment = StringAlignment.Center })
                    g.DrawString(unread, f, Brushes.White, new RectangleF(dot.X, dot.Y + d * 0.03f, dot.Width, dot.Height), sf);
                return bmp.GetHicon();
            }
        }

        static IntPtr Draw(int size, Color c, string text, bool square)
        {
            using (var bmp = new Bitmap(size, size))
            using (var g = Graphics.FromImage(bmp))
            {
                g.SmoothingMode = SmoothingMode.AntiAlias;
                g.TextRenderingHint = TextRenderingHint.AntiAliasGridFit;
                g.Clear(Color.Transparent);
                using (var brush = new SolidBrush(c))
                {
                    if (square)
                    {
                        using (var path = Rounded(new RectangleF(1, 1, size - 2, size - 2), size * 0.26f)) g.FillPath(brush, path);
                    }
                    else g.FillEllipse(brush, 0, 0, size - 1, size - 1);
                }
                if (text.Length > 0)
                {
                    float fs = text.Length == 1 ? size * 0.62f : size * 0.48f;
                    using (var f = new Font("Segoe UI", fs, FontStyle.Bold, GraphicsUnit.Pixel))
                    using (var sf = new StringFormat { Alignment = StringAlignment.Center, LineAlignment = StringAlignment.Center })
                        g.DrawString(text, f, Brushes.White, new RectangleF(0, size * 0.02f, size, size), sf);
                }
                else
                {
                    float u = size / 32f;
                    using (var pen = new Pen(Color.White, 2.6f * u) { LineJoin = LineJoin.Round, StartCap = LineCap.Round, EndCap = LineCap.Round })
                        g.DrawLines(pen, new[] { new PointF(6 * u, 17 * u), new PointF(11 * u, 17 * u), new PointF(14 * u, 9 * u), new PointF(18 * u, 24 * u), new PointF(21 * u, 15 * u), new PointF(26 * u, 15 * u) });
                }
                return bmp.GetHicon();
            }
        }

        static GraphicsPath Rounded(RectangleF r, float rad)
        {
            var p = new GraphicsPath();
            float d = rad * 2;
            p.AddArc(r.X, r.Y, d, d, 180, 90);
            p.AddArc(r.Right - d, r.Y, d, d, 270, 90);
            p.AddArc(r.Right - d, r.Bottom - d, d, d, 0, 90);
            p.AddArc(r.X, r.Bottom - d, d, d, 90, 90);
            p.CloseFigure();
            return p;
        }
    }

    interface IStackCard
    {
        Size SizeFor(float s);
        void PlaceAt(Rectangle r);
    }

    class ToastInfo
    {
        public string Title = "", Body = "", Room = "", Icon = "info", Agent = "", Mark = "?", Kind = "";
    }

    /// One pop-up card, drawn here with GDI: a coloured square with a letter (the AI's brand colour, or the
    /// room's: chat and info rooms rose, 자동화 green), the title, the time, two lines of text and a close mark. Shown without
    /// taking the keyboard from anyone; dragged by itself; clicked to open its room.
    class ToastForm : Form, IStackCard
    {
        public readonly ToastInfo Info;
        public event Action<ToastForm> Clicked, Gone, Dropped;
        readonly bool dark;
        readonly DateTime shownAt = DateTime.Now;
        readonly System.Windows.Forms.Timer life = new System.Windows.Forms.Timer();
        bool hover, hold, down, dragged, overClose;
        Point downAt, formAtDown;
        float scale = 1f;

        public ToastForm(ToastInfo info, bool dark)
        {
            Info = info;
            this.dark = dark;
            Text = "에이전트 현황 알림";
            FormBorderStyle = FormBorderStyle.None;
            ShowInTaskbar = false;
            StartPosition = FormStartPosition.Manual;
            TopMost = true;
            DoubleBuffered = true;
            BackColor = dark ? Color.FromArgb(43, 43, 43) : Color.White;
            life.Tick += delegate { life.Stop(); if (!(hold && hover)) Close(); };
            MouseEnter += delegate { hover = true; if (hold) life.Stop(); };
            MouseLeave += delegate
            {
                hover = false; overClose = false; Invalidate();
                if (hold && !IsDisposed) { life.Stop(); life.Start(); }   // the full time again once the pointer leaves
            };
            MouseDown += delegate(object o, MouseEventArgs e)
            {
                if (e.Button != MouseButtons.Left) return;
                down = true; dragged = false; downAt = Cursor.Position; formAtDown = Location;
            };
            MouseMove += delegate(object o, MouseEventArgs e)
            {
                bool oc = CloseBox.Contains(e.Location);
                if (oc != overClose) { overClose = oc; Invalidate(); }
                if (!down) return;
                var p = Cursor.Position;
                if (!dragged && Math.Abs(p.X - downAt.X) + Math.Abs(p.Y - downAt.Y) > 4) dragged = true;
                if (dragged) Location = new Point(formAtDown.X + p.X - downAt.X, formAtDown.Y + p.Y - downAt.Y);
            };
            MouseUp += delegate(object o, MouseEventArgs e)
            {
                if (!down) return;
                down = false;
                if (dragged) { if (Dropped != null) Dropped(this); return; }
                if (CloseBox.Contains(e.Location)) { Close(); return; }
                if (Clicked != null) Clicked(this);
            };
            FormClosed += delegate { life.Stop(); life.Dispose(); if (Gone != null) Gone(this); };
        }

        protected override bool ShowWithoutActivation { get { return true; } }

        protected override CreateParams CreateParams
        {
            get
            {
                var cp = base.CreateParams;
                cp.ExStyle |= 0x08000000 | 0x00000080 | 0x00000008;   // WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW | WS_EX_TOPMOST
                return cp;
            }
        }

        public Size SizeFor(float s) { scale = s; return new Size((int)(340 * s), (int)(80 * s)); }

        public void PlaceAt(Rectangle r) { Bounds = r; Invalidate(); }

        public void Appear(int seconds, bool keepUnderPointer)
        {
            hold = keepUnderPointer;
            life.Interval = Math.Max(1, seconds) * 1000;
            Show();   // without activation (ShowWithoutActivation)
            Native.RoundCorners(Handle);
            Native.SetWindowPos(Handle, (IntPtr)(-1), 0, 0, 0, 0, 0x0001u | 0x0002u | 0x0010u);   // HWND_TOPMOST, NOSIZE | NOMOVE | NOACTIVATE
            life.Start();
        }

        Rectangle CloseBox { get { return new Rectangle(Width - (int)(30 * scale), (int)(6 * scale), (int)(24 * scale), (int)(22 * scale)); } }

        static Color ColorOf(ToastInfo i)
        {
            if (i.Icon == "ai")
            {
                switch (i.Agent)
                {
                    case "claude": return Color.FromArgb(217, 119, 87);
                    case "claude-chat": return Color.FromArgb(180, 83, 47);
                    case "codex": case "chatgpt": return Color.FromArgb(16, 163, 127);
                    case "gemini": return Color.FromArgb(66, 133, 244);
                    case "antigravity": return Color.FromArgb(52, 168, 83);
                    case "kiro": return Color.FromArgb(124, 58, 237);
                    case "amp": return Color.FromArgb(244, 63, 94);
                    case "kilo": return Color.FromArgb(245, 158, 11);
                    case "vscode-copilot": return Color.FromArgb(0, 122, 204);
                    default: return Color.FromArgb(37, 99, 235);
                }
            }
            switch (i.Icon)
            {
                case "auto": return Color.FromArgb(5, 150, 105);
                case "news": return Color.FromArgb(8, 145, 178);
                case "bot": return Color.FromArgb(124, 58, 237);
                case "alert": return Color.FromArgb(220, 38, 38);
                default: return Color.FromArgb(225, 29, 72);   // chat, info: the 알림 tab's rose
            }
        }

        protected override void OnPaint(PaintEventArgs e)
        {
            var g = e.Graphics;
            g.SmoothingMode = SmoothingMode.AntiAlias;
            g.TextRenderingHint = TextRenderingHint.ClearTypeGridFit;
            float s = scale;
            Color fg = dark ? Color.FromArgb(242, 242, 242) : Color.FromArgb(27, 27, 27);
            Color muted = dark ? Color.FromArgb(180, 180, 180) : Color.FromArgb(97, 97, 97);
            Color line = dark ? Color.FromArgb(70, 70, 70) : Color.FromArgb(220, 220, 220);
            using (var pen = new Pen(line)) g.DrawRectangle(pen, 0, 0, Width - 1, Height - 1);
            // the square with a letter
            var sq = new RectangleF(12 * s, 13 * s, 32 * s, 32 * s);
            using (var path = new GraphicsPath())
            {
                float d = 18 * s;
                path.AddArc(sq.X, sq.Y, d, d, 180, 90); path.AddArc(sq.Right - d, sq.Y, d, d, 270, 90);
                path.AddArc(sq.Right - d, sq.Bottom - d, d, d, 0, 90); path.AddArc(sq.X, sq.Bottom - d, d, d, 90, 90); path.CloseFigure();
                using (var b = new SolidBrush(ColorOf(Info))) g.FillPath(b, path);
            }
            using (var f = new Font("Malgun Gothic", 14 * s, FontStyle.Bold, GraphicsUnit.Pixel))
                TextRenderer.DrawText(g, Info.Mark, f, Rectangle.Round(sq), Color.White, TextFormatFlags.HorizontalCenter | TextFormatFlags.VerticalCenter | TextFormatFlags.NoPrefix | TextFormatFlags.NoPadding);
            int x0 = (int)(54 * s), right = Width - (int)(34 * s);
            string when = shownAt.ToString("HH:mm");
            using (var small = new Font("Segoe UI", 11.5f * s, FontStyle.Regular, GraphicsUnit.Pixel))
            {
                var tw = TextRenderer.MeasureText(g, when, small, Size.Empty, TextFormatFlags.NoPadding);
                TextRenderer.DrawText(g, when, small, new Point(right - tw.Width, (int)(11 * s)), muted, TextFormatFlags.NoPadding);
                using (var bold = new Font("Malgun Gothic", 13 * s, FontStyle.Bold, GraphicsUnit.Pixel))
                    TextRenderer.DrawText(g, Info.Title, bold, new Rectangle(x0, (int)(9 * s), right - tw.Width - (int)(8 * s) - x0, (int)(20 * s)), fg, TextFormatFlags.EndEllipsis | TextFormatFlags.NoPrefix | TextFormatFlags.SingleLine);
            }
            using (var body = new Font("Malgun Gothic", 12 * s, FontStyle.Regular, GraphicsUnit.Pixel))
                TextRenderer.DrawText(g, Info.Body, body, new Rectangle(x0, (int)(31 * s), Width - x0 - (int)(14 * s), (int)(38 * s)), muted, TextFormatFlags.WordBreak | TextFormatFlags.EndEllipsis | TextFormatFlags.NoPrefix | TextFormatFlags.TextBoxControl);
            // the close mark
            var cb = CloseBox;
            if (overClose) using (var hb = new SolidBrush(dark ? Color.FromArgb(70, 70, 70) : Color.FromArgb(235, 235, 235))) g.FillRectangle(hb, cb);
            float cx = cb.X + cb.Width / 2f, cy = cb.Y + cb.Height / 2f, r = 4.5f * s;
            using (var cp = new Pen(muted, 1.6f * s)) { g.DrawLine(cp, cx - r, cy - r, cx + r, cy + r); g.DrawLine(cp, cx - r, cy + r, cx + r, cy - r); }
        }
    }

    /// A question card: title, a line of text, "2:41 남음" counting down, and up to three buttons.
    /// Clicking a button answers it; at the deadline it goes away unanswered (the asking script decides what that means).
    class AskForm : Form, IStackCard
    {
        public readonly string Id;
        public event Action<AskForm, string> Answered;
        readonly string title, body;
        readonly List<KeyValuePair<string, string>> buttons;
        readonly DateTime deadline;
        readonly bool dark;
        readonly System.Windows.Forms.Timer tick = new System.Windows.Forms.Timer { Interval = 1000 };
        float scale = 1f;
        int hot = -1;

        public AskForm(string id, string title, string body, List<KeyValuePair<string, string>> buttons, DateTime deadline, bool dark)
        {
            Id = id; this.title = title; this.body = body; this.buttons = buttons; this.deadline = deadline; this.dark = dark;
            Text = "에이전트 현황 질문";
            FormBorderStyle = FormBorderStyle.None;
            ShowInTaskbar = false;
            StartPosition = FormStartPosition.Manual;
            TopMost = true;
            DoubleBuffered = true;
            BackColor = dark ? Color.FromArgb(43, 43, 43) : Color.White;
            tick.Tick += delegate { if (DateTime.Now >= deadline) Close(); else Invalidate(); };
            MouseMove += delegate(object o, MouseEventArgs e) { int h = HitButton(e.Location); if (h != hot) { hot = h; Invalidate(); } };
            MouseLeave += delegate { hot = -1; Invalidate(); };
            MouseUp += delegate(object o, MouseEventArgs e)
            {
                if (e.Button != MouseButtons.Left) return;
                int h = HitButton(e.Location);
                if (h < 0) return;
                if (Answered != null) Answered(this, buttons[h].Key);
                Close();
            };
            FormClosed += delegate { tick.Stop(); tick.Dispose(); };
        }

        protected override bool ShowWithoutActivation { get { return true; } }
        protected override CreateParams CreateParams
        {
            get { var cp = base.CreateParams; cp.ExStyle |= 0x08000000 | 0x00000080 | 0x00000008; return cp; }
        }

        public Size SizeFor(float s) { scale = s; return new Size((int)(340 * s), (int)(124 * s)); }
        public void PlaceAt(Rectangle r) { Bounds = r; Invalidate(); }

        public void Appear()
        {
            Show();
            Native.RoundCorners(Handle);
            Native.SetWindowPos(Handle, (IntPtr)(-1), 0, 0, 0, 0, 0x0001u | 0x0002u | 0x0010u);
            tick.Start();
        }

        Rectangle ButtonRect(int i)
        {
            float s = scale;
            int n = Math.Max(1, buttons.Count), pad = (int)(12 * s), gap = (int)(6 * s), h = (int)(30 * s);
            int w = (Width - 2 * pad - (n - 1) * gap) / n;
            return new Rectangle(pad + i * (w + gap), Height - pad - h, w, h);
        }

        int HitButton(Point p)
        {
            for (int i = 0; i < buttons.Count; i++) if (ButtonRect(i).Contains(p)) return i;
            return -1;
        }

        protected override void OnPaint(PaintEventArgs e)
        {
            var g = e.Graphics;
            g.SmoothingMode = SmoothingMode.AntiAlias;
            float s = scale;
            Color fg = dark ? Color.FromArgb(242, 242, 242) : Color.FromArgb(27, 27, 27);
            Color muted = dark ? Color.FromArgb(180, 180, 180) : Color.FromArgb(97, 97, 97);
            Color line = dark ? Color.FromArgb(70, 70, 70) : Color.FromArgb(220, 220, 220);
            Color rose = Color.FromArgb(225, 29, 72);
            using (var pen = new Pen(rose, 1.5f * s)) g.DrawRectangle(pen, 0, 0, Width - 1, Height - 1);
            int x0 = (int)(14 * s);
            var left = deadline - DateTime.Now;
            if (left < TimeSpan.Zero) left = TimeSpan.Zero;
            string when = string.Format("{0}:{1:00} 남음", (int)left.TotalMinutes, left.Seconds);
            using (var small = new Font("Malgun Gothic", 11.5f * s, FontStyle.Bold, GraphicsUnit.Pixel))
            {
                var tw = TextRenderer.MeasureText(g, when, small, Size.Empty, TextFormatFlags.NoPadding);
                TextRenderer.DrawText(g, when, small, new Point(Width - x0 - tw.Width, (int)(11 * s)), rose, TextFormatFlags.NoPadding);
                using (var bold = new Font("Malgun Gothic", 13 * s, FontStyle.Bold, GraphicsUnit.Pixel))
                    TextRenderer.DrawText(g, title, bold, new Rectangle(x0, (int)(9 * s), Width - 2 * x0 - tw.Width - (int)(8 * s), (int)(20 * s)), fg, TextFormatFlags.EndEllipsis | TextFormatFlags.NoPrefix | TextFormatFlags.SingleLine);
            }
            using (var f = new Font("Malgun Gothic", 12 * s, FontStyle.Regular, GraphicsUnit.Pixel))
                TextRenderer.DrawText(g, body, f, new Rectangle(x0, (int)(32 * s), Width - 2 * x0, (int)(36 * s)), muted, TextFormatFlags.WordBreak | TextFormatFlags.EndEllipsis | TextFormatFlags.NoPrefix | TextFormatFlags.TextBoxControl);
            for (int i = 0; i < buttons.Count; i++)
            {
                var r = ButtonRect(i);
                bool primary = i == 0;
                Color bg = primary ? rose : (hot == i ? (dark ? Color.FromArgb(70, 70, 70) : Color.FromArgb(235, 235, 235)) : BackColor);
                if (primary && hot == i) bg = Color.FromArgb(190, 18, 60);
                using (var b = new SolidBrush(bg)) g.FillRectangle(b, r);
                if (!primary) using (var pen = new Pen(line)) g.DrawRectangle(pen, r.X, r.Y, r.Width - 1, r.Height - 1);
                using (var f = new Font("Malgun Gothic", 12 * s, FontStyle.Bold, GraphicsUnit.Pixel))
                    TextRenderer.DrawText(g, buttons[i].Value, f, r, primary ? Color.White : fg, TextFormatFlags.HorizontalCenter | TextFormatFlags.VerticalCenter | TextFormatFlags.NoPrefix | TextFormatFlags.SingleLine | TextFormatFlags.EndEllipsis);
            }
        }
    }

    static class Native
    {
        /// The process listening on 127.0.0.1:port (or on every address), 0 when none does.
        public static int PortOwner(int port)
        {
            int size = 0;
            GetExtendedTcpTable(IntPtr.Zero, ref size, false, 2, 3, 0);   // AF_INET, TCP_TABLE_OWNER_PID_LISTENER
            for (int tries = 0; tries < 3; tries++)
            {
                size += 1024;
                IntPtr buf = Marshal.AllocHGlobal(size);
                try
                {
                    uint r = GetExtendedTcpTable(buf, ref size, false, 2, 3, 0);
                    if (r == 122) continue;   // it grew meanwhile
                    if (r != 0) return 0;
                    int rows = Marshal.ReadInt32(buf);
                    for (int i = 0; i < rows; i++)
                    {
                        int at = 4 + i * 24;   // state, local address, local port (network order), remote address, remote port, pid
                        uint addr = (uint)Marshal.ReadInt32(buf, at + 4);
                        int p = (Marshal.ReadByte(buf, at + 8) << 8) | Marshal.ReadByte(buf, at + 9);
                        if (p == port && (addr == 0x0100007F || addr == 0)) return Marshal.ReadInt32(buf, at + 20);
                    }
                    return 0;
                }
                finally { Marshal.FreeHGlobal(buf); }
            }
            return 0;
        }
        [DllImport("iphlpapi.dll")] static extern uint GetExtendedTcpTable(IntPtr table, ref int size, bool order, int family, int tableClass, uint reserved);

        /// True when a window of that process leaves a message unanswered for this long.
        public static bool IsHung(int pid, uint ms)
        {
            var windows = new List<IntPtr>();
            EnumWindows(delegate(IntPtr h, IntPtr l)
            {
                uint owner;
                GetWindowThreadProcessId(h, out owner);
                var name = new StringBuilder(64);
                if (owner == (uint)pid && GetClassName(h, name, name.Capacity) > 0 && name.ToString().StartsWith("WindowsForms10.Window")) windows.Add(h);
                return true;
            }, IntPtr.Zero);
            foreach (IntPtr h in windows)
            {
                IntPtr r;
                if (SendMessageTimeout(h, 0, IntPtr.Zero, IntPtr.Zero, 0, ms, out r) == IntPtr.Zero && IsWindow(h)) return true;
            }
            return false;
        }
        delegate bool EnumWindowsProc(IntPtr h, IntPtr l);
        [DllImport("user32.dll")] static extern bool EnumWindows(EnumWindowsProc f, IntPtr l);
        [DllImport("user32.dll")] static extern bool IsWindow(IntPtr h);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder name, int max);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr SendMessageTimeout(IntPtr h, uint msg, IntPtr w, IntPtr l, uint flags, uint ms, out IntPtr result);

        [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int RegisterWindowMessage(string name);
        [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr hWnd, int msg, IntPtr w, IntPtr l);
        [DllImport("user32.dll")] public static extern IntPtr SendMessage(IntPtr hWnd, int msg, IntPtr w, IntPtr l);
        [DllImport("user32.dll")] public static extern bool ReleaseCapture();
        [DllImport("user32.dll")] public static extern bool AllowSetForegroundWindow(int pid);
        [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
        [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int cmd);
        [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr after, int x, int y, int cx, int cy, uint flags);
        [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
        [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, IntPtr pid);
        [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
        [DllImport("user32.dll")] static extern bool AttachThreadInput(uint a, uint b, bool attach);
        [DllImport("user32.dll")] static extern bool BringWindowToTop(IntPtr h);
        [StructLayout(LayoutKind.Sequential)] struct LASTINPUTINFO { public int size; public uint time; }
        [DllImport("user32.dll")] static extern bool GetLastInputInfo(ref LASTINPUTINFO info);
        [DllImport("user32.dll")] static extern short GetAsyncKeyState(int vk);
        public delegate IntPtr LowLevelProc(int code, IntPtr w, IntPtr l);
        [DllImport("user32.dll", SetLastError = true)] public static extern IntPtr SetWindowsHookEx(int id, LowLevelProc fn, IntPtr module, uint thread);
        [DllImport("user32.dll")] public static extern bool UnhookWindowsHookEx(IntPtr hook);
        [DllImport("user32.dll")] public static extern IntPtr CallNextHookEx(IntPtr hook, int code, IntPtr w, IntPtr l);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr GetModuleHandle(string name);
        /// MSLLHOOKSTRUCT (the point is in per-monitor screen pixels, like the form's bounds)
        [StructLayout(LayoutKind.Sequential)] public struct MouseHookInfo { public int X, Y; public uint MouseData, Flags, Time; public IntPtr Extra; }
        public static bool WinKeyDown() { return (GetAsyncKeyState(0x5B) & 0x8000) != 0 || (GetAsyncKeyState(0x5C) & 0x8000) != 0; }

        /// Milliseconds since the person last pressed a key or moved / clicked the mouse.
        public static long MsSinceLastInput()
        {
            var li = new LASTINPUTINFO();
            li.size = Marshal.SizeOf(typeof(LASTINPUTINFO));
            if (!GetLastInputInfo(ref li)) return 0;
            return (uint)Environment.TickCount - li.time;
        }

        public static string ForegroundName()
        {
            try { return Process.GetProcessById(ForegroundPid()).ProcessName; } catch { return "?"; }
        }

        /// The process that owns the foreground window.
        public static int ForegroundPid()
        {
            uint pid;
            GetWindowThreadProcessId(GetForegroundWindow(), out pid);
            return (int)pid;
        }
        [DllImport("user32.dll", EntryPoint = "GetWindowThreadProcessId")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);

        /// Takes the foreground back from whatever window has it, by sharing its input queue for a moment
        /// (Windows refuses a plain SetForegroundWindow once another app holds the foreground).
        public static void ForceForeground(IntPtr h)
        {
            uint fg = GetWindowThreadProcessId(GetForegroundWindow(), IntPtr.Zero), me = GetCurrentThreadId();
            if (fg == 0 || fg == me) { SetForegroundWindow(h); return; }
            AttachThreadInput(me, fg, true);
            try { BringWindowToTop(h); SetForegroundWindow(h); } finally { AttachThreadInput(me, fg, false); }
        }
        [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
        [DllImport("user32.dll")] public static extern bool DestroyIcon(IntPtr h);
        [DllImport("user32.dll")] static extern uint GetDpiForWindow(IntPtr hWnd);
        [DllImport("user32.dll")] static extern IntPtr MonitorFromPoint(POINT pt, uint flags);
        [DllImport("shcore.dll")] static extern int GetDpiForMonitor(IntPtr mon, int type, out uint x, out uint y);
        [DllImport("user32.dll")] static extern bool GetWindowPlacement(IntPtr hWnd, ref WINDOWPLACEMENT wp);
        [DllImport("user32.dll")] static extern bool SetWindowPlacement(IntPtr hWnd, ref WINDOWPLACEMENT wp);
        [DllImport("dwmapi.dll")] static extern int DwmSetWindowAttribute(IntPtr hWnd, int attr, ref int value, int size);

        [StructLayout(LayoutKind.Sequential)] struct POINT { public int X, Y; }
        [StructLayout(LayoutKind.Sequential)] struct RECT { public int Left, Top, Right, Bottom; }
        [StructLayout(LayoutKind.Sequential)] struct WINDOWPLACEMENT { public int length, flags, showCmd; public POINT min, max; public RECT normal; }

        public static uint DpiOf(IntPtr h) { try { uint d = GetDpiForWindow(h); return d == 0 ? 96 : d; } catch { return 96; } }

        public static uint DpiOfPoint(Point p)
        {
            try
            {
                uint x, y;
                var pt = new POINT { X = p.X, Y = p.Y };
                if (GetDpiForMonitor(MonitorFromPoint(pt, 2), 0, out x, out y) == 0) return x;
            }
            catch { }
            return 96;
        }

        /// Where a minimised window comes back to. Placement uses workspace coordinates (screen minus the
        /// primary work area's offset, which is not zero when the taskbar sits at the top or left).
        public static void SetNormalBounds(IntPtr h, Rectangle r)
        {
            var wp = new WINDOWPLACEMENT();
            wp.length = Marshal.SizeOf(typeof(WINDOWPLACEMENT));
            if (!GetWindowPlacement(h, ref wp)) return;
            var off = Screen.PrimaryScreen.WorkingArea.Location;
            wp.normal = new RECT { Left = r.Left - off.X, Top = r.Top - off.Y, Right = r.Right - off.X, Bottom = r.Bottom - off.Y };
            SetWindowPlacement(h, ref wp);
        }

        public static void RoundCorners(IntPtr h)
        {
            try { int round = 2; DwmSetWindowAttribute(h, 33, ref round, 4); } catch { }   // DWMWA_WINDOW_CORNER_PREFERENCE = DWMWCP_ROUND (Windows 11)
        }

        public static bool AppsUseDarkTheme()
        {
            try
            {
                using (var k = Microsoft.Win32.Registry.CurrentUser.OpenSubKey(@"Software\Microsoft\Windows\CurrentVersion\Themes\Personalize"))
                {
                    object v = k == null ? null : k.GetValue("AppsUseLightTheme");
                    return v is int && (int)v == 0;
                }
            }
            catch { return false; }
        }

        [ComImport, Guid("ea1afb91-9e28-4b86-90e9-9e9f8a5eefaf"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        public interface ITaskbarList3
        {
            void HrInit();
            void AddTab(IntPtr hwnd);
            void DeleteTab(IntPtr hwnd);
            void ActivateTab(IntPtr hwnd);
            void SetActiveAlt(IntPtr hwnd);
            void MarkFullscreenWindow(IntPtr hwnd, [MarshalAs(UnmanagedType.Bool)] bool fullscreen);
            void SetProgressValue(IntPtr hwnd, ulong done, ulong total);
            void SetProgressState(IntPtr hwnd, int flags);
            void RegisterTab(IntPtr tab, IntPtr mdi);
            void UnregisterTab(IntPtr tab);
            void SetTabOrder(IntPtr tab, IntPtr before);
            void SetTabActive(IntPtr tab, IntPtr mdi, uint reserved);
            void ThumbBarAddButtons(IntPtr hwnd, uint count, IntPtr buttons);
            void ThumbBarUpdateButtons(IntPtr hwnd, uint count, IntPtr buttons);
            void ThumbBarSetImageList(IntPtr hwnd, IntPtr images);
            void SetOverlayIcon(IntPtr hwnd, IntPtr icon, [MarshalAs(UnmanagedType.LPWStr)] string description);
            void SetThumbnailTooltip(IntPtr hwnd, [MarshalAs(UnmanagedType.LPWStr)] string tip);
            void SetThumbnailClip(IntPtr hwnd, IntPtr clip);
        }

        [ComImport, Guid("56FDF344-FD6D-11d0-958A-006097C9A090"), ClassInterface(ClassInterfaceType.None)]
        public class TaskbarList { }
    }
}
