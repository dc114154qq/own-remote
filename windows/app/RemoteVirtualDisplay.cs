using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

public static partial class RemoteVirtualDisplay
{
    private static readonly Guid DriverInterfaceGuid = new Guid("88434b0b-76bb-4c03-b786-29ce786891cc");
    private const uint IOCTL_QUERY = 0x00222000u;   // CTL_CODE(0x22, 0x800, 0, FILE_READ_ACCESS)
    private const uint IOCTL_CREATE = 0x00226004u;  // CTL_CODE(0x22, 0x801, 0, FILE_WRITE_ACCESS)
    private const uint IOCTL_REMOVE = 0x00226008u;  // CTL_CODE(0x22, 0x802, 0, FILE_WRITE_ACCESS)
    private const uint DriverVersion = 1;
    private const uint MaxSlots = 4;
    private const uint DIGCF_PRESENT = 0x00000002;
    private const uint DIGCF_DEVICEINTERFACE = 0x00000010;
    private const uint GENERIC_READ = 0x80000000u;
    private const uint GENERIC_WRITE = 0x40000000u;
    private const uint FILE_SHARE_READ = 0x00000001u;
    private const uint FILE_SHARE_WRITE = 0x00000002u;
    private const uint OPEN_EXISTING = 3u;
    private const uint QDC_ALL_PATHS = 0x00000001u;
    private const uint QDC_ONLY_ACTIVE_PATHS = 0x00000002u;
    private const uint SDC_TOPOLOGY_EXTEND = 0x00000004u;
    private const uint SDC_USE_DATABASE_CURRENT = 0x0000000fu;
    private const uint SDC_USE_SUPPLIED_DISPLAY_CONFIG = 0x00000020u;
    private const uint SDC_APPLY = 0x00000080u;
    private const uint SDC_ALLOW_CHANGES = 0x00000400u;
    private const uint DISPLAYCONFIG_PATH_ACTIVE = 0x00000001u;
    private const uint DISPLAYCONFIG_OUTPUT_TECHNOLOGY_INDIRECT_VIRTUAL = 0x00000011u;
    private const uint DISPLAYCONFIG_DEVICE_INFO_GET_TARGET_NAME = 2u;

