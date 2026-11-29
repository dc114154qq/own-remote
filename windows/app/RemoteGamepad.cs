using System;
using System.Diagnostics;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Threading;

public static class RemoteGamepad
{
    // ViGEmBus device interface GUID and documented IOCTL codes (BusShared.h: FILE_DEVICE_BUS_EXTENDER=0x2A,
    // METHOD_BUFFERED=0, FILE_WRITE_DATA=2 => BUSENUM_W_IOCTL(i) = 0x002A8000 | (i << 2), IOCTL_VIGEM_BASE=0x801).
    private static readonly Guid ViGEmBusGuid = new Guid("96E42B22-F5E9-42F8-B043-ED0F932F014F");
    private const uint IOCTL_VIGEM_PLUGIN_TARGET = 0x002AA004u;
    private const uint IOCTL_VIGEM_UNPLUG_TARGET = 0x002AA008u;
    private const uint IOCTL_VIGEM_CHECK_VERSION = 0x002AA00Cu;
    private const uint IOCTL_VIGEM_WAIT_DEVICE_READY = 0x002AA010u;
    private const uint IOCTL_XUSB_SUBMIT_REPORT = 0x002AA808u;
    private const uint VIGEM_COMMON_VERSION = 0x0001u;
    private const uint VIGEM_TARGET_XBOX360 = 0u;
    private const uint DIGCF_PRESENT = 0x00000002u;
    private const uint DIGCF_DEVICEINTERFACE = 0x00000010u;
    private const uint GENERIC_READ = 0x80000000u;
    private const uint GENERIC_WRITE = 0x40000000u;
    private const uint FILE_SHARE_READ = 0x00000001u;
    private const uint FILE_SHARE_WRITE = 0x00000002u;
    private const uint OPEN_EXISTING = 3u;
    private const int LeaseMs = 5000;

    [StructLayout(LayoutKind.Sequential)]
    private struct SP_DEVICE_INTERFACE_DATA
    {
        public uint cbSize;
        public Guid InterfaceClassGuid;
        public uint Flags;
        public UIntPtr Reserved;
    }

    [StructLayout(LayoutKind.Sequential, Pack = 1)]
    private struct VIGEM_CHECK_VERSION
    {
        public uint Size;
        public uint Version;
    }

    [StructLayout(LayoutKind.Sequential, Pack = 1)]
    private struct VIGEM_PLUGIN_TARGET
    {
        public uint Size;
        public uint SerialNo;
        public uint TargetType;
        public ushort VendorId;
        public ushort ProductId;
    }

    [StructLayout(LayoutKind.Sequential, Pack = 1)]
    private struct VIGEM_UNPLUG_TARGET
    {
        public uint Size;
        public uint SerialNo;
    }

    [StructLayout(LayoutKind.Sequential, Pack = 1)]
    private struct XUSB_REPORT
    {
        public ushort Buttons;
        public byte LeftTrigger;
        public byte RightTrigger;
        public short ThumbLX;
        public short ThumbLY;
        public short ThumbRX;
        public short ThumbRY;
    }

    [StructLayout(LayoutKind.Sequential, Pack = 1)]
    private struct XUSB_SUBMIT_REPORT
    {
        public uint Size;
        public uint SerialNo;
        public XUSB_REPORT Report;
    }

