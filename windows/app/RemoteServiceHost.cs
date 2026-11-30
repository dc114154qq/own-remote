using System;
using System.Diagnostics;
using System.IO;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.ServiceProcess;
using System.Threading;
using Microsoft.Win32;

namespace UuRemoteServiceHost
{
    public sealed class RemoteService : ServiceBase
    {
        public const string ServiceNameConst = "UuRemoteService";
        private const string PipeName = "own-remote-cad-v2";
        private const string SettingsPath = @"SYSTEM\CurrentControlSet\Services\UuRemoteService\Parameters";
        private const string PolicyPath = @"SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System";
        private const byte SendCad = 1;
        private const byte SubmitSignIn = 2;
        private const byte SignInAvailable = 3;
        private const byte BootSignInAvailable = 4;
        private const byte SubmitBootSignIn = 5;
        private const byte Accepted = 1;
        private const int RequestTimeout = 1500;
        private CancellationTokenSource _cts;
        private Thread _pipeThread;
        private WindowsSignIn _signIn;
        private Process _bootHost;

        [DllImport("sas.dll")]
        [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
        private static extern void SendSAS([MarshalAs(UnmanagedType.Bool)] bool asUser);

        [DllImport("kernel32.dll")]
        private static extern uint WTSGetActiveConsoleSessionId();

        [DllImport("kernel32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        private static extern bool GetNamedPipeClientSessionId(IntPtr pipe, out uint sessionId);

        public RemoteService()
        {
            ServiceName = ServiceNameConst;
            CanStop = true;
            CanShutdown = true;
            CanHandleSessionChangeEvent = true;
        }

        protected override void OnStart(string[] args)
        {
            SecurityIdentifier owner;
            using (var settings = Registry.LocalMachine.OpenSubKey(SettingsPath))
            {
                var value = settings == null ? null : settings.GetValue("OwnerSid") as string;
                if (String.IsNullOrEmpty(value)) throw new InvalidOperationException("No console account configured.");
                owner = new SecurityIdentifier(value);
                if (!owner.IsAccountSid()) throw new InvalidOperationException("The console owner must be a Windows account.");
            }
            _signIn = WindowsSignIn.Start();
            using (var config = Registry.LocalMachine.OpenSubKey(SettingsPath))
            {
                if (_signIn != null && Equals(config.GetValue("BootSignIn"), 1))
                {
                    var boot = config.GetValue("BootBinary") as string;
                    var profile = config.GetValue("BootProfile") as string;
                    var self = Process.GetCurrentProcess().MainModule.FileName;
                    if (String.IsNullOrEmpty(boot) || String.IsNullOrEmpty(profile) || !File.Exists(boot)) throw new InvalidOperationException("Missing boot host.");
                    _bootHost = Process.Start(new ProcessStartInfo(boot, "\"" + profile + "\" \"" + self + "\"")
                    {
                        UseShellExecute = false, CreateNoWindow = true, WorkingDirectory = Environment.SystemDirectory
                    });
                }
            }
            _cts = new CancellationTokenSource();
            _pipeThread = new Thread(() => PipeLoop(owner, _signIn, _cts.Token)) { IsBackground = true };
            _pipeThread.Start();
        }

        protected override void OnStop()
        {
            if (_bootHost != null)
            {
                if (!_bootHost.HasExited) _bootHost.Kill();
                _bootHost.Dispose();
            }
            if (_cts != null)
            {
                _cts.Cancel();
                if (_pipeThread.Join(RequestTimeout * 2))
                {
                    if (_signIn != null) _signIn.Dispose();
                    _cts.Dispose();
                }
            }
        }

        protected override void OnShutdown() { OnStop(); }

        protected override void OnSessionChange(SessionChangeDescription change)
        {
            if (_signIn != null && change.SessionId == WTSGetActiveConsoleSessionId() &&
                (change.Reason == SessionChangeReason.SessionLock || change.Reason == SessionChangeReason.SessionUnlock ||
                 change.Reason == SessionChangeReason.SessionLogon || change.Reason == SessionChangeReason.SessionLogoff))
                WindowsSignIn.ClearPending();
        }

        private static PipeSecurity BuildPipeSecurity(SecurityIdentifier owner)
        {
            var ps = new PipeSecurity();
            ps.SetAccessRuleProtection(true, false);
            ps.AddAccessRule(new PipeAccessRule(new SecurityIdentifier(WellKnownSidType.NetworkSid, null),
                PipeAccessRights.FullControl, AccessControlType.Deny));
            ps.AddAccessRule(new PipeAccessRule(new SecurityIdentifier(WellKnownSidType.LocalSystemSid, null),
                PipeAccessRights.FullControl, AccessControlType.Allow));
            ps.AddAccessRule(new PipeAccessRule(owner, PipeAccessRights.ReadWrite | PipeAccessRights.Synchronize,
                AccessControlType.Allow));
            return ps;
        }

        private static bool IsOwner(NamedPipeServerStream pipe, SecurityIdentifier owner)
        {
            var allowed = false;
            pipe.RunAsClient(() =>
            {
                using (var identity = WindowsIdentity.GetCurrent(true))
                {
                    allowed = identity != null && owner.Equals(identity.User);
                }
            });
            return allowed;
        }

        private static bool ServiceSasEnabled()
        {
            using (var policy = Registry.LocalMachine.OpenSubKey(PolicyPath))
            {
                var value = policy == null ? null : policy.GetValue("SoftwareSASGeneration");
                return value is int && ((int)value == 1 || (int)value == 3);
            }
        }

        private static void PipeLoop(SecurityIdentifier owner, WindowsSignIn signIn, CancellationToken token)
        {
            PipeSecurity security = BuildPipeSecurity(owner);
            var lastDispatch = Stopwatch.StartNew();
            bool dispatched = false;
            while (!token.IsCancellationRequested)
            {
                try
                {
                    using (var server = new NamedPipeServerStream(PipeName, PipeDirection.InOut, 1,
                        PipeTransmissionMode.Message, PipeOptions.Asynchronous, 512, 64, security))
                    {
                        server.WaitForConnectionAsync(token).GetAwaiter().GetResult();
                        var command = new byte[1 + WindowsSignIn.CiphertextSize];
                        var read = server.ReadAsync(command, 0, command.Length, token);
                        if (!read.Wait(RequestTimeout, token)) continue;
                        var size = read.Result;
                        if (token.IsCancellationRequested || !server.IsMessageComplete) continue;
                        uint sessionId;
                        if (!GetNamedPipeClientSessionId(server.SafePipeHandle.DangerousGetHandle(), out sessionId)) continue;
                        bool boot = command[0] == BootSignInAvailable || command[0] == SubmitBootSignIn;
                        var acceptedSid = boot ? new SecurityIdentifier(WellKnownSidType.LocalSystemSid, null) : owner;
                        if (!IsOwner(server, acceptedSid)) continue;
                        uint console = WTSGetActiveConsoleSessionId();
                        if (console == 0 || console == UInt32.MaxValue ||
                            (boot ? sessionId != 0 || !WindowsSignIn.CanStartBeforeLogon(console) : sessionId != console)) continue;
                        if (command[0] == SendCad && size == 1 &&
                            (!dispatched || lastDispatch.ElapsedMilliseconds >= 1000) && ServiceSasEnabled())
                        {
                            lastDispatch.Restart();
                            dispatched = true;
                            SendSAS(false);
                            server.WriteByte(Accepted);
                        }
                        else if (signIn != null && ServiceSasEnabled() &&
                            (command[0] == SignInAvailable || command[0] == BootSignInAvailable) && size == 1)
                        {
                            if (boot || WindowsSignIn.IsLocked(sessionId)) server.WriteByte(Accepted);
                        }
                        else if (signIn != null && ServiceSasEnabled() &&
                            (command[0] == SubmitSignIn || command[0] == SubmitBootSignIn) && size == command.Length)
                        {
                            var ciphertext = new byte[WindowsSignIn.CiphertextSize];
                            Buffer.BlockCopy(command, 1, ciphertext, 0, ciphertext.Length);
                            if (!signIn.Submit(console, ciphertext, boot)) continue;
                            SendSAS(false);
                            server.WriteByte(Accepted);
                        }
                    }
                }
                catch
                {
                    token.WaitHandle.WaitOne(250);
                }
            }
        }

        public static int Main(string[] args)
        {
            if (args.Length > 1) return 1;
            if (args.Length == 1)
            {
                try
                {
                    byte[] command;
                    switch (args[0])
                    {
                        case "--save-boot-profile":
                            if (!WindowsSignIn.BootHostingConfigured()) return 2;
                            return WindowsSignIn.SaveBootProfile() ? 0 : 1;
                        case "--send-cad": command = new byte[] { SendCad }; break;
                        case "--windows-sign-in-available": command = new byte[] { SignInAvailable }; break;
                        case "--boot-sign-in-available": command = new byte[] { BootSignInAvailable }; break;
                        case "--windows-sign-in":
                        case "--boot-sign-in":
                            var password = WindowsSignIn.SealInput();
                            if (password == null) return 1;
                            command = new byte[1 + password.Length];
                            command[0] = args[0] == "--boot-sign-in" ? SubmitBootSignIn : SubmitSignIn;
                            Buffer.BlockCopy(password, 0, command, 1, password.Length);
                            break;
                        default: return 1;
                    }
                    using (var client = new NamedPipeClientStream(".", PipeName, PipeDirection.InOut,
                        PipeOptions.Asynchronous, TokenImpersonationLevel.Identification))
                    {
                        client.Connect(RequestTimeout);
                        client.Write(command, 0, command.Length);
                        var reply = new byte[1];
                        var read = client.ReadAsync(reply, 0, reply.Length);
                        return read.Wait(RequestTimeout) && read.Result == 1 && reply[0] == Accepted ? 0 : 1;
                    }
                }
                catch
                {
                    return 1;
                }
            }
            ServiceBase.Run(new RemoteService());
            return 0;
        }
    }
}