    [StructLayout(LayoutKind.Sequential)]
    private struct MonitorStruct
    {
        public uint Slot;
        public uint Width;
        public uint Height;
        public uint Hz;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct QueryResult
    {
        public uint Version;
        public uint MaxSlots;
        public uint ActiveCount;
        [MarshalAs(UnmanagedType.ByValArray, SizeConst = 4)]
        public MonitorStruct[] Monitors;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct CreateRequest
    {
        public uint Version;
        public MonitorStruct Monitor;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct RemoveRequest
    {
        public uint Version;
        public uint Slot;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct SP_DEVICE_INTERFACE_DATA
    {
        public uint cbSize;
        public Guid InterfaceClassGuid;
        public uint Flags;
        public UIntPtr Reserved;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct LUID
    {
        public uint LowPart;
        public int HighPart;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct DISPLAYCONFIG_RATIONAL
    {
        public uint Numerator;
        public uint Denominator;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct DISPLAYCONFIG_PATH_SOURCE_INFO
    {
        public LUID AdapterId;
        public uint Id;
        public uint ModeInfoIdx;
        public uint StatusFlags;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct DISPLAYCONFIG_PATH_TARGET_INFO
    {
        public LUID AdapterId;
        public uint Id;
        public uint ModeInfoIdx;
        public uint OutputTechnology;
        public uint Rotation;
        public uint Scaling;
        public DISPLAYCONFIG_RATIONAL RefreshRate;
        public uint ScanLineOrdering;
        [MarshalAs(UnmanagedType.Bool)]
        public bool TargetAvailable;
        public uint StatusFlags;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct DISPLAYCONFIG_PATH_INFO
    {
        public DISPLAYCONFIG_PATH_SOURCE_INFO SourceInfo;
        public DISPLAYCONFIG_PATH_TARGET_INFO TargetInfo;
        public uint Flags;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct DISPLAYCONFIG_TARGET_DEVICE_NAME
    {
        public uint Type;
        public uint Size;
        public LUID AdapterId;
        public uint Id;
        public uint Flags;
        public uint OutputTechnology;
        public ushort EdidManufactureId;
        public ushort EdidProductCodeId;
        public uint ConnectorInstance;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 64)]
        public string MonitorFriendlyName;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)]
        public string MonitorDevicePath;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct DISPLAYCONFIG_MODE_INFO
    {
        public uint InfoType;
        public uint Id;
        public LUID AdapterId;
        [MarshalAs(UnmanagedType.ByValArray, SizeConst = 48)]
        public byte[] RawData;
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

    [DllImport("user32.dll")]
    private static extern int GetDisplayConfigBufferSizes(uint flags, out uint pathCount, out uint modeCount);

    [DllImport("user32.dll")]
    private static extern int QueryDisplayConfig(uint flags, ref uint pathCount, [Out] DISPLAYCONFIG_PATH_INFO[] paths, ref uint modeCount, [Out] DISPLAYCONFIG_MODE_INFO[] modes, IntPtr currentTopologyId);

    [DllImport("user32.dll")]
    private static extern int SetDisplayConfig(uint pathCount, [In] DISPLAYCONFIG_PATH_INFO[] paths, uint modeCount, [In] DISPLAYCONFIG_MODE_INFO[] modes, uint flags);

    [DllImport("user32.dll")]
    private static extern int DisplayConfigGetDeviceInfo(ref DISPLAYCONFIG_TARGET_DEVICE_NAME name);

    private static string FindDevicePath(Guid guid)
    {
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

    private static IntPtr OpenDriver(bool write)
    {
        string path = FindDevicePath(DriverInterfaceGuid);
        if (string.IsNullOrEmpty(path)) return IntPtr.Zero;
        IntPtr handle = CreateFile(path, write ? (GENERIC_READ | GENERIC_WRITE) : GENERIC_READ,
            FILE_SHARE_READ | FILE_SHARE_WRITE, IntPtr.Zero, OPEN_EXISTING, 0, IntPtr.Zero);
        return handle == new IntPtr(-1) ? IntPtr.Zero : handle;
    }

    private static bool QueryDriver(IntPtr handle, out QueryResult result)
    {
        result = new QueryResult { Monitors = new MonitorStruct[4] };
        int size = Marshal.SizeOf(typeof(QueryResult));
        IntPtr buffer = Marshal.AllocHGlobal(size);
        try
        {
            uint returned;
            if (!DeviceIoControl(handle, IOCTL_QUERY, IntPtr.Zero, 0, buffer, (uint)size, out returned, IntPtr.Zero) || returned < size)
                return false;
            result = (QueryResult)Marshal.PtrToStructure(buffer, typeof(QueryResult));
            return result.Version == DriverVersion;
        }
        finally { Marshal.FreeHGlobal(buffer); }
    }

    private static bool CreateSlot(IntPtr handle, uint slot, uint width, uint height, uint hz)
    {
        CreateRequest req = new CreateRequest
        {
            Version = DriverVersion,
            Monitor = new MonitorStruct { Slot = slot, Width = width, Height = height, Hz = hz }
        };
        int size = Marshal.SizeOf(typeof(CreateRequest));
        IntPtr buffer = Marshal.AllocHGlobal(size);
        try
        {
            Marshal.StructureToPtr(req, buffer, false);
            uint returned;
            return DeviceIoControl(handle, IOCTL_CREATE, buffer, (uint)size, IntPtr.Zero, 0, out returned, IntPtr.Zero);
        }
        finally { Marshal.FreeHGlobal(buffer); }
    }

    private static bool RemoveSlot(IntPtr handle, uint slot)
    {
        RemoveRequest req = new RemoveRequest { Version = DriverVersion, Slot = slot };
        int size = Marshal.SizeOf(typeof(RemoveRequest));
        IntPtr buffer = Marshal.AllocHGlobal(size);
        try
        {
            Marshal.StructureToPtr(req, buffer, false);
            uint returned;
            return DeviceIoControl(handle, IOCTL_REMOVE, buffer, (uint)size, IntPtr.Zero, 0, out returned, IntPtr.Zero);
        }
        finally { Marshal.FreeHGlobal(buffer); }
    }

    private static bool ReadTopology(uint flags, out DISPLAYCONFIG_PATH_INFO[] paths, out DISPLAYCONFIG_MODE_INFO[] modes)
    {
        paths = null;
        modes = null;
        for (int attempt = 0; attempt < 4; attempt++)
        {
            uint pCount, mCount;
            if (GetDisplayConfigBufferSizes(flags, out pCount, out mCount) != 0 || pCount == 0) return false;
            var currentPaths = new DISPLAYCONFIG_PATH_INFO[pCount];
            var currentModes = new DISPLAYCONFIG_MODE_INFO[mCount];
            int status = QueryDisplayConfig(flags, ref pCount, currentPaths, ref mCount, currentModes, IntPtr.Zero);
            if (status == 122) continue; // The display topology changed between the two calls.
            if (status != 0 || pCount == 0) return false;
            Array.Resize(ref currentPaths, (int)pCount);
            Array.Resize(ref currentModes, (int)mCount);
            paths = currentPaths;
            modes = currentModes;
            return true;
        }
        return false;
    }

    private static bool IsRequestedVirtualTarget(DISPLAYCONFIG_PATH_TARGET_INFO target, uint slot)
    {
        if (target.OutputTechnology != DISPLAYCONFIG_OUTPUT_TECHNOLOGY_INDIRECT_VIRTUAL || !target.TargetAvailable) return false;
        var name = TargetName(target);
        return DisplayConfigGetDeviceInfo(ref name) == 0 && (name.Flags & 4) != 0 &&
            (name.EdidManufactureId == 0x56b7 || name.EdidManufactureId == 0xb756) &&
            name.EdidProductCodeId == 0x1000 + slot;
    }

    private static DISPLAYCONFIG_TARGET_DEVICE_NAME TargetName(DISPLAYCONFIG_PATH_TARGET_INFO target)
    {
        return new DISPLAYCONFIG_TARGET_DEVICE_NAME
        {
            Type = DISPLAYCONFIG_DEVICE_INFO_GET_TARGET_NAME,
            Size = (uint)Marshal.SizeOf(typeof(DISPLAYCONFIG_TARGET_DEVICE_NAME)),
            AdapterId = target.AdapterId,
            Id = target.Id
        };
    }

    private static bool IsolateVirtualDisplays(Predicate<DISPLAYCONFIG_PATH_TARGET_INFO> isTarget)
    {
        DISPLAYCONFIG_PATH_INFO[] paths;
        DISPLAYCONFIG_MODE_INFO[] modes;
        if (!ReadTopology(QDC_ALL_PATHS, out paths, out modes)) return false;
        var virtualPaths = new List<DISPLAYCONFIG_PATH_INFO>();
        for (int i = 0; i < paths.Length; i++)
        {
            if (isTarget(paths[i].TargetInfo))
            {
                var p = paths[i];
                p.Flags |= DISPLAYCONFIG_PATH_ACTIVE;
                if (virtualPaths.Count == 0 || (paths[i].Flags & DISPLAYCONFIG_PATH_ACTIVE) != 0)
                {
                    virtualPaths.Clear();
                    virtualPaths.Add(p);
                    if ((paths[i].Flags & DISPLAYCONFIG_PATH_ACTIVE) != 0) break;
                }
            }
        }
        if (virtualPaths.Count == 0) return false;
        // Choose fresh modes for the single remaining display. The queried modes belong to
        // the previous multi-monitor layout and can refer to an incompatible desktop position.
        var path = virtualPaths[0];
        path.SourceInfo.ModeInfoIdx = uint.MaxValue;
        path.TargetInfo.ModeInfoIdx = uint.MaxValue;
        if (SetDisplayConfig(1, new[] { path }, 0, null,
            SDC_APPLY | SDC_USE_SUPPLIED_DISPLAY_CONFIG | SDC_ALLOW_CHANGES) != 0) return false;
        return IsOnlyVirtualOutput(isTarget);
    }

    private static bool IsOnlyVirtualOutput(Predicate<DISPLAYCONFIG_PATH_TARGET_INFO> isTarget)
    {
        DISPLAYCONFIG_PATH_INFO[] paths;
        DISPLAYCONFIG_MODE_INFO[] modes;
        return ReadTopology(QDC_ONLY_ACTIVE_PATHS, out paths, out modes) && paths.Length == 1 &&
            isTarget(paths[0].TargetInfo);
    }

    private static bool RestoreTopology(DISPLAYCONFIG_PATH_INFO[] paths, DISPLAYCONFIG_MODE_INFO[] modes)
    {
        if (paths == null || paths.Length == 0) return false;
        for (int attempt = 0; attempt < 3; attempt++)
        {
            if (SetDisplayConfig((uint)paths.Length, paths, (uint)modes.Length, modes,
                SDC_APPLY | SDC_USE_SUPPLIED_DISPLAY_CONFIG | SDC_ALLOW_CHANGES) == 0) return true;
            Thread.Sleep(150);
        }
        // A monitor may have been unplugged. Ask Windows to apply its saved layout for the current hardware.
        return SetDisplayConfig(0, null, 0, null, SDC_APPLY | SDC_USE_DATABASE_CURRENT) == 0;
    }

    private static void ExtendTopology()
    {
        SetDisplayConfig(0, null, 0, null, SDC_APPLY | SDC_TOPOLOGY_EXTEND);
    }

    private static string FormatState(bool driverInstalled, QueryResult query, bool superTakeover)
    {
        var sb = new StringBuilder();
        sb.Append("{\"driverInstalled\":").Append(driverInstalled ? "true" : "false");
        sb.Append(",\"maxSlots\":").Append(driverInstalled ? query.MaxSlots : MaxSlots);
        sb.Append(",\"superTakeover\":").Append(superTakeover ? "true" : "false");
        sb.Append(",\"monitors\":[");
        if (driverInstalled && query.Monitors != null)
        {
            uint count = Math.Min(query.ActiveCount, MaxSlots);
            for (int i = 0; i < count; i++)
            {
                if (i > 0) sb.Append(',');
                var m = query.Monitors[i];
                sb.Append("{\"slot\":").Append(m.Slot)
                    .Append(",\"width\":").Append(m.Width)
                    .Append(",\"height\":").Append(m.Height)
                    .Append(",\"hz\":").Append(m.Hz).Append('}');
            }
        }
        sb.Append("]}");
        return sb.ToString();
    }

    internal static int RunProbe()
    {
        IntPtr handle = OpenDriver(false);
        QueryResult query = new QueryResult { Monitors = new MonitorStruct[4] };
        bool ok = handle != IntPtr.Zero && QueryDriver(handle, out query);
        if (handle != IntPtr.Zero) CloseHandle(handle);
        Console.WriteLine(FormatState(ok, query, false));
        Console.Out.Flush();
        return 0;
    }

    internal static int RunGuardian()
    {
        if (!Console.IsInputRedirected || !Console.IsOutputRedirected) return 1;
        IntPtr handle = OpenDriver(true);
        if (handle == IntPtr.Zero)
        {
            Console.WriteLine("{\"ok\":false,\"error\":\"driver-missing\"}");
            Console.Out.Flush();
            return 1;
        }
        var ownedSlots = new HashSet<uint>();
        DISPLAYCONFIG_PATH_INFO[] savedPaths = null;
        DISPLAYCONFIG_MODE_INFO[] savedModes = null;
        uint? takeoverSlot = null;
        bool superTakeover = false;
        try
        {
            string line;
            while ((line = Console.ReadLine()) != null)
            {
                string[] parts = line.Trim().Split(' ');
                if (parts.Length == 0 || string.IsNullOrEmpty(parts[0])) continue;
                QueryResult query;
                bool ok = false;
                switch (parts[0])
                {
                    case "query":
                        ok = QueryDriver(handle, out query);
                        bool isolated = superTakeover && takeoverSlot.HasValue &&
                            IsOnlyVirtualOutput(target => IsRequestedVirtualTarget(target, takeoverSlot.Value));
                        Console.WriteLine("{\"ok\":" + (ok ? "true" : "false") + ",\"state\":" + FormatState(ok, query, isolated) + "}");
                        break;
                    case "create":
                    {
                        uint slot, w, h, hz;
                        bool extend = parts.Length >= 6 && parts[5] == "1";
                        if (parts.Length >= 5 &&
                            uint.TryParse(parts[1], NumberStyles.None, CultureInfo.InvariantCulture, out slot) &&
                            uint.TryParse(parts[2], NumberStyles.None, CultureInfo.InvariantCulture, out w) &&
                            uint.TryParse(parts[3], NumberStyles.None, CultureInfo.InvariantCulture, out h) &&
                            uint.TryParse(parts[4], NumberStyles.None, CultureInfo.InvariantCulture, out hz))
                        {
                            ok = CreateSlot(handle, slot, w, h, hz);
                            if (ok)
                            {
                                ownedSlots.Add(slot);
                                Thread.Sleep(350);
                                if (extend) ExtendTopology();
                            }
                        }
                        QueryDriver(handle, out query);
                        Console.WriteLine("{\"ok\":" + (ok ? "true" : "false") + ",\"state\":" + FormatState(true, query, superTakeover) + "}");
                        break;
                    }
                    case "remove":
                    {
                        uint slot;
                        if (parts.Length >= 2 && uint.TryParse(parts[1], NumberStyles.None, CultureInfo.InvariantCulture, out slot))
                        {
                            ok = takeoverSlot != slot && RemoveSlot(handle, slot);
                            if (ok) ownedSlots.Remove(slot);
                        }
                        QueryDriver(handle, out query);
                        Console.WriteLine("{\"ok\":" + (ok ? "true" : "false") + ",\"state\":" + FormatState(true, query, superTakeover) + "}");
                        break;
                    }
                    case "super-enter":
                    {
                        uint slot, w, h, hz;
                        bool takeover = parts.Length >= 6 && parts[5] == "1";
                        if (parts.Length >= 5 &&
                            uint.TryParse(parts[1], NumberStyles.None, CultureInfo.InvariantCulture, out slot) &&
                            uint.TryParse(parts[2], NumberStyles.None, CultureInfo.InvariantCulture, out w) &&
                            uint.TryParse(parts[3], NumberStyles.None, CultureInfo.InvariantCulture, out h) &&
                            uint.TryParse(parts[4], NumberStyles.None, CultureInfo.InvariantCulture, out hz))
                        {
                            bool free = QueryDriver(handle, out query) && slot < MaxSlots;
                            for (int i = 0; free && i < Math.Min(query.ActiveCount, MaxSlots); i++)
                                free = query.Monitors[i].Slot != slot;
                            bool saved = free && !takeoverSlot.HasValue &&
                                (!takeover || ReadTopology(QDC_ONLY_ACTIVE_PATHS, out savedPaths, out savedModes));
                            ok = saved && CreateSlot(handle, slot, w, h, hz);
                            if (ok)
                            {
                                ownedSlots.Add(slot);
                                if (takeover)
                                {
                                    takeoverSlot = slot;
                                    for (int attempt = 0; attempt < 7 && !superTakeover; attempt++)
                                    {
                                        Thread.Sleep(150);
                                        superTakeover = IsolateVirtualDisplays(target => IsRequestedVirtualTarget(target, slot));
                                    }
                                    ok = superTakeover;
                                    if (!ok && RestoreTopology(savedPaths, savedModes))
                                    {
                                        takeoverSlot = null;
                                        savedPaths = null;
                                        savedModes = null;
                                        if (RemoveSlot(handle, slot)) ownedSlots.Remove(slot);
                                    }
                                }
                                else
                                {
                                    Thread.Sleep(450);
                                    ExtendTopology();
                                }
                            }
                        }
                        QueryDriver(handle, out query);
                        Console.WriteLine("{\"ok\":" + (ok ? "true" : "false") + ",\"state\":" + FormatState(true, query, superTakeover) + "}");
                        break;
                    }
                    case "super-exit":
                    {
                        uint slot;
                        if (parts.Length >= 2 && uint.TryParse(parts[1], NumberStyles.None, CultureInfo.InvariantCulture, out slot) &&
                            ownedSlots.Contains(slot) && (!takeoverSlot.HasValue ||
                                (takeoverSlot == slot && RestoreTopology(savedPaths, savedModes))))
                        {
                            if (takeoverSlot == slot)
                            {
                                takeoverSlot = null;
                                savedPaths = null;
                                savedModes = null;
                                superTakeover = false;
                            }
                            ok = RemoveSlot(handle, slot);
                            if (ok) ownedSlots.Remove(slot);
                        }
                        ok = QueryDriver(handle, out query) && ok;
                        Console.WriteLine("{\"ok\":" + (ok ? "true" : "false") + ",\"state\":" + FormatState(true, query, superTakeover) + "}");
                        break;
                    }
                    case "keep":
                        Console.WriteLine("{\"ok\":true}");
                        break;
                    default:
                        Console.WriteLine("{\"ok\":false}");
                        break;
                }
                Console.Out.Flush();
            }
            return 0;
        }
        finally
        {
            if (takeoverSlot.HasValue)
            {
                try { RestoreTopology(savedPaths, savedModes); } catch { }
            }
            foreach (uint slot in ownedSlots)
            {
                try { RemoveSlot(handle, slot); } catch { }
            }
            CloseHandle(handle);
        }
    }
}