    [DllImport("setupapi.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr SetupDiGetClassDevs(ref Guid classGuid, IntPtr enumerator, IntPtr hwndParent, uint flags);

    [DllImport("setupapi.dll", SetLastError = true)]
    private static extern bool SetupDiEnumDeviceInterfaces(IntPtr deviceInfoSet, IntPtr deviceInfoData, ref Guid interfaceClassGuid, uint memberIndex, ref SP_DEVICE_INTERFACE_DATA deviceInterfaceData);

    [DllImport("setupapi.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool SetupDiGetDeviceInterfaceDetail(IntPtr deviceInfoSet, ref SP_DEVICE_INTERFACE_DATA deviceInterfaceData, IntPtr deviceInterfaceDetailData, uint deviceInterfaceDetailDataSize, out uint requiredSize, IntPtr deviceInfoData);

    [DllImport("setupapi.dll", SetLastError = true)]
    private static extern bool SetupDiDestroyDeviceInfoList(IntPtr deviceInfoSet);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr CreateFile(string fileName, uint desiredAccess, uint shareMode, IntPtr securityAttributes, uint creationDisposition, uint flagsAndAttributes, IntPtr templateFile);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool DeviceIoControl(IntPtr device, uint ioControlCode, IntPtr inBuffer, uint inSize, IntPtr outBuffer, uint outSize, out uint bytesReturned, IntPtr overlapped);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool CloseHandle(IntPtr handle);

    private static string FindBusPath()
    {
        Guid guid = ViGEmBusGuid;
        IntPtr infoSet = SetupDiGetClassDevs(ref guid, IntPtr.Zero, IntPtr.Zero, DIGCF_PRESENT | DIGCF_DEVICEINTERFACE);
        if (infoSet == IntPtr.Zero || infoSet == new IntPtr(-1)) return null;
        try
        {
            SP_DEVICE_INTERFACE_DATA data = new SP_DEVICE_INTERFACE_DATA();
            data.cbSize = (uint)Marshal.SizeOf(typeof(SP_DEVICE_INTERFACE_DATA));
            if (!SetupDiEnumDeviceInterfaces(infoSet, IntPtr.Zero, ref guid, 0, ref data)) return null;
            uint required;
            SetupDiGetDeviceInterfaceDetail(infoSet, ref data, IntPtr.Zero, 0, out required, IntPtr.Zero);
            if (required < 8 || required > 4096) return null;
            IntPtr buffer = Marshal.AllocHGlobal((int)required);
            try
            {
                Marshal.WriteInt32(buffer, IntPtr.Size == 8 ? 8 : 6);
                if (!SetupDiGetDeviceInterfaceDetail(infoSet, ref data, buffer, required, out required, IntPtr.Zero)) return null;
                return Marshal.PtrToStringUni(IntPtr.Add(buffer, 4));
            }
            finally { Marshal.FreeHGlobal(buffer); }
        }
        finally { SetupDiDestroyDeviceInfoList(infoSet); }
    }

    private static bool SendIoctl<T>(IntPtr handle, uint code, T payload) where T : struct
    {
        int size = Marshal.SizeOf(typeof(T));
        IntPtr buffer = Marshal.AllocHGlobal(size);
        try
        {
            Marshal.StructureToPtr(payload, buffer, false);
            uint returned;
            return DeviceIoControl(handle, code, buffer, (uint)size, IntPtr.Zero, 0, out returned, IntPtr.Zero);
        }
        finally { Marshal.FreeHGlobal(buffer); }
    }

    private static IntPtr OpenBus()
    {
        string path = FindBusPath();
        if (string.IsNullOrEmpty(path)) return IntPtr.Zero;
        IntPtr handle = CreateFile(path, GENERIC_READ | GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE, IntPtr.Zero, OPEN_EXISTING, 0, IntPtr.Zero);
        if (handle == IntPtr.Zero || handle == new IntPtr(-1)) return IntPtr.Zero;
        var check = new VIGEM_CHECK_VERSION { Size = (uint)Marshal.SizeOf(typeof(VIGEM_CHECK_VERSION)), Version = VIGEM_COMMON_VERSION };
        SendIoctl(handle, IOCTL_VIGEM_CHECK_VERSION, check);
        return handle;
    }

    private static bool PluginTarget(IntPtr handle, uint serial)
    {
        var plugin = new VIGEM_PLUGIN_TARGET
        {
            Size = (uint)Marshal.SizeOf(typeof(VIGEM_PLUGIN_TARGET)),
            SerialNo = serial,
            TargetType = VIGEM_TARGET_XBOX360,
            VendorId = 0x045E,
            ProductId = 0x028E
        };
        if (!SendIoctl(handle, IOCTL_VIGEM_PLUGIN_TARGET, plugin)) return false;
        var wait = new VIGEM_UNPLUG_TARGET { Size = (uint)Marshal.SizeOf(typeof(VIGEM_UNPLUG_TARGET)), SerialNo = serial };
        SendIoctl(handle, IOCTL_VIGEM_WAIT_DEVICE_READY, wait);
        return true;
    }

    private static void UnplugTarget(IntPtr handle, uint serial)
    {
        var unplug = new VIGEM_UNPLUG_TARGET { Size = (uint)Marshal.SizeOf(typeof(VIGEM_UNPLUG_TARGET)), SerialNo = serial };
        SendIoctl(handle, IOCTL_VIGEM_UNPLUG_TARGET, unplug);
    }

    private static bool SubmitReport(IntPtr handle, uint serial, XUSB_REPORT report)
    {
        var submit = new XUSB_SUBMIT_REPORT
        {
            Size = (uint)Marshal.SizeOf(typeof(XUSB_SUBMIT_REPORT)),
            SerialNo = serial,
            Report = report
        };
        return SendIoctl(handle, IOCTL_XUSB_SUBMIT_REPORT, submit);
    }

    internal static int RunProbe()
    {
        IntPtr handle = OpenBus();
        bool available = handle != IntPtr.Zero;
        if (available) CloseHandle(handle);
        Console.WriteLine(available ? "{\"driverInstalled\":true}" : "{\"driverInstalled\":false}");
        Console.Out.Flush();
        return 0;
    }

    internal static int Run()
    {
        if (!Console.IsInputRedirected || !Console.IsOutputRedirected) return 1;
        IntPtr handle = OpenBus();
        if (handle == IntPtr.Zero)
        {
            Console.WriteLine("unavailable");
            Console.Out.Flush();
            return 1;
        }
        uint activeSerial = 1;
        bool plugged = false;
        long lastActivity = Stopwatch.GetTimestamp();
        int done = 0;
        Thread watchdog = new Thread(() =>
        {
            while (Interlocked.CompareExchange(ref done, 0, 0) == 0)
            {
                long elapsedMs = (Stopwatch.GetTimestamp() - Interlocked.Read(ref lastActivity)) * 1000 / Stopwatch.Frequency;
                if (elapsedMs > LeaseMs)
                {
                    if (plugged)
                    {
                        SubmitReport(handle, activeSerial, new XUSB_REPORT());
                        UnplugTarget(handle, activeSerial);
                        plugged = false;
                    }
                    Environment.Exit(0);
                }
                Thread.Sleep(250);
            }
        }) { IsBackground = true };
        watchdog.Start();

        try
        {
            if (!PluginTarget(handle, activeSerial))
            {
                Console.WriteLine("unavailable");
                Console.Out.Flush();
                return 1;
            }
            plugged = true;
            Console.WriteLine("ready");
            Console.Out.Flush();
            string line;
            while ((line = Console.ReadLine()) != null)
            {
                Interlocked.Exchange(ref lastActivity, Stopwatch.GetTimestamp());
                if (line == "keep") continue;
                if (line == "release")
                {
                    SubmitReport(handle, activeSerial, new XUSB_REPORT());
                    continue;
                }
                if (line == "stop") break;
                string[] parts = line.Split('|');
                if (parts.Length != 8 || parts[0] != "pad") continue;
                ushort buttons;
                byte lt, rt;
                short lx, ly, rx, ry;
                if (!ushort.TryParse(parts[1], NumberStyles.None, CultureInfo.InvariantCulture, out buttons) ||
                    !byte.TryParse(parts[2], NumberStyles.None, CultureInfo.InvariantCulture, out lt) ||
                    !byte.TryParse(parts[3], NumberStyles.None, CultureInfo.InvariantCulture, out rt) ||
                    !short.TryParse(parts[4], NumberStyles.AllowLeadingSign, CultureInfo.InvariantCulture, out lx) ||
                    !short.TryParse(parts[5], NumberStyles.AllowLeadingSign, CultureInfo.InvariantCulture, out ly) ||
                    !short.TryParse(parts[6], NumberStyles.AllowLeadingSign, CultureInfo.InvariantCulture, out rx) ||
                    !short.TryParse(parts[7], NumberStyles.AllowLeadingSign, CultureInfo.InvariantCulture, out ry)) continue;
                SubmitReport(handle, activeSerial, new XUSB_REPORT
                {
                    Buttons = buttons,
                    LeftTrigger = lt,
                    RightTrigger = rt,
                    ThumbLX = lx,
                    ThumbLY = ly,
                    ThumbRX = rx,
                    ThumbRY = ry
                });
            }
            return 0;
        }
        finally
        {
            Interlocked.Exchange(ref done, 1);
            if (plugged)
            {
                try { SubmitReport(handle, activeSerial, new XUSB_REPORT()); } catch { }
                try { UnplugTarget(handle, activeSerial); } catch { }
            }
            CloseHandle(handle);
        }
    }
}
