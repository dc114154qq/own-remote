using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Threading;

public static class RemoteOutputMute
{
    private static readonly Guid EnumeratorClass = new Guid("BCDE0395-E52F-467C-8E3D-C4579291692E");
    private static readonly Guid VolumeInterface = new Guid("5CDF2C82-841E-4546-9722-0CF74078229A");
    private const int Render = 0;
    private const int ConsoleRole = 0;
    private const uint DeviceActive = 1;
    private const int LeaseMilliseconds = 5000;
    private const int MutexAlreadyExists = 183;

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern IntPtr CreateMutex(IntPtr attributes, [MarshalAs(UnmanagedType.Bool)] bool initialOwner, string name);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool CloseHandle(IntPtr handle);

    [ComImport, Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IDeviceEnumerator
    {
        [PreserveSig] int EnumAudioEndpoints(int flow, uint mask, out IntPtr collection);
        [PreserveSig] int GetDefaultAudioEndpoint(int flow, int role, out IDevice device);
    }

    [ComImport, Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IDevice
    {
        [PreserveSig] int Activate(ref Guid iid, uint context, IntPtr activation, [MarshalAs(UnmanagedType.IUnknown)] out object result);
        [PreserveSig] int OpenPropertyStore(uint mode, out IntPtr properties);
        [PreserveSig] int GetId([MarshalAs(UnmanagedType.LPWStr)] out string id);
        [PreserveSig] int GetState(out uint state);
    }

    [ComImport, Guid("5CDF2C82-841E-4546-9722-0CF74078229A"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IEndpointVolume
    {
        [PreserveSig] int RegisterControlChangeNotify(IVolumeCallback callback);
        [PreserveSig] int UnregisterControlChangeNotify(IVolumeCallback callback);
        [PreserveSig] int GetChannelCount(out uint count);
        [PreserveSig] int SetMasterVolumeLevel(float level, ref Guid context);
        [PreserveSig] int SetMasterVolumeLevelScalar(float level, ref Guid context);
        [PreserveSig] int GetMasterVolumeLevel(out float level);
        [PreserveSig] int GetMasterVolumeLevelScalar(out float level);
        [PreserveSig] int SetChannelVolumeLevel(uint channel, float level, ref Guid context);
        [PreserveSig] int SetChannelVolumeLevelScalar(uint channel, float level, ref Guid context);
        [PreserveSig] int GetChannelVolumeLevel(uint channel, out float level);
        [PreserveSig] int GetChannelVolumeLevelScalar(uint channel, out float level);
        [PreserveSig] int SetMute([MarshalAs(UnmanagedType.Bool)] bool muted, ref Guid context);
        [PreserveSig] int GetMute([MarshalAs(UnmanagedType.Bool)] out bool muted);
    }

    [ComVisible(true), Guid("657804FA-D6AD-4496-8A60-352752AF4F89"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    public interface IVolumeCallback
    {
        [PreserveSig] int OnNotify(IntPtr notification);
    }

    [ComVisible(true), ClassInterface(ClassInterfaceType.None)]
    public sealed class VolumeCallback : IVolumeCallback
    {
        internal readonly Guid Context = Guid.NewGuid();
        private int externalUnmute;
        internal bool ExternalChange { get { return Interlocked.CompareExchange(ref externalUnmute, 0, 0) != 0; } }

        public int OnNotify(IntPtr notification)
        {
            if (notification == IntPtr.Zero) return 0;
            bool muted = Marshal.ReadInt32(notification, 16) != 0;
            Guid context = (Guid)Marshal.PtrToStructure(notification, typeof(Guid));
            if (context != Context && !muted) Interlocked.Exchange(ref externalUnmute, 1);
            return 0;
        }
    }

    private sealed class Signal
    {
        private long renewed;
        private int mode; // 0 waits for start, 1 is leased, 2 is closed.
        internal bool Live
        {
            get
            {
                return Interlocked.CompareExchange(ref mode, 0, 0) == 1 &&
                    (Stopwatch.GetTimestamp() - Interlocked.Read(ref renewed)) * 1000 / Stopwatch.Frequency < LeaseMilliseconds;
            }
        }

        internal bool Closed { get { return Interlocked.CompareExchange(ref mode, 0, 0) == 2; } }

        internal void Read()
        {
            try
            {
                if (Console.ReadLine() != "start") return;
                Interlocked.Exchange(ref renewed, Stopwatch.GetTimestamp());
                Interlocked.Exchange(ref mode, 1);
                while (Console.ReadLine() == "keep") Interlocked.Exchange(ref renewed, Stopwatch.GetTimestamp());
            }
            catch (System.IO.IOException) { }
            finally { Interlocked.Exchange(ref mode, 2); }
        }
    }

    private static void Release(object value)
    {
        if (value != null) Marshal.ReleaseComObject(value);
    }

    private static string DefaultId(IDeviceEnumerator enumerator)
    {
        IDevice selected;
        if (enumerator.GetDefaultAudioEndpoint(Render, ConsoleRole, out selected) < 0 || selected == null) return null;
        try
        {
            string id;
            return selected.GetId(out id) >= 0 ? id : null;
        }
        finally { Release(selected); }
    }

    private static void Status(string value)
    {
        Console.WriteLine(value);
        Console.Out.Flush();
    }

    internal static int Run()
    {
        if (!Console.IsInputRedirected || !Console.IsOutputRedirected) return 1;
        IntPtr lease = CreateMutex(IntPtr.Zero, false, @"Global\ownremote.output-mute-v1");
        int error = Marshal.GetLastWin32Error();
        if (lease == IntPtr.Zero) return 1;
        try
        {
            if (error == MutexAlreadyExists) return 1;
            return RunLease();
        }
        finally { CloseHandle(lease); }
    }

    private static int RunLease()
    {
        Signal signal = new Signal();
        Thread reader = new Thread(signal.Read) { IsBackground = true };
        reader.Start();
        Stopwatch startup = Stopwatch.StartNew();
        while (!signal.Closed && !signal.Live && startup.ElapsedMilliseconds < LeaseMilliseconds) Thread.Sleep(25);
        if (!signal.Live) return 1;

        IDeviceEnumerator enumerator = null;
        IDevice device = null;
        IEndpointVolume volume = null;
        VolumeCallback callback = new VolumeCallback();
        bool callbackRegistered = false;
        bool owned = false;
        bool active = false;
        string result = "unavailable";
        Guid context = callback.Context;
        try
        {
            enumerator = (IDeviceEnumerator)Activator.CreateInstance(Type.GetTypeFromCLSID(EnumeratorClass));
            if (enumerator.GetDefaultAudioEndpoint(Render, ConsoleRole, out device) < 0 || device == null) return 1;
            string endpoint;
            if (device.GetId(out endpoint) < 0 || string.IsNullOrEmpty(endpoint)) return 1;
            object activated;
            Guid volumeId = VolumeInterface;
            if (device.Activate(ref volumeId, 1, IntPtr.Zero, out activated) < 0 || activated == null) return 1;
            volume = (IEndpointVolume)activated;
            if (volume.RegisterControlChangeNotify(callback) < 0) return 1;
            callbackRegistered = true;
            bool muted;
            uint state;
            if (!signal.Live || device.GetState(out state) < 0 || state != DeviceActive ||
                !string.Equals(DefaultId(enumerator), endpoint, StringComparison.Ordinal) || volume.GetMute(out muted) < 0) return 1;
            if (muted || callback.ExternalChange || volume.SetMute(true, ref context) != 0) return 1;
            owned = true;
            if (volume.GetMute(out muted) < 0 || !muted) return 1;
            Status("active");
            active = true;
            result = "restored";
            while (signal.Live)
            {
                if (volume.GetMute(out muted) < 0 || device.GetState(out state) < 0 || state != DeviceActive ||
                    !string.Equals(DefaultId(enumerator), endpoint, StringComparison.Ordinal))
                {
                    result = "device-change";
                    break;
                }
                if (callback.ExternalChange || !muted)
                {
                    owned = false;
                    result = "local-change";
                    break;
                }
                Thread.Sleep(150);
            }
            return 0;
        }
        catch (Exception) { return 1; }
        finally
        {
            try
            {
                if (owned && !callback.ExternalChange)
                {
                    bool muted;
                    if (volume.GetMute(out muted) < 0 || (muted && !callback.ExternalChange && volume.SetMute(false, ref context) < 0))
                        result = "restore-failed";
                }
                if (callbackRegistered) volume.UnregisterControlChangeNotify(callback);
            }
            catch (Exception) { if (owned) result = "restore-failed"; }
            try { Status(active || result == "restore-failed" ? result : "unavailable"); }
            catch (System.IO.IOException) { }
            Release(volume);
            Release(device);
            Release(enumerator);
        }
    }
}
