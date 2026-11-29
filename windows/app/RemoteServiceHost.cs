using System;
using System.IO;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.ServiceProcess;
using System.Text;
using System.Threading;

namespace UuRemoteServiceHost
{
    public sealed class RemoteService : ServiceBase
    {
        public const string ServiceNameConst = "UuRemoteService";
        public const string PipeNameConst = "uu-remote-sas";
        private CancellationTokenSource _cts;
        private Thread _pipeThread;

        [DllImport("sas.dll", SetLastError = true)]
        private static extern void SendSAS([MarshalAs(UnmanagedType.Bool)] bool asUser);

        public RemoteService()
        {
            ServiceName = ServiceNameConst;
            CanStop = true;
            CanShutdown = true;
        }

        protected override void OnStart(string[] args)
        {
            _cts = new CancellationTokenSource();
            _pipeThread = new Thread(() => PipeLoop(_cts.Token)) { IsBackground = true };
            _pipeThread.Start();
        }

        protected override void OnStop()
        {
            try { if (_cts != null) _cts.Cancel(); } catch { }
            try
            {
                using (var wake = new NamedPipeClientStream(".", PipeNameConst, PipeDirection.InOut))
                {
                    wake.Connect(200);
                }
            }
            catch { }
        }

        private static PipeSecurity BuildPipeSecurity()
        {
            var ps = new PipeSecurity();
            ps.AddAccessRule(new PipeAccessRule(new SecurityIdentifier(WellKnownSidType.LocalSystemSid, null),
                PipeAccessRights.FullControl, AccessControlType.Allow));
            ps.AddAccessRule(new PipeAccessRule(new SecurityIdentifier(WellKnownSidType.BuiltinAdministratorsSid, null),
                PipeAccessRights.ReadWrite, AccessControlType.Allow));
            ps.AddAccessRule(new PipeAccessRule(new SecurityIdentifier(WellKnownSidType.InteractiveSid, null),
                PipeAccessRights.ReadWrite, AccessControlType.Allow));
            return ps;
        }

        private static void PipeLoop(CancellationToken token)
        {
            PipeSecurity security = BuildPipeSecurity();
            while (!token.IsCancellationRequested)
            {
                try
                {
                    using (var server = new NamedPipeServerStream(PipeNameConst, PipeDirection.InOut, 2,
                        PipeTransmissionMode.Message, PipeOptions.Asynchronous, 512, 512, security))
                    {
                        IAsyncResult wait = server.BeginWaitForConnection(null, null);
                        int idx = WaitHandle.WaitAny(new[] { wait.AsyncWaitHandle, token.WaitHandle });
                        if (idx == 1) break;
                        server.EndWaitForConnection(wait);
                        using (var reader = new StreamReader(server, Encoding.UTF8, false, 256, true))
                        using (var writer = new StreamWriter(server, Encoding.UTF8, 256, true))
                        {
                            string cmd = reader.ReadLine();
                            if (cmd == "ping")
                            {
                                writer.WriteLine("ok");
                            }
                            else if (cmd == "cad")
                            {
                                SendSAS(false);
                                writer.WriteLine("ok");
                            }
                            else
                            {
                                writer.WriteLine("err");
                            }
                            writer.Flush();
                        }
                    }
                }
                catch
                {
                    Thread.Sleep(250);
                }
            }
        }

        public static int Main(string[] args)
        {
            if (args.Length == 1 && args[0] == "--send-cad")
            {
                try
                {
                    using (var client = new NamedPipeClientStream(".", PipeNameConst, PipeDirection.InOut))
                    {
                        client.Connect(1500);
                        using (var writer = new StreamWriter(client, Encoding.UTF8, 256, true))
                        using (var reader = new StreamReader(client, Encoding.UTF8, false, 256, true))
                        {
                            writer.WriteLine("cad");
                            writer.Flush();
                            string resp = reader.ReadLine();
                            return resp == "ok" ? 0 : 1;
                        }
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
