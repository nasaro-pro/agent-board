// AgentBoard.exe: the taskbar part of agent-board (Windows 10/11, .NET Framework 4.6.2+, WebView2).
//
// - A notification-area icon and a taskbar button (pin it). Clicking either opens the board above it;
//   clicking anywhere else, Esc, or the button again closes it (the window goes back to the taskbar).
// - Both carry the state: amber with a number when agents wait for you, blue with a number while
//   agents work, grey when all rest, red "!" when the local server does not answer.
// - Notifications (an agent waits for you, an agent finished) come from the server's /api/tray.
// - The board itself is server.mjs's page (http://127.0.0.1:<port>/) in a WebView2. The page asks this
//   host to bring a window forward ({type:"focus",pid}) or to close ({type:"hide"}).
// - Starts the server when it does not answer. Size is kept in %LOCALAPPDATA%\AgentBoard\window.json.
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
            WindowState = FormWindowState.Minimized;   // lives in the taskbar from the start
            web.Dock = DockStyle.Fill;
            web.DefaultBackgroundColor = BackColor;
            Controls.Add(web);

            tray.Icon = Icon;
            tray.Text = "에이전트 현황";
            tray.Visible = true;
            tray.MouseClick += OnTrayClick;
            tray.BalloonTipClicked += delegate { ShowBoard(TrayAnchor(), true); };
            var menu = new ContextMenuStrip();
            menu.Items.Add("열기", null, delegate { ShowBoard(TrayAnchor(), true); });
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
            menu.Items.Add("끝내기", null, delegate { exiting = true; tray.Visible = false; Application.Exit(); });
            tray.ContextMenuStrip = menu;

            poll.Interval = 5000;
            poll.Tick += delegate { Poll(); };
            Deactivate += delegate
            {
                if (Native.IsIconic(Handle)) return;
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
                if (Native.IsIconic(Handle) || Native.GetForegroundWindow() == Handle) return;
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
            float scale = DpiScale;
            Padding = new Padding((int)(6 * scale), (int)(6 * scale), (int)(6 * scale), 0);   // edges to resize by
            Native.RoundCorners(Handle);
            InitTaskbar();
            EnsureServer(false);
            poll.Start();
            Poll();
            try { await InitWeb(); } catch (Exception ex) { tray.ShowBalloonTip(8000, "에이전트 현황", "화면을 띄우지 못했어요 (WebView2): " + ex.Message, ToolTipIcon.Error); }
            if (openAtStart) ShowBoard(TrayAnchor(), true);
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
                else SendScreens();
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
            }
            catch { }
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
            if (Native.IsIconic(Handle)) { holdUntil = DateTime.MinValue; return; }
            PutOnTop();   // above the target, and focused again if the target took focus (Orca does when asked to show a pane)
            holdUntil = DateTime.Now.AddMilliseconds(1500);   // the target may still take focus a moment later
        }

        // ---------- showing and hiding ----------
        void OnTrayClick(object sender, MouseEventArgs e)
        {
            if (e.Button != MouseButtons.Left) return;
            Program.Log("tray icon: click");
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
            if (!Native.IsIconic(Handle)) { bool fromTray = lastAnchor.IsEmpty || lastFromTray; Bounds = Placement(lastAnchor.IsEmpty ? TrayAnchor() : lastAnchor, fromTray); PutOnTop(); }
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
            TopMost = false;
            Native.SetWindowPos(Handle, (IntPtr)(-2), 0, 0, 0, 0, 0x0001 | 0x0002 | 0x0010);   // HWND_NOTOPMOST
            WindowState = FormWindowState.Minimized;
        }

        protected override void WndProc(ref Message m)
        {
            if (m.Msg == Program.ShowMessage)
            {
                if (!Native.IsIconic(Handle)) HideBoard(); else ShowBoard(Cursor.Position, false);
                return;
            }
            if (m.Msg == TaskbarCreated) { InitTaskbar(); ApplyBadge(true); }
            if (m.Msg == WM_SYSCOMMAND)
            {
                int cmd = m.WParam.ToInt32() & 0xFFF0;
                if (cmd == SC_RESTORE) Program.Log("taskbar button: restore" + (Native.IsIconic(Handle) ? "" : " (already open)"));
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
            base.WndProc(ref m);
        }

        int HitTest(Point p)
        {
            int e = Math.Max(4, Padding.Left);
            bool left = p.X < e, right = p.X >= ClientSize.Width - e, top = p.Y < e;
            if (top && left) return 13;      // HTTOPLEFT
            if (top && right) return 14;     // HTTOPRIGHT
            if (top) return 12;              // HTTOP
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
                return new Size(Math.Max(340, Convert.ToInt32(d["width"])), Math.Max(380, Convert.ToInt32(d["height"])));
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
            try { File.WriteAllText(Path.Combine(Config.Dir, "window.json"), "{\"width\":" + logicalSize.Width + ",\"height\":" + logicalSize.Height + ",\"screen\":" + screenPref + "}"); } catch { }
        }

        void SaveSize()
        {
            if (WindowState != FormWindowState.Normal) return;
            float s = DpiScale;
            logicalSize = new Size((int)(Width / s), (int)(Height / s));
            SaveWindowFile();
            // keep it standing on the taskbar after a resize from the top
            var r = Placement(new Point(Left + Width / 2, Bottom), false);
            Bounds = new Rectangle(Left, r.Top, Width, r.Height);   // never taller than the screen above its taskbar
        }

        // ---------- server ----------
        void EnsureServer(bool force)
        {
            if (!force && (DateTime.Now - startedServerAt).TotalSeconds < 60) return;
            if (cfg.Root.Length == 0 || !File.Exists(Path.Combine(cfg.Root, "server.mjs"))) return;
            startedServerAt = DateTime.Now;
            try
            {
                var psi = new ProcessStartInfo(cfg.Node, "--no-warnings \"" + Path.Combine(cfg.Root, "server.mjs") + "\"");
                psi.UseShellExecute = false;
                psi.CreateNoWindow = true;
                psi.WindowStyle = ProcessWindowStyle.Hidden;
                psi.WorkingDirectory = cfg.Root;
                psi.EnvironmentVariables["AGENT_BOARD_PORT"] = cfg.Port.ToString();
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
            try
            {
                int since = seq;
                string body = await Task.Run(() => Get("/api/tray?since=" + since));
                var d = json.Deserialize<Dictionary<string, object>>(body);
                failures = 0;
                int working = Convert.ToInt32(d["working"]), attention = Convert.ToInt32(d["attention"]);
                string tip = d["tooltip"] as string ?? "에이전트 현황";
                SetBadge(attention > 0 ? "a" + attention : working > 0 ? "w" + working : "idle");
                // NotifyIcon.Text throws past 63 characters here (.NET Framework): that once failed every poll,
                // so no notification ever showed and the server was started again and again
                try { tray.Text = tip.Length > 63 ? tip.Substring(0, 62) + "…" : tip; } catch (Exception ex) { Program.Log("tooltip: " + ex.Message); }
                var events = d["events"] as ArrayList;
                if (seq >= 0 && events != null && events.Count > 0)
                {
                    var last = events[events.Count - 1] as Dictionary<string, object>;
                    string title = Convert.ToString(last["title"]);
                    string text = Convert.ToString(last["body"]);
                    if (events.Count > 1) text += " (외 " + (events.Count - 1) + "개)";
                    tray.ShowBalloonTip(6000, title, text.Length > 0 ? text : title, "attention".Equals(last["kind"]) ? ToolTipIcon.Warning : ToolTipIcon.Info);
                    Program.Log("notify: " + title + (events.Count > 1 ? " (+" + (events.Count - 1) + ")" : ""));
                }
                seq = Convert.ToInt32(d["seq"]);
            }
            catch (Exception ex)
            {
                failures++;
                if (failures == 2) Program.Log("status: " + ex.GetType().Name + ": " + ex.Message);
                if (failures >= 2) { SetBadge("error"); EnsureServer(false); }
            }
            finally { polling = false; }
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
            if (badge == "error") { c = Color.FromArgb(220, 38, 38); text = "!"; }
            else if (badge.StartsWith("a")) { c = Color.FromArgb(217, 119, 6); text = badge.Substring(1); }
            else if (badge.StartsWith("w")) { c = Color.FromArgb(37, 99, 235); text = badge.Substring(1); }
            else { c = Color.FromArgb(107, 114, 128); text = ""; }
            if (text.Length > 2) text = "99";
            if (!overlayOnly)
            {
                IntPtr old = trayIconHandle;
                trayIconHandle = Draw(32, c, text, true);
                tray.Icon = Icon.FromHandle(trayIconHandle);
                if (old != IntPtr.Zero) Native.DestroyIcon(old);
            }
            if (taskbar == null) return;
            IntPtr oldOverlay = overlayHandle;
            overlayHandle = text.Length > 0 ? Draw(32, c, text, false) : IntPtr.Zero;
            try { taskbar.SetOverlayIcon(Handle, overlayHandle, text.Length > 0 ? (badge.StartsWith("a") ? "내 차례 " : badge == "error" ? "연결 안 됨" : "작업 중 ") + text : ""); } catch { }
            if (oldOverlay != IntPtr.Zero) Native.DestroyIcon(oldOverlay);
        }

        /// The tray icon: a rounded square in the state's colour with the count (or a pulse line).
        /// The overlay: a round badge with the count.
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

    static class Native
    {
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int RegisterWindowMessage(string name);
        [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr hWnd, int msg, IntPtr w, IntPtr l);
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
