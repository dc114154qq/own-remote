using System;
using System.Collections.Generic;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Text;

internal static class RemoteDisplayModes
{
    private const int CurrentSettings = -1;
    private const uint RotatedModes = 4;
    private const uint TestOnly = 2;
    private const uint Position = 0x20;
    private const uint Orientation = 0x80;
    private const uint BitDepth = 0x40000;
    private const uint Width = 0x80000;
    private const uint Height = 0x100000;
    private const uint DisplayFlags = 0x200000;
    private const uint Refresh = 0x400000;
    private const uint FixedOutput = 0x20000000;
    private const uint ChangeFields = Position | Orientation | BitDepth | Width | Height | DisplayFlags | Refresh | FixedOutput;
    private const uint RequiredFields = Position | Orientation | BitDepth | Width | Height;
    private const uint ActiveDevice = 1;
    private const uint DeviceInterfaceName = 1;

    [StructLayout(LayoutKind.Sequential)]
    private struct Rect
    {
        public int Left, Top, Right, Bottom;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct MonitorInfo
    {
        public int Size;
        public Rect Bounds, WorkArea;
        public uint Flags;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string Name;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct DisplayDevice
    {
        public int Size;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string Name;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)] public string Description;
        public uint Flags;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)] public string Id;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)] public string Key;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct DisplayMode
    {
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string DeviceName;
        public ushort SpecVersion, DriverVersion, Size, DriverExtra;
        public uint Fields;
        public int X, Y;
        public uint Rotation, Output;
        public short Color, Duplex, YResolution, TTOption, Collate;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string FormName;
        public ushort LogPixels;
        public uint Bits, W, H, Flags, Frequency, ICMMethod, Intent, MediaType, DitherType, Reserved1, Reserved2, PanningWidth, PanningHeight;
    }

    private delegate bool MonitorCallback(IntPtr monitor, IntPtr deviceContext, ref Rect bounds, IntPtr data);

    [DllImport("user32.dll")]
    private static extern bool EnumDisplayMonitors(IntPtr deviceContext, IntPtr clip, MonitorCallback callback, IntPtr data);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern bool GetMonitorInfoW(IntPtr monitor, ref MonitorInfo info);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern bool EnumDisplayDevicesW(string device, uint index, ref DisplayDevice data, uint flags);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern bool EnumDisplaySettingsExW(string device, int number, ref DisplayMode mode, uint flags);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int ChangeDisplaySettingsExW(string device, ref DisplayMode mode, IntPtr window, uint flags, IntPtr parameter);

    [DllImport("user32.dll")]
    private static extern bool SetProcessDpiAwarenessContext(IntPtr context);

    private static string MatchDisplay(int x, int y, int width, int height)
    {
        string match = null;
        int matches = 0;
        bool complete = EnumDisplayMonitors(IntPtr.Zero, IntPtr.Zero,
            delegate(IntPtr monitor, IntPtr context, ref Rect bounds, IntPtr data)
            {
                var info = new MonitorInfo { Size = Marshal.SizeOf(typeof(MonitorInfo)) };
                if (GetMonitorInfoW(monitor, ref info) && info.Bounds.Left == x && info.Bounds.Top == y &&
                    info.Bounds.Right == x + width && info.Bounds.Bottom == y + height)
                {
                    match = info.Name;
                    matches++;
                }
                return true;
            }, IntPtr.Zero);
        return complete && matches == 1 && !String.IsNullOrEmpty(match) ? match : null;
    }

    private static string MonitorIdentity(string display)
    {
        string match = null;
        for (uint index = 0; index < 32; index++)
        {
            var output = new DisplayDevice { Size = Marshal.SizeOf(typeof(DisplayDevice)) };
            if (!EnumDisplayDevicesW(display, index, ref output, DeviceInterfaceName)) return match;
            if ((output.Flags & ActiveDevice) == 0) continue;
            if (match != null || String.IsNullOrEmpty(output.Id)) return null;
            match = output.Id;
        }
        return null;
    }

    private static bool AllowedSize(uint width, uint height)
    {
        var longer = Math.Max(width, height);
        var shorter = Math.Min(width, height);
        return longer >= 640 && longer <= 7680 && shorter >= 480 && shorter <= 4320;
    }

    private static DisplayMode? ReadMode(string display, int index)
    {
        var mode = new DisplayMode { Size = (ushort)Marshal.SizeOf(typeof(DisplayMode)) };
        if (!EnumDisplaySettingsExW(display, index, ref mode, RotatedModes)) return null;
        mode.DriverExtra = 0;
        return mode;
    }

    private static bool EqualMode(DisplayMode a, DisplayMode b)
    {
        return a.X == b.X && a.Y == b.Y && a.W == b.W && a.H == b.H && a.Rotation == b.Rotation &&
            a.Bits == b.Bits && a.Output == b.Output && a.Flags == b.Flags && a.Frequency == b.Frequency;
    }

    private static bool ValidCurrent(DisplayMode current)
    {
        return AllowedSize(current.W, current.H) && (current.Fields & RequiredFields) == RequiredFields;
    }

    private static ulong SizeKey(uint width, uint height)
    {
        return ((ulong)width << 32) | height;
    }

    private static bool SameScreenFormat(DisplayMode a, DisplayMode b)
    {
        return a.Rotation == b.Rotation && a.Bits == b.Bits && a.Output == b.Output && a.Flags == b.Flags;
    }

    private static List<DisplayMode> AvailableModes(string display, DisplayMode current, DisplayMode? original)
    {
        var bySize = new Dictionary<ulong, DisplayMode>();
        for (int index = 0; index < 2048; index++)
        {
            var result = ReadMode(display, index);
            if (!result.HasValue) break;
            var mode = result.Value;
            if (!AllowedSize(mode.W, mode.H) || !SameScreenFormat(mode, current)) continue;
            var key = SizeKey(mode.W, mode.H);
            var distance = Math.Abs((long)mode.Frequency - current.Frequency);
            DisplayMode saved;
            if (bySize.TryGetValue(key, out saved) && Math.Abs((long)saved.Frequency - current.Frequency) <= distance) continue;
            mode.X = current.X;
            mode.Y = current.Y;
            mode.Fields = (mode.Fields | RequiredFields) & ChangeFields;
            bySize[key] = mode;
        }
        var currentKey = SizeKey(current.W, current.H);
        bySize.Remove(currentKey);
        var modes = new List<DisplayMode>(bySize.Values);
        modes.Sort((a, b) => a.W == b.W ? b.H.CompareTo(a.H) : b.W.CompareTo(a.W));
        if (original.HasValue && !EqualMode(current, original.Value))
        {
            var saved = original.Value;
            var originalKey = SizeKey(saved.W, saved.H);
            if (originalKey != currentKey)
            {
                modes.RemoveAll(mode => SizeKey(mode.W, mode.H) == originalKey);
                modes.Insert(0, saved);
            }
        }
        modes.Insert(0, current);
        if (modes.Count > 32) modes.RemoveRange(32, modes.Count - 32);
        return modes;
    }

    private static void AppendSize(StringBuilder output, DisplayMode mode)
    {
        output.AppendFormat(CultureInfo.InvariantCulture, "{{\"width\":{0},\"height\":{1}}}", mode.W, mode.H);
    }

    private static void WriteCatalog(DisplayMode current, DisplayMode? original, IEnumerable<DisplayMode> modes)
    {
        var output = new StringBuilder("{\"current\":");
        AppendSize(output, current);
        output.Append(",\"original\":");
        if (original.HasValue) AppendSize(output, original.Value);
        else output.Append("null");
        output.Append(",\"modes\":[");
        bool afterFirst = false;
        foreach (var mode in modes)
        {
            if (afterFirst) output.Append(',');
            AppendSize(output, mode);
            afterFirst = true;
        }
        Console.WriteLine(output.Append("]}").ToString());
    }

    private static bool TryBounds(string line, out int x, out int y, out int width, out int height)
    {
        x = y = width = height = 0;
        if (line == null || line.Length > 64) return false;
        var cells = line.Split(' ');
        return cells.Length == 4 && Int32.TryParse(cells[0], out x) && Int32.TryParse(cells[1], out y) &&
            Int32.TryParse(cells[2], out width) && Int32.TryParse(cells[3], out height) &&
            x >= -65536 && x <= 65536 && y >= -65536 && y <= 65536 &&
            width > 0 && height > 0 && AllowedSize((uint)width, (uint)height);
    }

    private static bool Change(string display, DisplayMode mode, uint flags)
    {
        mode.Fields &= ChangeFields;
        return ChangeDisplaySettingsExW(display, ref mode, IntPtr.Zero, flags, IntPtr.Zero) == 0;
    }

    internal static int Run()
    {
        string display = null;
        string identity = null;
        DisplayMode? original = null, lastApplied = null, prepared = null, prepareBase = null;
        try
        {
            if (!SetProcessDpiAwarenessContext(new IntPtr(-4))) return 1;
            int x, y, width, height;
            if (!TryBounds(Console.ReadLine(), out x, out y, out width, out height)) return 1;
            display = MatchDisplay(x, y, width, height);
            if (display == null) return 1;
            identity = MonitorIdentity(display);
            var initial = ReadMode(display, CurrentSettings);
            if (identity == null || !initial.HasValue || !ValidCurrent(initial.Value) ||
                initial.Value.X != x || initial.Value.Y != y || initial.Value.W != width || initial.Value.H != height) return 1;

            string command;
            while ((command = Console.ReadLine()) != null)
            {
                if (command.Length > 48 || MonitorIdentity(display) != identity) return 1;
                var snapshot = ReadMode(display, CurrentSettings);
                if (!snapshot.HasValue || !ValidCurrent(snapshot.Value) ||
                    !EqualMode(snapshot.Value, lastApplied ?? initial.Value)) return 1;
                var current = snapshot.Value;
                if (command == "catalog")
                {
                    WriteCatalog(current, original, AvailableModes(display, current, original));
                }
                else if (command.StartsWith("prepare ", StringComparison.Ordinal))
                {
                    prepared = null;
                    var cells = command.Split(' ');
                    uint w, h;
                    if (cells.Length == 3 && UInt32.TryParse(cells[1], out w) && UInt32.TryParse(cells[2], out h))
                    {
                        foreach (var mode in AvailableModes(display, current, original))
                        {
                            if (mode.W == w && mode.H == h && (EqualMode(mode, current) || Change(display, mode, TestOnly)))
                            {
                                prepared = mode;
                                prepareBase = current;
                                break;
                            }
                        }
                    }
                    Console.WriteLine(prepared.HasValue ? "true" : "false");
                }
                else if (command == "commit")
                {
                    var mode = prepared;
                    prepared = null;
                    if (!mode.HasValue || !prepareBase.HasValue || !EqualMode(current, prepareBase.Value)) return 1;
                    if (!EqualMode(mode.Value, current))
                    {
                        if (!Change(display, mode.Value, 0))
                        {
                            Console.WriteLine("null");
                            continue;
                        }
                        var actual = ReadMode(display, CurrentSettings);
                        if (!original.HasValue) original = current;
                        lastApplied = mode;
                        if (!actual.HasValue) return 1;
                        if (!EqualMode(actual.Value, mode.Value))
                        {
                            // Drivers can normalize refresh and mode flags during apply. Retain the observed
                            // mode for rollback only if the requested geometry and format took effect.
                            var applied = actual.Value;
                            if (applied.W == mode.Value.W && applied.H == mode.Value.H &&
                                applied.X == mode.Value.X && applied.Y == mode.Value.Y &&
                                applied.Rotation == mode.Value.Rotation && applied.Bits == mode.Value.Bits)
                                lastApplied = applied;
                            return 1;
                        }
                        current = actual.Value;
                        if (EqualMode(current, original.Value)) original = null;
                    }
                    WriteCatalog(current, original, AvailableModes(display, current, original));
                }
                else return 1;
            }
            return 0;
        }
        catch (Exception)
        {
            return 1;
        }
        finally
        {
            if (original.HasValue && lastApplied.HasValue && MonitorIdentity(display) == identity)
            {
                var live = ReadMode(display, CurrentSettings);
                if (live.HasValue && EqualMode(live.Value, lastApplied.Value) && Change(display, original.Value, TestOnly))
                {
                    live = ReadMode(display, CurrentSettings);
                    if (live.HasValue && EqualMode(live.Value, lastApplied.Value) && MonitorIdentity(display) == identity)
                        Change(display, original.Value, 0);
                }
            }
        }
    }
}
