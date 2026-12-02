using System;
using System.Runtime.InteropServices;
using System.Threading;

public static partial class RemoteVirtualDisplay
{
    private static readonly Guid ParsecInterface = new Guid("00b41627-04c4-429e-a26e-0265cf50c8fa");
    private const uint ParsecAddDisplay = 0x22e004;
    private const uint ParsecRemoveDisplay = 0x22a008;
    private const uint ParsecKeepDisplay = 0x22a00c;
    private const uint FileFlagOverlapped = 0x40000000;

    [StructLayout(LayoutKind.Sequential)]
    private struct OverlappedOperation
    {
        public UIntPtr Internal;
        public UIntPtr InternalHigh;
        public uint Offset;
        public uint OffsetHigh;
        public IntPtr Event;
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr CreateEventW(IntPtr attributes, bool manualReset, bool initialState, IntPtr name);

    [DllImport("kernel32.dll", EntryPoint = "DeviceIoControl", SetLastError = true)]
    private static extern bool SendOverlappedControl(IntPtr device, uint code, IntPtr input, uint inputLength,
        IntPtr output, uint outputLength, IntPtr bytesReturned, IntPtr operation);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetOverlappedResultEx(IntPtr device, IntPtr operation, out uint transferred, uint timeout, bool alertable);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetOverlappedResult(IntPtr device, IntPtr operation, out uint transferred, bool wait);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool CancelIoEx(IntPtr device, IntPtr operation);

    private static bool ParsecControl(IntPtr device, uint command, int index, uint timeout, out int result)
    {
        result = -1;
        IntPtr signal = CreateEventW(IntPtr.Zero, false, false, IntPtr.Zero);
        if (signal == IntPtr.Zero) return false;
        const int inputLength = 32;
        const int outputLength = sizeof(int);
        int size = Marshal.SizeOf(typeof(OverlappedOperation)) + inputLength + outputLength;
        IntPtr buffer = Marshal.AllocHGlobal(size);
        try
        {
            IntPtr input = buffer + Marshal.SizeOf(typeof(OverlappedOperation));
            IntPtr output = input + inputLength;
            byte[] payload = new byte[inputLength];
            if (command == ParsecRemoveDisplay) payload[1] = (byte)index;
            Marshal.Copy(payload, 0, input, inputLength);
            Marshal.StructureToPtr(new OverlappedOperation { Event = signal }, buffer, false);
            bool adding = command == ParsecAddDisplay;
            SendOverlappedControl(device, command, input, inputLength, adding ? output : IntPtr.Zero,
                adding ? (uint)outputLength : 0u, IntPtr.Zero, buffer);
            uint transferred;
            if (!GetOverlappedResultEx(device, buffer, out transferred, timeout, false))
            {
                CancelIoEx(device, buffer);
                GetOverlappedResult(device, buffer, out transferred, true);
                return false;
            }
            if (adding && transferred != outputLength) return false;
            if (adding) result = Marshal.ReadInt32(output);
            return true;
        }
        finally
        {
            Marshal.FreeHGlobal(buffer);
            CloseHandle(signal);
        }
    }

    private static bool IsParsecTarget(DISPLAYCONFIG_PATH_TARGET_INFO target)
    {
        if (!target.TargetAvailable) return false;
        var name = TargetName(target);
        // The virtual monitor can advertise DisplayPort. Match its EDID and device path.
        return DisplayConfigGetDeviceInfo(ref name) == 0 && (name.Flags & 4) != 0 &&
            (name.EdidManufactureId == 0x4263 || name.EdidManufactureId == 0x6342) &&
            name.EdidProductCodeId == 0xcdd0 &&
            name.MonitorDevicePath.StartsWith(@"\\?\DISPLAY#PSCCDD0#", StringComparison.OrdinalIgnoreCase);
    }

