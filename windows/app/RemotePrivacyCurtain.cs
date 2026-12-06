using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

internal static class RemotePrivacyCurtain
{
    private const string ClassName = "OwnRemotePrivacyCurtain";
    private const uint ExcludeFromCapture = 0x11;
    private const uint Quit = 0x0012, DisplayChange = 0x007e, RefreshDisplays = 0x8001;
    private const uint NoActivate = 0x0010, Show = 0x0040;
    private const uint ForegroundEvent = 3, ObjectShow = 0x8002, ObjectReorder = 0x8004, ObjectLocationChange = 0x800b;
    private const uint ObjectUncloaked = 0x8018, PreviousWindow = 3, OwnerWindow = 4, SkipOwnProcess = 2;
    private static readonly IntPtr Topmost = new IntPtr(-1);
    private static readonly WindowProc HandleWindow = OnWindowMessage;
    private static readonly WinEventProc HandleForeground = OnForeground;
    private static readonly WinEventProc HandleTaskbar = OnTaskbarChange;
    private static readonly StringBuilder windowClass = new StringBuilder(64);
    private static List<IntPtr> windows = new List<IntPtr>();
    private static uint threadId;
    private static IntPtr instance;

    internal static int Run()
    {
        // Windows 10 2004 introduced exclusion without painting a black area into the capture.
        if (!SetProcessDpiAwarenessContext(new IntPtr(-4))) return 1;
        threadId = GetCurrentThreadId();
        instance = GetModuleHandle(null);
        var windowClass = new WindowClass {
            procedure = HandleWindow, instance = instance, className = ClassName,
            backgroundBrush = GetStockObject(4) // BLACK_BRUSH
        };
        if (RegisterClass(ref windowClass) == 0) return 1;
        Message message;
        PeekMessage(out message, IntPtr.Zero, 0, 0, 0);
        // The parent holds this pipe for the lifetime of the authorized session.
        new Thread(delegate() {
            try { Console.In.Read(); }
            finally { PostThreadMessage(threadId, Quit, UIntPtr.Zero, IntPtr.Zero); }
        }) { IsBackground = true }.Start();

        IntPtr foregroundHook = IntPtr.Zero;
        IntPtr reorderHook = IntPtr.Zero;
        IntPtr locationHook = IntPtr.Zero;
        IntPtr uncloakedHook = IntPtr.Zero;
        bool magnificationReady = false;
        try
        {
            if (!Refresh()) return 1;
            foregroundHook = SetWinEventHook(ForegroundEvent, ForegroundEvent, IntPtr.Zero,
                HandleForeground, 0, 0, SkipOwnProcess);
            reorderHook = SetWinEventHook(ObjectShow, ObjectReorder, IntPtr.Zero, HandleTaskbar, 0, 0, SkipOwnProcess);
            locationHook = SetWinEventHook(ObjectLocationChange, ObjectLocationChange, IntPtr.Zero,
                HandleTaskbar, 0, 0, SkipOwnProcess);
            uncloakedHook = SetWinEventHook(ObjectUncloaked, ObjectUncloaked, IntPtr.Zero,
                HandleTaskbar, 0, 0, SkipOwnProcess);
            if (reorderHook == IntPtr.Zero || locationHook == IntPtr.Zero || uncloakedHook == IntPtr.Zero) return 1;
            magnificationReady = MagInitialize();
            if (!magnificationReady || !MagShowSystemCursor(false)) return 1;
            Console.WriteLine("ready");
            while (GetMessage(out message, IntPtr.Zero, 0, 0) > 0)
            {
                if (message.id == RefreshDisplays)
                {
                    if (!Refresh()) return 1;
                }
                else DispatchMessage(ref message);
            }
            return 0;
        }
        finally
        {
            if (magnificationReady)
            {
                MagShowSystemCursor(true);
                MagUninitialize();
            }
            if (foregroundHook != IntPtr.Zero) UnhookWinEvent(foregroundHook);
            if (reorderHook != IntPtr.Zero) UnhookWinEvent(reorderHook);
            if (locationHook != IntPtr.Zero) UnhookWinEvent(locationHook);
            if (uncloakedHook != IntPtr.Zero) UnhookWinEvent(uncloakedHook);
            Destroy(windows);
        }
    }

