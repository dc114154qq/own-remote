using System;
using System.ComponentModel;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;

internal static partial class RemoteInput
{
    private const string AdminMousePipe = "own-remote-admin-mouse-";
    private static readonly SecurityIdentifier AdminMouseAdministrators =
        new SecurityIdentifier(WellKnownSidType.BuiltinAdministratorsSid, null);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetNamedPipeClientProcessId(IntPtr pipe, out uint processId);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetNamedPipeServerProcessId(IntPtr pipe, out uint processId);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetNamedPipeClientSessionId(IntPtr pipe, out uint sessionId);

    private static bool IsMouseCommand(string line)
    {
        int separator = line.IndexOf('|');
        if (separator < 0) return false;
        switch (line.Substring(0, separator))
        {
            case "move": case "relmove": case "trackmove": case "button": case "relbutton": case "wheel": case "wheel-at":
                return true;
            default:
                return false;
        }
    }

    private static int RunAdminMouseBridge()
    {
        if (!Console.IsInputRedirected || !Console.IsOutputRedirected) return 1;
        try
        {
            using (var self = Process.GetCurrentProcess())
            using (var account = WindowsIdentity.GetCurrent())
            {
                if (self.SessionId == 0) return 1;
                if (new WindowsPrincipal(account).IsInRole(WindowsBuiltInRole.Administrator))
                {
                    Console.WriteLine("ready");
                    RunInputLoop(Console.In, line =>
                    {
                        bool drain = line == "drain";
                        LastSendFailed = false;
                        Handle(drain ? "release" : line);
                        if (LastSendFailed && IsMouseCommand(line)) Console.WriteLine("mouse-failed");
                        if (drain) Console.WriteLine("drained");
                    });
                    return 0;
                }

                string name = Guid.NewGuid().ToString("N");
                string arguments = "--admin-mouse-worker " + account.User.Value + " " + name + " " +
                    self.Id.ToString(CultureInfo.InvariantCulture);
                using (var child = Process.Start(new ProcessStartInfo(self.MainModule.FileName, arguments)
                    { UseShellExecute = true, Verb = "runas", WindowStyle = ProcessWindowStyle.Hidden,
                        WorkingDirectory = Environment.SystemDirectory }))
                using (var pipe = new NamedPipeClientStream(".", AdminMousePipe + name,
                    PipeAccessRights.ReadWrite | PipeAccessRights.ReadPermissions | PipeAccessRights.Synchronize,
                    PipeOptions.None, TokenImpersonationLevel.Identification, HandleInheritability.None))
                {
                    if (child == null) return 1;
                    pipe.Connect(5000);
                    uint pid;
                    if (!GetNamedPipeServerProcessId(pipe.SafePipeHandle.DangerousGetHandle(), out pid) || pid != (uint)child.Id) return 1;
                    if (!AdminMouseAdministrators.Equals(pipe.GetAccessControl().GetOwner(typeof(SecurityIdentifier)))) return 1;
                    using (var input = new StreamReader(pipe, Encoding.UTF8, true, 512, true))
                    using (var output = new StreamWriter(pipe, new UTF8Encoding(false), 512, true) { AutoFlush = true })
                    {
                        if (input.ReadLine() != "ready") return 1;
                        Console.WriteLine("ready");
                        RunInputLoop(Console.In, line =>
                        {
                            bool drain = line == "drain";
                            bool mouse = IsMouseCommand(line);
                            string command = drain ? "release" : line;
                            if (command == "release" || mouse)
                            {
                                output.WriteLine(command);
                                string response = input.ReadLine();
                                if (response == "mouse-failed") Console.WriteLine(response);
                                else if (response != "ok") throw new IOException();
                            }
                            if (!mouse) Handle(command);
                            if (drain) Console.WriteLine("drained");
                        });
                    }
                }
                return 0;
            }
        }
        catch (Win32Exception error)
        {
            if (error.NativeErrorCode == 1223) Console.WriteLine("cancelled");
            return 1;
        }
        catch (IOException) { return 1; }
        catch (UnauthorizedAccessException) { return 1; }
        catch (TimeoutException) { return 1; }
    }

    private static int RunAdminMouseWorker(string sid, string token, string clientPid)
    {
        Guid identifier;
        uint wantedPid;
        if (!Guid.TryParseExact(token, "N", out identifier) ||
            !UInt32.TryParse(clientPid, NumberStyles.None, CultureInfo.InvariantCulture, out wantedPid) || wantedPid == 0) return 1;
        try
        {
            var owner = new SecurityIdentifier(sid);
            using (var self = Process.GetCurrentProcess())
            using (var account = WindowsIdentity.GetCurrent())
            {
                if (self.SessionId == 0 || !owner.Equals(account.User) ||
                    !new WindowsPrincipal(account).IsInRole(WindowsBuiltInRole.Administrator)) return 1;
                var security = new PipeSecurity();
                security.SetOwner(AdminMouseAdministrators);
                security.SetAccessRuleProtection(true, false);
                security.AddAccessRule(new PipeAccessRule(new SecurityIdentifier(WellKnownSidType.NetworkSid, null),
                    PipeAccessRights.FullControl, AccessControlType.Deny));
                security.AddAccessRule(new PipeAccessRule(AdminMouseAdministrators, PipeAccessRights.FullControl, AccessControlType.Allow));
                security.AddAccessRule(new PipeAccessRule(owner, PipeAccessRights.ReadWrite | PipeAccessRights.Synchronize |
                    PipeAccessRights.ReadPermissions, AccessControlType.Allow));
                using (var pipe = new NamedPipeServerStream(AdminMousePipe + identifier.ToString("N"), PipeDirection.InOut,
                    1, PipeTransmissionMode.Byte, PipeOptions.Asynchronous, 512, 512, security))
                {
                    if (!pipe.WaitForConnectionAsync().Wait(6500)) return 1;
                    var handle = pipe.SafePipeHandle.DangerousGetHandle();
                    uint pid, session;
                    if (!GetNamedPipeClientProcessId(handle, out pid) || pid != wantedPid ||
                        !GetNamedPipeClientSessionId(handle, out session) || session != (uint)self.SessionId) return 1;
                    using (var input = new StreamReader(pipe, Encoding.UTF8, true, 512, true))
                    using (var output = new StreamWriter(pipe, new UTF8Encoding(false), 512, true) { AutoFlush = true })
                    {
                        output.WriteLine("ready");
                        RunInputLoop(input, line =>
                        {
                            if (line != "release" && !IsMouseCommand(line)) throw new IOException();
                            LastSendFailed = false;
                            try { Handle(line); }
                            catch (FormatException) { }
                            catch (OverflowException) { }
                            output.WriteLine(LastSendFailed ? "mouse-failed" : "ok");
                        });
                    }
                }
            }
            return 0;
        }
        catch (ArgumentException) { return 1; }
        catch (UnauthorizedAccessException) { return 1; }
        catch (IOException) { return 1; }
    }
}