    internal static int RunPrivacyDisplayGuardian()
    {
        if (!Console.IsInputRedirected || !Console.IsOutputRedirected) return 1;
        string path = FindDevicePath(ParsecInterface);
        IntPtr device = string.IsNullOrEmpty(path) ? new IntPtr(-1) : CreateFile(path, GENERIC_READ | GENERIC_WRITE,
            FILE_SHARE_READ | FILE_SHARE_WRITE, IntPtr.Zero, OPEN_EXISTING, FileFlagOverlapped, IntPtr.Zero);
        int index = -1;
        Timer keepAlive = null;
        var keepAliveGate = new object();
        DISPLAYCONFIG_PATH_INFO[] savedPaths = null;
        DISPLAYCONFIG_MODE_INFO[] savedModes = null;

        try
        {
            string line;
            while ((line = Console.ReadLine()) != null)
            {
                bool ok = false;
                string error = null;
                bool isolated = false;
                if (device == new IntPtr(-1))
                {
                    error = string.IsNullOrEmpty(path) ? "driver" : "driver-access";
                }
                else if (line == "query")
                {
                    ok = true;
                    isolated = index >= 0 && IsOnlyVirtualOutput(IsParsecTarget);
                }
                else if (line.StartsWith("super-enter ", StringComparison.Ordinal) && line.EndsWith(" 1", StringComparison.Ordinal) && index < 0)
                {
                    DISPLAYCONFIG_PATH_INFO[] paths;
                    DISPLAYCONFIG_MODE_INFO[] modes;
                    if (!ReadTopology(QDC_ALL_PATHS, out paths, out modes) ||
                        Array.Exists(paths, p => IsParsecTarget(p.TargetInfo)) ||
                        !ReadTopology(QDC_ONLY_ACTIVE_PATHS, out savedPaths, out savedModes))
                    {
                        error = "busy";
                    }
                    else
                    {
                        int added;
                        int ignored;
                        ParsecControl(device, ParsecKeepDisplay, 0, 250, out ignored);
                        if (ParsecControl(device, ParsecAddDisplay, 0, 2000, out added) && added >= 0 && added < 16)
                        {
                            index = added;
                            keepAlive = new Timer(_ =>
                            {
                                lock (keepAliveGate)
                                {
                                    if (index < 0) return;
                                    int updateResult;
                                    ParsecControl(device, ParsecKeepDisplay, 0, 250, out updateResult);
                                }
                            }, null, 0, 200);
                            for (int attempt = 0; attempt < 15 && !isolated; attempt++)
                            {
                                Thread.Sleep(150);
                                isolated = IsolateVirtualDisplays(IsParsecTarget);
                            }
                            ok = isolated;
                            if (!ok)
                            {
                                // Session cleanup restores the original paths while the virtual screen is still alive.
                                return 1;
                            }
                        }
                        else error = "topology";
                    }
                }
                else if (line.StartsWith("super-exit ", StringComparison.Ordinal) && index >= 0)
                {
                    if (!RestoreTopology(savedPaths, savedModes)) return 1;
                    savedPaths = null;
                    ReleaseParsecDisplay(device, keepAliveGate, ref index, keepAlive);
                    keepAlive = null;
                    ok = true;
                }

                Console.WriteLine("{\"ok\":" + (ok ? "true" : "false") +
                    (error == null ? "" : ",\"error\":\"" + error + "\"") +
                    ",\"state\":{\"superTakeover\":" + (isolated ? "true" : "false") + "}}");
                Console.Out.Flush();
            }
            return 0;
        }
        finally
        {
            try
            {
                if (savedPaths != null && index >= 0) RestoreTopology(savedPaths, savedModes);
            }
            finally
            {
                ReleaseParsecDisplay(device, keepAliveGate, ref index, keepAlive);
                if (device != new IntPtr(-1)) CloseHandle(device);
            }
        }
    }

    private static void ReleaseParsecDisplay(IntPtr device, object gate, ref int index, Timer keepAlive)
    {
        if (keepAlive != null) keepAlive.Dispose();
        lock (gate)
        {
            if (index < 0) return;
            int ignored;
            ParsecControl(device, ParsecRemoveDisplay, index, 750, out ignored);
            index = -1;
        }
    }
}