    private static bool Refresh()
    {
        var next = new List<IntPtr>();
        MonitorProc add = delegate(IntPtr monitor, IntPtr dc, ref Rect bounds, IntPtr data) {
            // Layered, transparent to hit-testing, topmost, tool window, and never activates.
            const uint extendedStyle = 0x080800a8;
            const uint popup = 0x80000000;
            IntPtr window = CreateWindowEx(extendedStyle, ClassName, "", popup, bounds.left, bounds.top,
                bounds.right - bounds.left, bounds.bottom - bounds.top, IntPtr.Zero, IntPtr.Zero, instance, IntPtr.Zero);
            if (window == IntPtr.Zero) return false;
            next.Add(window);
            uint affinity;
            return SetLayeredWindowAttributes(window, 0, 255, 2) &&
                SetWindowDisplayAffinity(window, ExcludeFromCapture) &&
                GetWindowDisplayAffinity(window, out affinity) && affinity == ExcludeFromCapture;
        };
        if (!EnumDisplayMonitors(IntPtr.Zero, IntPtr.Zero, add, IntPtr.Zero) || next.Count == 0)
        {
            Destroy(next);
            return false;
        }
        foreach (IntPtr window in next)
        {
            if (SetWindowPos(window, Topmost, 0, 0, 0, 0, NoActivate | Show | 3)) continue;
            Destroy(next);
            return false;
        }
        Destroy(windows);
        windows = next;
        // Hover previews can already be open when privacy is enabled, without a new show event.
        EnumWindows(delegate(IntPtr window, IntPtr _) {
            if (IsWindowVisible(window)) HideTaskbarPreview(window, ReadWindowClass(window));
            return true;
        }, IntPtr.Zero);
        return DwmFlush() == 0;
    }

    private static void Destroy(List<IntPtr> list)
    {
        foreach (IntPtr window in list) DestroyWindow(window);
    }

    private static IntPtr OnWindowMessage(IntPtr window, uint message, UIntPtr wParam, IntPtr lParam)
    {
        if (message == 0x0084) return new IntPtr(-1); // WM_NCHITTEST / HTTRANSPARENT
        // The primary curtain handles one broadcast for the entire desktop.
        if (message == DisplayChange && windows.Count > 0 && window == windows[0])
            PostThreadMessage(threadId, RefreshDisplays, UIntPtr.Zero, IntPtr.Zero);
        return DefWindowProc(window, message, wParam, lParam);
    }

    private static void OnForeground(IntPtr hook, uint type, IntPtr window, int obj, int child, uint thread, uint time)
    {
        RaiseCurtains();
    }

    private static void OnTaskbarChange(IntPtr hook, uint type, IntPtr window, int obj, int child, uint thread, uint time)
    {
        if (window == IntPtr.Zero || (obj != 0 && obj != -4) || child != 0 || !IsWindowVisible(window)) return;
        string name = ReadWindowClass(window);
        if (HideTaskbarPreview(window, name))
        {
            RaiseCurtains();
            return;
        }
        switch (name)
        {
            case "Shell_TrayWnd":
            case "Shell_SecondaryTrayWnd":
            case "TaskListThumbnailWnd":
                // Without a foreground change, a shell popup can still move above a curtain.
                int curtainsAbove = 0;
                for (IntPtr above = GetWindow(window, PreviousWindow); above != IntPtr.Zero;
                    above = GetWindow(above, PreviousWindow))
                {
                    if (windows.Contains(above) && ++curtainsAbove == windows.Count) return;
                }
                RaiseCurtains();
                break;
        }
    }

    private static string ReadWindowClass(IntPtr window)
    {
        return GetClassName(window, windowClass, windowClass.Capacity) == 0 ? "" : windowClass.ToString();
    }

    private static bool HideTaskbarPreview(IntPtr window, string name)
    {
        bool thumbnail = name == "TaskListThumbnailWnd" || name == "AppThumbnailWindow";
        bool island = name == "XamlExplorerHostIslandWindow" || name == "XamlExplorerHostIslandWindow_WASDK" ||
            name == "Microsoft.UI.Content.PopupWindowSiteBridge" ||
            name == "Windows.UI.Composition.DesktopWindowContentBridge";
        if (!thumbnail && !island) return false;
        uint ownerProcess, shellProcess;
        GetWindowThreadProcessId(window, out ownerProcess);
        GetWindowThreadProcessId(GetShellWindow(), out shellProcess);
        if (ownerProcess == 0 || ownerProcess != shellProcess) return false;

        // XAML island hosts are also used by other shell features. Scope this one to the taskbar.
        if (island)
        {
            IntPtr owner = GetWindow(window, OwnerWindow);
            while (owner != IntPtr.Zero)
            {
                string ownerClass = ReadWindowClass(owner);
                if (ownerClass == "Shell_TrayWnd" || ownerClass == "Shell_SecondaryTrayWnd") break;
                owner = GetWindow(owner, OwnerWindow);
            }
            if (owner == IntPtr.Zero) return false;
        }
        return ShowWindowAsync(window, 0); // SW_HIDE; Explorer can show it on the next hover after privacy ends.
    }

