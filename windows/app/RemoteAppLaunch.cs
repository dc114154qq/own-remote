using System;
using System.Collections.Generic;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using Microsoft.Win32.SafeHandles;

internal static class RemoteAppLaunch
{
    private const uint ReadData = 0x80000000;
    private const uint ReadAttributes = 0x80;
    private const uint ShareRead = 1;
    private const uint ShareWrite = 2;
    private const uint OpenExisting = 3;
    private const uint OpenReparsePoint = 0x00200000;
    private const uint BackupSemantics = 0x02000000;
    private const long MaxExecutableBytes = 512L * 1024 * 1024;

    [StructLayout(LayoutKind.Sequential)]
    private struct FileInfoByHandle
    {
        public FileAttributes Attributes;
        public System.Runtime.InteropServices.ComTypes.FILETIME CreationTime;
        public System.Runtime.InteropServices.ComTypes.FILETIME LastAccessTime;
        public System.Runtime.InteropServices.ComTypes.FILETIME LastWriteTime;
        public uint VolumeSerialNumber;
        public uint SizeHigh;
        public uint SizeLow;
        public uint NumberOfLinks;
        public uint FileIndexHigh;
        public uint FileIndexLow;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct StartupInfo
    {
        public int Size;
        public string Reserved;
        public string Desktop;
        public string Title;
        public uint X, Y, XSize, YSize, XCountChars, YCountChars, FillAttribute, Flags;
        public ushort ShowWindow, ReservedBytes;
        public IntPtr ReservedBuffer, StdIn, StdOut, StdErr;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct ProcessInformation
    {
        public IntPtr Process;
        public IntPtr Thread;
        public uint ProcessId;
        public uint ThreadId;
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern SafeFileHandle CreateFileW(string name, uint access, uint share, IntPtr security,
        uint disposition, uint flags, IntPtr template);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetFileInformationByHandle(SafeFileHandle handle, out FileInfoByHandle info);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern uint GetFinalPathNameByHandleW(SafeFileHandle handle, StringBuilder filename, uint size, uint flags);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
    private static extern uint GetDriveTypeW(string root);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool CreateProcessW(string application, StringBuilder commandLine,
        IntPtr processAttributes, IntPtr threadAttributes, bool inheritHandles, uint creationFlags,
        IntPtr environment, string workingDirectory, ref StartupInfo startup, out ProcessInformation process);

    [DllImport("kernel32.dll")]
    private static extern bool CloseHandle(IntPtr handle);

    private static SafeFileHandle OpenOrdinaryPath(string filename, bool directory, bool requireSingleLink = false,
        bool metadataOnly = false, bool holdAgainstWrites = false)
    {
        var handle = CreateFileW(filename, directory || metadataOnly ? ReadAttributes : ReadData,
            directory && !holdAgainstWrites ? ShareRead | ShareWrite : ShareRead, IntPtr.Zero, OpenExisting,
            OpenReparsePoint | (directory ? BackupSemantics : 0), IntPtr.Zero);
        FileInfoByHandle info;
        if (handle.IsInvalid || !GetFileInformationByHandle(handle, out info) ||
            (info.Attributes & (FileAttributes.ReparsePoint | FileAttributes.Device)) != 0 ||
            (requireSingleLink && info.NumberOfLinks != 1) ||
            ((info.Attributes & FileAttributes.Directory) != 0) != directory)
        {
            handle.Dispose();
            throw new IOException();
        }
        return handle;
    }

    internal static int RunFolderProbe()
    {
        var parents = new Stack<SafeFileHandle>();
        try
        {
            var input = Console.ReadLine();
            if (input == null || input.Length < 6 || input.Length > 35000 || input[1] != '|' ||
                (input[0] != 'D' && input[0] != 'F')) return 1;
            var request = input.Split('|');
            if (request.Length != 2 && (input[0] != 'D' || request.Length < 3 || request.Length > 66 || request[2] != "check")) return 1;
            var decoder = new UTF8Encoding(false, true);
            var filename = decoder.GetString(Convert.FromBase64String(request[1]));
            if (filename.Length < 4 || filename.Length > 259 || !Char.IsLetter(filename[0]) || filename[1] != ':' ||
                filename[2] != '\\' || !String.Equals(filename, Path.GetFullPath(filename), StringComparison.OrdinalIgnoreCase)) return 1;
            var root = Path.GetPathRoot(filename);
            if (GetDriveTypeW(root) != 3) return 1;
            var components = filename.Substring(root.Length).Split('\\');
            parents.Push(OpenOrdinaryPath(root, true, holdAgainstWrites: true));
            var parentPath = root;
            for (int index = 0; index < components.Length; index++)
            {
                var component = components[index];
                if (component.Length == 0 || component.EndsWith(" ", StringComparison.Ordinal) ||
                    component.EndsWith(".", StringComparison.Ordinal) || component.IndexOfAny(Path.GetInvalidFileNameChars()) >= 0) return 1;
                parentPath = Path.Combine(parentPath, component);
                var directory = index < components.Length - 1 || input[0] == 'D';
                parents.Push(OpenOrdinaryPath(parentPath, directory, !directory, holdAgainstWrites: true));
            }
            var resolved = new StringBuilder(512);
            var length = GetFinalPathNameByHandleW(parents.Peek(), resolved, (uint)resolved.Capacity, 0);
            if (length == 0 || length >= resolved.Capacity ||
                !String.Equals(resolved.ToString(), @"\\?\" + filename, StringComparison.OrdinalIgnoreCase)) return 1;
            if (request.Length == 2) Console.WriteLine("ready");
            else
            {
                var allowed = new StringBuilder(request.Length - 3);
                for (int index = 3; index < request.Length; index++)
                {
                    var encoded = request[index];
                    bool ordinary = false;
                    try
                    {
                        if (encoded.Length <= 700 && encoded.Length > 2 && (encoded[0] == 'D' || encoded[0] == 'F'))
                        {
                            var name = decoder.GetString(Convert.FromBase64String(encoded.Substring(1)));
                            if (name.Length > 0 && !name.EndsWith(" ", StringComparison.Ordinal) &&
                                !name.EndsWith(".", StringComparison.Ordinal) && name.IndexOfAny(Path.GetInvalidFileNameChars()) < 0)
                            {
                                var child = Path.Combine(filename, name);
                                if (child.Length <= 259)
                                {
                                    using (var handle = OpenOrdinaryPath(child, encoded[0] == 'D', encoded[0] == 'F', true, true))
                                    {
                                        var final = new StringBuilder(512);
                                        var count = GetFinalPathNameByHandleW(handle, final, (uint)final.Capacity, 0);
                                        ordinary = count > 0 && count < final.Capacity &&
                                            String.Equals(final.ToString(), @"\\?\" + child, StringComparison.OrdinalIgnoreCase);
                                    }
                                }
                            }
                        }
                    }
                    catch (Exception) { }
                    allowed.Append(ordinary ? '1' : '0');
                }
                Console.WriteLine("ready|" + allowed.ToString());
            }
            Console.ReadLine();
            return 0;
        }
        catch (Exception)
        {
            return 1;
        }
        finally
        {
            foreach (var parent in parents) parent.Dispose();
        }
    }

    private static void CheckExecutable(FileStream file)
    {
        if (file.Length < 88 || file.Length > MaxExecutableBytes) throw new IOException();
        var reader = new BinaryReader(file, Encoding.UTF8, true);
        if (reader.ReadUInt16() != 0x5A4D) throw new IOException();
        file.Position = 0x3C;
        var header = reader.ReadUInt32();
        if (header < 64 || header > file.Length - 24) throw new IOException();
        file.Position = header;
        if (reader.ReadUInt32() != 0x00004550) throw new IOException();
        file.Position = header + 22;
        var characteristics = reader.ReadUInt16();
        if ((characteristics & 0x0002) == 0 || (characteristics & 0x2000) != 0) throw new IOException();
        file.Position = 0;
    }

    private static bool IsOrdinaryFilename(string filename)
    {
        if (filename.Length < 8 || filename.Length > 259 || filename[1] != ':' || filename[2] != '\\' ||
            !filename.EndsWith(".exe", StringComparison.OrdinalIgnoreCase) ||
            !String.Equals(filename, Path.GetFullPath(filename), StringComparison.OrdinalIgnoreCase)) return false;
        foreach (var part in filename.Substring(3).Split('\\'))
        {
            if (part.Length == 0 || part.EndsWith(" ", StringComparison.Ordinal) ||
                part.EndsWith(".", StringComparison.Ordinal) || part.IndexOfAny(Path.GetInvalidFileNameChars()) >= 0) return false;
        }
        return true;
    }

    internal static int Run()
    {
        var parents = new Stack<SafeFileHandle>();
        try
        {
            var input = Console.ReadLine();
            if (input == null || input.Length > 1536) return 1;
            var filename = new UTF8Encoding(false, true).GetString(Convert.FromBase64String(input));
            if (!IsOrdinaryFilename(filename)) return 1;
            var root = Path.GetPathRoot(filename);
            var driveType = GetDriveTypeW(root);
            if (driveType != 2 && driveType != 3) return 1;

            // Hold each directory against rename while the validated image is opened and started.
            parents.Push(OpenOrdinaryPath(root, true));
            var directory = Path.GetDirectoryName(filename);
            var parentPath = root;
            var components = filename.Substring(root.Length).Split('\\');
            for (int index = 0; index < components.Length - 1; index++)
            {
                parentPath = Path.Combine(parentPath, components[index]);
                parents.Push(OpenOrdinaryPath(parentPath, true));
            }
            using (var image = OpenOrdinaryPath(filename, false))
            using (var file = new FileStream(image, FileAccess.Read))
            using (var sha = SHA256.Create())
            {
                var resolved = new StringBuilder(512);
                var length = GetFinalPathNameByHandleW(image, resolved, (uint)resolved.Capacity, 0);
                if (length == 0 || length >= resolved.Capacity ||
                    !String.Equals(resolved.ToString(), @"\\?\" + filename, StringComparison.OrdinalIgnoreCase)) return 1;
                CheckExecutable(file);
                Console.WriteLine(BitConverter.ToString(sha.ComputeHash(file)).Replace("-", "").ToLowerInvariant());
                if (Console.ReadLine() != "go") return 0;

                // Supplying lpApplicationName bypasses both shell handling and executable search.
                var startup = new StartupInfo { Size = Marshal.SizeOf(typeof(StartupInfo)) };
                ProcessInformation process;
                if (!CreateProcessW(filename, new StringBuilder("\"" + filename + "\""), IntPtr.Zero,
                    IntPtr.Zero, false, 0, IntPtr.Zero, directory, ref startup, out process)) return 1;
                CloseHandle(process.Thread);
                CloseHandle(process.Process);
                return 0;
            }
        }
        catch (Exception)
        {
            return 1;
        }
        finally
        {
            foreach (var parent in parents) parent.Dispose();
        }
    }
}
