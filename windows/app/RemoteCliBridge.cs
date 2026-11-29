using System;
using System.Collections.Concurrent;
using System.ComponentModel;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Threading;
using Microsoft.Win32.SafeHandles;

internal static class RemoteCliBridge
{
    private const int Duplex = 0x00000003;
    private const int FirstInstance = 0x00080000;
    private const int Overlapped = 0x40000000;
    private const int RejectRemoteClients = 0x00000008;
    private const int ConnectTimeout = 2500;
    private const int RequestTimeout = 4000;
    private const int ParentTimeout = 10000;
    private const int ResponseTimeout = 14000;

    [StructLayout(LayoutKind.Sequential)]
    private struct SecurityAttributes
    {
        internal int Length;
        internal IntPtr Descriptor;
        internal int InheritHandle;
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true, ExactSpelling = true)]
    private static extern SafePipeHandle CreateNamedPipeW(string name, int openMode, int pipeMode, int maxInstances,
        int outBuffer, int inBuffer, int defaultTimeout, ref SecurityAttributes attributes);

    [DllImport("kernel32.dll", SetLastError = true, ExactSpelling = true)]
    private static extern bool CancelIoEx(SafePipeHandle handle, IntPtr operation);

    private static SecurityIdentifier CurrentSid()
    {
        using (WindowsIdentity identity = WindowsIdentity.GetCurrent()) return identity.User;
    }

    private static string PipeName(SecurityIdentifier sid)
    {
        string installation = Path.GetFullPath(AppDomain.CurrentDomain.BaseDirectory).TrimEnd('\\', '/').ToUpperInvariant();
        using (SHA256 hash = SHA256.Create())
        {
            byte[] bytes = hash.ComputeHash(RemoteCli.Utf8.GetBytes(sid.Value + "\n" + installation));
            StringBuilder name = new StringBuilder("uu-remote-cli-v1-");
            foreach (byte value in bytes) name.Append(value.ToString("x2", CultureInfo.InvariantCulture));
            return name.ToString();
        }
    }

    private static NamedPipeServerStream OpenServer(SecurityIdentifier sid)
    {
        PipeSecurity security = new PipeSecurity();
        security.SetOwner(sid);
        security.SetAccessRuleProtection(true, false);
        security.AddAccessRule(new PipeAccessRule(sid, PipeAccessRights.FullControl, AccessControlType.Allow));
        byte[] descriptor = security.GetSecurityDescriptorBinaryForm();
        GCHandle pinned = GCHandle.Alloc(descriptor, GCHandleType.Pinned);
        try
        {
            SecurityAttributes attributes = new SecurityAttributes
            {
                Length = Marshal.SizeOf(typeof(SecurityAttributes)),
                Descriptor = pinned.AddrOfPinnedObject()
            };
            SafePipeHandle handle = CreateNamedPipeW(@"\\.\pipe\" + PipeName(sid), Duplex | FirstInstance | Overlapped,
                RejectRemoteClients, 1, 16384, RemoteCli.RequestLimit + 1, 0, ref attributes);
            if (handle.IsInvalid)
            {
                int error = Marshal.GetLastWin32Error();
                handle.Dispose();
                throw new Win32Exception(error);
            }
            try { return new NamedPipeServerStream(PipeDirection.InOut, true, false, handle); }
            catch { handle.Dispose(); throw; }
        }
        finally { pinned.Free(); }
    }

    internal static string Request(string request)
    {
        SecurityIdentifier sid = CurrentSid();
        using (NamedPipeClientStream pipe = new NamedPipeClientStream(".", PipeName(sid), PipeDirection.InOut,
            PipeOptions.Asynchronous, TokenImpersonationLevel.Identification))
        {
            pipe.Connect(ConnectTimeout);
            if (!sid.Equals(pipe.GetAccessControl().GetOwner(typeof(SecurityIdentifier))))
                throw new UnauthorizedAccessException("Unexpected command bridge owner.");
            WriteLine(pipe, request, RemoteCli.RequestLimit, RequestTimeout, null);
            return new LineReader(pipe).Read(RemoteCli.ResponseLimit, ResponseTimeout, null);
        }
    }

    internal static int Run()
    {
        try
        {
            SecurityIdentifier sid = CurrentSid();
            using (NamedPipeServerStream server = OpenServer(sid))
            using (ParentChannel parent = new ParentChannel())
            {
                // The background reader detects parent closure even between two client connections.
                Console.Out.NewLine = "\n";
                Console.Out.WriteLine("ready");
                Console.Out.Flush();
                while (!parent.Closed.WaitOne(0))
                {
                    IAsyncResult connection = server.BeginWaitForConnection(null, null);
                    Await(connection, Timeout.Infinite, parent.Closed);
                    server.EndWaitForConnection(connection);
                    try { ServeClient(server, sid, parent); }
                    finally { server.Disconnect(); }
                }
            }
            return 0;
        }
        catch (OperationCanceledException) { return 0; }
        catch (Exception error)
        {
            Console.Error.WriteLine("Command bridge: " + error.GetType().Name);
            return 3;
        }
    }

    private static void ServeClient(NamedPipeServerStream pipe, SecurityIdentifier sid, ParentChannel parent)
    {
        try
        {
            string request = new LineReader(pipe).Read(RemoteCli.RequestLimit, RequestTimeout, parent.Closed);
            if (request == null || !VerifyClient(pipe, sid)) return;
            string response = parent.Call(request);
            WriteLine(pipe, response, RemoteCli.ResponseLimit, RequestTimeout, parent.Closed);
            // DisconnectNamedPipe discards unread output. Let the client close after it reads the response.
            byte[] extra = new byte[1];
            ReadPipe(pipe, extra, RequestTimeout, parent.Closed);
        }
        catch (IOException) { }
        catch (TimeoutException) { }
        catch (UnauthorizedAccessException) { }
        catch (System.Security.SecurityException) { }
        catch (DecoderFallbackException) { }
    }

    private static bool VerifyClient(NamedPipeServerStream pipe, SecurityIdentifier sid)
    {
        bool verified = false;
        pipe.RunAsClient(delegate
        {
            using (WindowsIdentity identity = WindowsIdentity.GetCurrent(true))
                verified = identity != null && sid.Equals(identity.User);
        });
        return verified;
    }

    private static void WriteLine(PipeStream stream, string line, int limit, int timeout, WaitHandle cancel)
    {
        if (line == null || line.IndexOf('\n') >= 0 || line.IndexOf('\r') >= 0 || RemoteCli.Utf8.GetByteCount(line) > limit)
            throw new IOException("Invalid command frame.");
        byte[] frame = RemoteCli.Utf8.GetBytes(line + "\n");
        IAsyncResult operation = stream.BeginWrite(frame, 0, frame.Length, null, null);
        try { Await(operation, timeout, cancel); }
        catch (Exception error)
        {
            if (!(error is TimeoutException || error is OperationCanceledException)) throw;
            CancelIoEx(stream.SafePipeHandle, IntPtr.Zero);
            try { stream.EndWrite(operation); } catch (IOException) { }
            catch (OperationCanceledException) { }
            throw;
        }
        stream.EndWrite(operation);
    }

    private static int ReadPipe(PipeStream stream, byte[] buffer, int timeout, WaitHandle cancel)
    {
        IAsyncResult operation = stream.BeginRead(buffer, 0, buffer.Length, null, null);
        try { Await(operation, timeout, cancel); }
        catch (Exception error)
        {
            if (!(error is TimeoutException || error is OperationCanceledException)) throw;
            CancelIoEx(stream.SafePipeHandle, IntPtr.Zero);
            try { stream.EndRead(operation); } catch (IOException) { }
            catch (OperationCanceledException) { }
            throw;
        }
        return stream.EndRead(operation);
    }

    private static void Await(IAsyncResult operation, int timeout, WaitHandle cancel)
    {
        WaitHandle completed = operation.AsyncWaitHandle;
        if (cancel == null)
        {
            if (!completed.WaitOne(timeout)) throw new TimeoutException();
            return;
        }
        int outcome = WaitHandle.WaitAny(new WaitHandle[] { cancel, completed }, timeout);
        if (outcome == 0) throw new OperationCanceledException();
        if (outcome == WaitHandle.WaitTimeout) throw new TimeoutException();
    }

    private sealed class LineReader
    {
        private readonly Stream source;
        private readonly byte[] buffer = new byte[4096];
        private int first;
        private int end;

        internal LineReader(Stream source) { this.source = source; }

        internal string Read(int limit, int timeout, WaitHandle cancel)
        {
            Stopwatch elapsed = timeout == Timeout.Infinite ? null : Stopwatch.StartNew();
            using (MemoryStream line = new MemoryStream())
            {
                while (true)
                {
                    if (first == end)
                    {
                        first = 0;
                        if (elapsed == null) end = source.Read(buffer, 0, buffer.Length);
                        else
                        {
                            long remaining = timeout - elapsed.ElapsedMilliseconds;
                            if (remaining <= 0) throw new TimeoutException();
                            end = ReadPipe((PipeStream)source, buffer, (int)remaining, cancel);
                        }
                        if (end == 0)
                        {
                            if (line.Length != 0) throw new IOException("Truncated command frame.");
                            return null;
                        }
                    }
                    int newline = Array.IndexOf(buffer, (byte)'\n', first, end - first);
                    int stop = newline >= 0 ? newline : end;
                    if (line.Length + stop - first > limit) throw new IOException("Command frame is too large.");
                    line.Write(buffer, first, stop - first);
                    first = newline >= 0 ? newline + 1 : end;
                    if (newline >= 0)
                    {
                        byte[] bytes = line.GetBuffer();
                        int length = (int)line.Length;
                        if (length > 0 && bytes[length - 1] == '\r') length--;
                        if (Array.IndexOf(bytes, (byte)'\r', 0, length) >= 0) throw new IOException("Invalid command line ending.");
                        return RemoteCli.Utf8.GetString(bytes, 0, length);
                    }
                }
            }
        }
    }

    private sealed class ParentChannel : IDisposable
    {
        private readonly BlockingCollection<string> replies = new BlockingCollection<string>(1);
        private readonly CancellationTokenSource closed = new CancellationTokenSource();
        private readonly Thread reader;

        internal WaitHandle Closed { get { return closed.Token.WaitHandle; } }

        internal ParentChannel()
        {
            reader = new Thread(Read) { IsBackground = true };
            reader.Start();
        }

        private void Read()
        {
            try
            {
                LineReader input = new LineReader(Console.OpenStandardInput());
                string response;
                while ((response = input.Read(RemoteCli.ResponseLimit, Timeout.Infinite, null)) != null)
                    if (!replies.TryAdd(response)) return;
            }
            catch (IOException) { }
            catch (DecoderFallbackException) { }
            finally { closed.Cancel(); }
        }

        internal string Call(string request)
        {
            Console.Out.WriteLine(request);
            Console.Out.Flush();
            string value;
            if (!replies.TryTake(out value, ParentTimeout, closed.Token))
                throw new InvalidOperationException("Command bridge parent timed out.");
            return value;
        }

        public void Dispose()
        {
            if (reader.Join(0))
            {
                replies.Dispose();
                closed.Dispose();
            }
        }
    }
}