    private static void RaiseCurtains()
    {
        foreach (IntPtr curtain in windows)
            SetWindowPos(curtain, Topmost, 0, 0, 0, 0, NoActivate | 3);
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct Rect { internal int left, top, right, bottom; }
    [StructLayout(LayoutKind.Sequential)]
    private struct Message
    {
        internal IntPtr window;
        internal uint id;
        internal UIntPtr wParam;
        internal IntPtr lParam;
        internal uint time;
        internal int x, y;
        internal uint privateData;
    }
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct WindowClass
    {
        internal uint style;
        internal WindowProc procedure;
        internal int classExtra, windowExtra;
        internal IntPtr instance, icon, cursor, backgroundBrush;
        internal string menuName, className;
    }
    private delegate IntPtr WindowProc(IntPtr window, uint message, UIntPtr wParam, IntPtr lParam);
    private delegate bool MonitorProc(IntPtr monitor, IntPtr dc, ref Rect bounds, IntPtr data);
    private delegate bool EnumWindowProc(IntPtr window, IntPtr data);
    private delegate void WinEventProc(IntPtr hook, uint type, IntPtr window, int obj, int child, uint thread, uint time);

    [DllImport("user32")] private static extern bool SetProcessDpiAwarenessContext(IntPtr context);
    [DllImport("user32")] private static extern bool EnumDisplayMonitors(IntPtr dc, IntPtr clip, MonitorProc callback, IntPtr data);
    [DllImport("user32")] private static extern bool EnumWindows(EnumWindowProc callback, IntPtr data);
    [DllImport("user32", CharSet = CharSet.Unicode)] private static extern ushort RegisterClass(ref WindowClass windowClass);
    [DllImport("user32", CharSet = CharSet.Unicode)] private static extern IntPtr CreateWindowEx(uint extendedStyle, string className,
        string title, uint style, int x, int y, int width, int height, IntPtr parent, IntPtr menu, IntPtr instance, IntPtr parameter);
    [DllImport("user32", CharSet = CharSet.Unicode)] private static extern IntPtr DefWindowProc(IntPtr window, uint message, UIntPtr wParam, IntPtr lParam);
    [DllImport("user32")] private static extern bool SetLayeredWindowAttributes(IntPtr window, uint key, byte alpha, uint flags);
    [DllImport("user32")] private static extern bool SetWindowDisplayAffinity(IntPtr window, uint affinity);
    [DllImport("user32")] private static extern bool GetWindowDisplayAffinity(IntPtr window, out uint affinity);
    [DllImport("user32")] private static extern bool SetWindowPos(IntPtr window, IntPtr after, int x, int y, int width, int height, uint flags);
    [DllImport("user32")] private static extern bool DestroyWindow(IntPtr window);
    [DllImport("user32")] private static extern bool IsWindowVisible(IntPtr window);
    [DllImport("user32")] private static extern bool ShowWindowAsync(IntPtr window, int command);
    [DllImport("user32")] private static extern IntPtr GetShellWindow();
    [DllImport("user32")] private static extern uint GetWindowThreadProcessId(IntPtr window, out uint process);
    [DllImport("user32")] private static extern IntPtr GetWindow(IntPtr window, uint command);
    [DllImport("user32", CharSet = CharSet.Unicode)] private static extern int GetClassName(IntPtr window, StringBuilder name, int size);
    [DllImport("user32")] private static extern bool PeekMessage(out Message message, IntPtr window, uint min, uint max, uint remove);
    [DllImport("user32")] private static extern int GetMessage(out Message message, IntPtr window, uint min, uint max);
    [DllImport("user32")] private static extern IntPtr DispatchMessage(ref Message message);
    [DllImport("user32")] private static extern bool PostThreadMessage(uint thread, uint id, UIntPtr wParam, IntPtr lParam);
    [DllImport("user32")] private static extern IntPtr SetWinEventHook(uint min, uint max, IntPtr module, WinEventProc proc, uint process, uint thread, uint flags);
    [DllImport("user32")] private static extern bool UnhookWinEvent(IntPtr hook);
    [DllImport("gdi32")] private static extern IntPtr GetStockObject(int index);
    [DllImport("kernel32", CharSet = CharSet.Unicode)] private static extern IntPtr GetModuleHandle(string moduleName);
    [DllImport("kernel32")] private static extern uint GetCurrentThreadId();
    [DllImport("dwmapi")] private static extern int DwmFlush();
    [DllImport("Magnification.dll")] private static extern bool MagInitialize();
    [DllImport("Magnification.dll")] private static extern bool MagShowSystemCursor(bool show);
    [DllImport("Magnification.dll")] private static extern bool MagUninitialize();
}
