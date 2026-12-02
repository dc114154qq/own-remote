using System;
using System.Diagnostics;
using System.IO;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Threading;

public static partial class RemoteVirtualDisplay
{
    private static readonly Guid GameViewerInterface = new Guid("c5710012-f569-4079-8414-564ab6328347");
    private static readonly DevicePropertyKey ContainerIdKey = new DevicePropertyKey
    {
        Category = new Guid("8c7ed206-3f8a-4827-b3ab-ae9e1faefc6c"), Id = 2
    };
    private const uint GameViewerAttach = 0x30c004;
    private const uint GameViewerDetach = 0x30c008;
    private const uint GameViewerSetModes = 0x30c010;
    private const int PrivacyConnector = 0;
    private const string PrivacyPipePrefix = "own-remote-privacy-";

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetNamedPipeClientProcessId(IntPtr pipe, out uint processId);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetNamedPipeServerProcessId(IntPtr pipe, out uint processId);

    [StructLayout(LayoutKind.Sequential)]
    private struct DevicePropertyKey
    {
        public Guid Category;
        public uint Id;
    }

    [DllImport("cfgmgr32.dll", CharSet = CharSet.Unicode)]
    private static extern uint CM_Locate_DevNodeW(out uint device, string instanceId, uint flags);

    [DllImport("cfgmgr32.dll", CharSet = CharSet.Unicode)]
    private static extern uint CM_Get_DevNode_PropertyW(uint device, ref DevicePropertyKey key, out uint type,
        out Guid value, ref uint bytes, uint flags);

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct AdapterDeviceName
    {
        public uint Type, Size;
        public LUID Adapter;
        public uint Id;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)]
        public string Path;
    }

    [DllImport("user32.dll", EntryPoint = "DisplayConfigGetDeviceInfo")]
    private static extern int GetAdapterName(ref AdapterDeviceName name);

    private static bool UsesGameViewerAdapter(DISPLAYCONFIG_PATH_TARGET_INFO target, string prefix)
    {
        if (!target.TargetAvailable) return false;
        var name = new AdapterDeviceName
        {
            Type = 4, Size = (uint)Marshal.SizeOf(typeof(AdapterDeviceName)), Adapter = target.AdapterId
        };
        return GetAdapterName(ref name) == 0 && name.Path != null &&
            name.Path.StartsWith(prefix, StringComparison.OrdinalIgnoreCase);
    }

    private static bool HasMonitorContainer(DISPLAYCONFIG_PATH_TARGET_INFO target, Guid container)
    {
        if (!target.TargetAvailable) return false;
        var name = TargetName(target);
        if (DisplayConfigGetDeviceInfo(ref name) != 0 || string.IsNullOrEmpty(name.MonitorDevicePath)) return false;
        string path = name.MonitorDevicePath;
        if (!path.StartsWith(@"\\?\DISPLAY#", StringComparison.OrdinalIgnoreCase)) return false;
        int suffix = path.LastIndexOf("#{", StringComparison.Ordinal);
        if (suffix <= 4) return false;
        uint device;
        if (CM_Locate_DevNodeW(out device, path.Substring(4, suffix - 4).Replace('#', '\\'), 0) != 0) return false;
        var key = ContainerIdKey;
        uint type;
        Guid actual;
        uint length = 16;
        return CM_Get_DevNode_PropertyW(device, ref key, out type, out actual, ref length, 0) == 0 &&
            type == 13 && length == 16 && actual == container;
    }

    private static bool GameViewerRequest(IntPtr device, uint command, byte[] request, out int error)
    {
        IntPtr buffer = Marshal.AllocHGlobal(request.Length);
        try
        {
            Marshal.Copy(request, 0, buffer, request.Length);
            uint transferred;
            bool ok = DeviceIoControl(device, command, buffer, (uint)request.Length, IntPtr.Zero, 0, out transferred, IntPtr.Zero);
            error = ok ? 0 : Marshal.GetLastWin32Error();
            return ok;
        }
        finally { Marshal.FreeHGlobal(buffer); }
    }

    private static bool ConfigureGameViewerModes(IntPtr device, int width, int height)
    {
        int[] refreshRates = { 144, 120, 90, 60 };
        byte[] request = new byte[8 + 12 * refreshRates.Length];
        BitConverter.GetBytes(PrivacyConnector).CopyTo(request, 0);
        BitConverter.GetBytes(refreshRates.Length).CopyTo(request, 4);
        for (int i = 0; i < refreshRates.Length; i++)
        {
            int offset = 8 + 12 * i;
            BitConverter.GetBytes(width).CopyTo(request, offset);
            BitConverter.GetBytes(height).CopyTo(request, offset + 4);
            BitConverter.GetBytes(refreshRates[i]).CopyTo(request, offset + 8);
        }
        int error;
        return GameViewerRequest(device, GameViewerSetModes, request, out error);
    }

    private static bool AttachGameViewerMonitor(IntPtr device, Guid container, out int error)
    {
        byte[] request = new byte[24];
        BitConverter.GetBytes(PrivacyConnector).CopyTo(request, 0);
        container.ToByteArray().CopyTo(request, 8);
        if (GameViewerRequest(device, GameViewerAttach, request, out error)) return true;
        // GameViewer retries ERROR_INVALID_PARAMETER once after the display driver settles.
        if (error != 87) return false;
        Thread.Sleep(1000);
        return GameViewerRequest(device, GameViewerAttach, request, out error);
    }

    private static bool DetachGameViewerMonitor(IntPtr device)
    {
        int error;
        return GameViewerRequest(device, GameViewerDetach, BitConverter.GetBytes(PrivacyConnector), out error);
    }

    internal static int RunPrivacyDisplayGuardian()
    {
        if (!Console.IsInputRedirected || !Console.IsOutputRedirected) return 1;
        return ServePrivacyDisplay(Console.In, Console.Out);
    }

    internal static int RunPrivacyDisplayBridge()
    {
        if (!Console.IsInputRedirected || !Console.IsOutputRedirected) return 1;
        if (String.IsNullOrEmpty(FindDevicePath(GameViewerInterface)))
        {
            Console.WriteLine("{\"ok\":false,\"error\":\"driver\"}");
            return 1;
        }
        using (var self = Process.GetCurrentProcess())
        using (var identity = WindowsIdentity.GetCurrent())
        {
            string pipe = Guid.NewGuid().ToString("N");
            try
            {
                using (var child = Process.Start(new ProcessStartInfo(self.MainModule.FileName,
                    "--privacy-display-elevated " + pipe + " " + self.Id + " " + identity.User.Value)
                    { UseShellExecute = true, Verb = "runas", WindowStyle = ProcessWindowStyle.Hidden }))
                using (var client = new NamedPipeClientStream(".", PrivacyPipePrefix + pipe, PipeDirection.InOut,
                    PipeOptions.None, TokenImpersonationLevel.Identification))
                {
                    client.Connect(5000);
                    uint pid;
                    if (!GetNamedPipeServerProcessId(client.SafePipeHandle.DangerousGetHandle(), out pid) || pid != child.Id) return 1;
                    using (var input = new StreamReader(client))
                    using (var output = new StreamWriter(client) { AutoFlush = true })
                    {
                        string line;
                        while ((line = Console.ReadLine()) != null)
                        {
                            output.WriteLine(line);
                            string response = input.ReadLine();
                            if (response == null) return 1;
                            Console.WriteLine(response);
                        }
                    }
                    return 0;
                }
            }
            catch (System.ComponentModel.Win32Exception e)
            {
                string error = e.NativeErrorCode == 1223 ? "driver-cancelled" : "driver-access";
                Console.WriteLine("{\"ok\":false,\"error\":\"" + error + "\"}");
                return 1;
            }
            catch (IOException) { return 1; }
            catch (TimeoutException) { return 1; }
        }
    }

    internal static int RunElevatedPrivacyDisplay(string pipe, string clientPid, string ownerSid)
    {
        Guid identifier;
        uint ownerPid;
        if (!Guid.TryParseExact(pipe, "N", out identifier) || !UInt32.TryParse(clientPid, out ownerPid)) return 1;
        try
        {
            var owner = new SecurityIdentifier(ownerSid);
            using (var current = WindowsIdentity.GetCurrent())
            {
                if (!new WindowsPrincipal(current).IsInRole(WindowsBuiltInRole.Administrator)) return 1;
                var acl = new PipeSecurity();
                acl.SetAccessRuleProtection(true, false);
                acl.AddAccessRule(new PipeAccessRule(new SecurityIdentifier(WellKnownSidType.NetworkSid, null),
                    PipeAccessRights.FullControl, AccessControlType.Deny));
                acl.AddAccessRule(new PipeAccessRule(current.User, PipeAccessRights.FullControl, AccessControlType.Allow));
                acl.AddAccessRule(new PipeAccessRule(owner, PipeAccessRights.ReadWrite | PipeAccessRights.Synchronize, AccessControlType.Allow));
                using (var server = new NamedPipeServerStream(PrivacyPipePrefix + identifier.ToString("N"),
                    PipeDirection.InOut, 1, PipeTransmissionMode.Byte, PipeOptions.Asynchronous, 512, 512, acl))
                {
                    if (!server.WaitForConnectionAsync().Wait(8000)) return 1;
                    uint pid;
                    if (!GetNamedPipeClientProcessId(server.SafePipeHandle.DangerousGetHandle(), out pid) || pid != ownerPid) return 1;
                    using (var input = new StreamReader(server))
                    using (var output = new StreamWriter(server) { AutoFlush = true }) return ServePrivacyDisplay(input, output);
                }
            }
        }
        catch (ArgumentException) { return 1; }
        catch (IOException) { return 1; }
    }

    private static int ServePrivacyDisplay(TextReader input, TextWriter output)
    {
        string path = FindDevicePath(GameViewerInterface);
        IntPtr device = string.IsNullOrEmpty(path) ? new IntPtr(-1) : CreateFile(path, GENERIC_READ | GENERIC_WRITE,
            FILE_SHARE_READ | FILE_SHARE_WRITE, IntPtr.Zero, OPEN_EXISTING, 0, IntPtr.Zero);
        int suffix = path == null ? -1 : path.LastIndexOf("#{", StringComparison.Ordinal);
        if (suffix <= 0 && device != new IntPtr(-1))
        {
            CloseHandle(device);
            device = new IntPtr(-1);
        }
        string adapter = suffix > 0 ? path.Substring(0, suffix + 1) : null;
        Guid container = Guid.NewGuid();
        bool attached = false;
        DISPLAYCONFIG_PATH_INFO[] savedPaths = null;
        DISPLAYCONFIG_MODE_INFO[] savedModes = null;
        Predicate<DISPLAYCONFIG_PATH_TARGET_INFO> isOurMonitor = target => HasMonitorContainer(target, container);

        try
        {
            string line;
            while ((line = input.ReadLine()) != null)
            {
                bool ok = false;
                string error = null;
                bool isolated = false;
                if (device == new IntPtr(-1)) error = string.IsNullOrEmpty(path) ? "driver" : "driver-access";
                else if (line == "query")
                {
                    ok = true;
                    isolated = attached && IsOnlyVirtualOutput(isOurMonitor);
                }
                else if (line.StartsWith("privacy-prepare ", StringComparison.Ordinal) && !attached)
                {
                    var parts = line.Split(' ');
                    int width, height, attachError;
                    DISPLAYCONFIG_PATH_INFO[] existingPaths;
                    DISPLAYCONFIG_MODE_INFO[] existingModes;
                    if (parts.Length != 3 || !Int32.TryParse(parts[1], out width) || !Int32.TryParse(parts[2], out height) ||
                        width < 320 || width > 7680 || height < 320 || height > 7680) error = "topology";
                    else if (!ReadTopology(QDC_ALL_PATHS, out existingPaths, out existingModes) ||
                        !ReadTopology(QDC_ONLY_ACTIVE_PATHS, out savedPaths, out savedModes)) error = "topology";
                    else if (Array.Exists(existingPaths, p => UsesGameViewerAdapter(p.TargetInfo, adapter))) error = "busy";
                    else if (!ConfigureGameViewerModes(device, width, height)) error = "driver-mode";
                    else if (!AttachGameViewerMonitor(device, container, out attachError)) error = attachError == 123 ? "busy" : "driver-mode";
                    else
                    {
                        attached = true;
                        for (int attempt = 0; attempt < 25 && !ok; attempt++)
                        {
                            Thread.Sleep(80);
                            DISPLAYCONFIG_PATH_INFO[] paths;
                            DISPLAYCONFIG_MODE_INFO[] modes;
                            ok = ReadTopology(QDC_ALL_PATHS, out paths, out modes) &&
                                Array.Exists(paths, source => isOurMonitor(source.TargetInfo));
                        }
                        if (!ok) error = "topology";
                    }
                }
                else if (line == "privacy-isolate" && attached)
                {
                    isolated = IsolateVirtualDisplays(isOurMonitor);
                    ok = isolated;
                    if (!ok) error = "topology";
                }
                else if (line == "privacy-restore" || line == "super-exit 0")
                {
                    if (!attached) ok = true;
                    else
                    {
                        if (savedPaths != null && !RestoreTopology(savedPaths, savedModes)) return 1;
                        savedPaths = null;
                        ok = true;
                        if (line == "super-exit 0") {
                            ok = DetachGameViewerMonitor(device);
                            attached = !ok;
                        }
                    }
                }

                output.WriteLine("{\"ok\":" + (ok ? "true" : "false") +
                    (error == null ? "" : ",\"error\":\"" + error + "\"") +
                    ",\"state\":{\"superTakeover\":" + (isolated ? "true" : "false") + "}}");
                output.Flush();
            }
            return 0;
        }
        finally
        {
            try
            {
                if (attached && savedPaths != null) RestoreTopology(savedPaths, savedModes);
            }
            finally
            {
                if (attached) DetachGameViewerMonitor(device);
                if (device != new IntPtr(-1)) CloseHandle(device);
            }
        }
    }
}
