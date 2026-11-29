using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

public static class RemoteDiskMount
{
    private const ushort DOKAN_VERSION = 200;
    private const uint DOKAN_OPTION_CURRENT_SESSION = 1u << 4;
    private const uint DOKAN_OPTION_WRITE_PROTECT = 1u << 7;
    private const int VOLUME_SECURITY_DESCRIPTOR_MAX_SIZE = 16384;
    private const int LeaseMs = 6000;

    private const int STATUS_SUCCESS = 0;
    private const int STATUS_UNSUCCESSFUL = unchecked((int)0xC0000001);
    private const int STATUS_NOT_IMPLEMENTED = unchecked((int)0xC0000002);
    private const int STATUS_INVALID_PARAMETER = unchecked((int)0xC000000D);
    private const int STATUS_NO_SUCH_FILE = unchecked((int)0xC000000F);
    private const int STATUS_ACCESS_DENIED = unchecked((int)0xC0000022);
    private const int STATUS_OBJECT_NAME_NOT_FOUND = unchecked((int)0xC0000034);
    private const int STATUS_OBJECT_NAME_COLLISION = unchecked((int)0xC0000035);
    private const int STATUS_MEDIA_WRITE_PROTECTED = unchecked((int)0xC00000A2);
    private const int STATUS_DIRECTORY_NOT_EMPTY = unchecked((int)0xC0000101);
    private const int STATUS_NOT_A_DIRECTORY = unchecked((int)0xC0000103);

    private const uint FILE_ATTRIBUTE_READONLY = 0x00000001u;
    private const uint FILE_ATTRIBUTE_DIRECTORY = 0x00000010u;
    private const uint FILE_ATTRIBUTE_NORMAL = 0x00000080u;
    private const uint FILE_DIRECTORY_FILE = 0x00000001u;
    private const uint FILE_NON_DIRECTORY_FILE = 0x00000040u;

    private const uint FILE_SUPERSEDE = 0u;
    private const uint FILE_OPEN = 1u;
    private const uint FILE_CREATE = 2u;
    private const uint FILE_OPEN_IF = 3u;
    private const uint FILE_OVERWRITE = 4u;
    private const uint FILE_OVERWRITE_IF = 5u;

    private const uint FILE_WRITE_DATA = 0x00000002u;
    private const uint FILE_APPEND_DATA = 0x00000004u;
    private const uint GENERIC_WRITE = 0x40000000u;
    private const uint GENERIC_ALL = 0x10000000u;
    private const uint FILE_CASE_PRESERVED_NAMES = 0x00000002u;
    private const uint FILE_UNICODE_ON_DISK = 0x00000004u;
    private const uint FILE_READ_ONLY_VOLUME = 0x00080000u;

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct DOKAN_OPTIONS
    {
        public ushort Version;
        public byte SingleThread;
        public uint Options;
        public ulong GlobalContext;
        public IntPtr MountPoint;
        public IntPtr UNCName;
        public uint Timeout;
        public uint AllocationUnitSize;
        public uint SectorSize;
        public uint VolumeSecurityDescriptorLength;
        [MarshalAs(UnmanagedType.ByValArray, SizeConst = VOLUME_SECURITY_DESCRIPTOR_MAX_SIZE)]
        public byte[] VolumeSecurityDescriptor;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct DOKAN_FILE_INFO
    {
        public ulong Context;
        public ulong DokanContext;
        public IntPtr DokanOptions;
        public IntPtr ProcessingContext;
        public uint ProcessId;
        public byte IsDirectory;
        public byte DeletePending;
        public byte PagingIo;
        public byte SynchronousIo;
        public byte Nocache;
        public byte WriteToEndOfFile;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct FILETIME
    {
        public uint dwLowDateTime;
        public uint dwHighDateTime;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct BY_HANDLE_FILE_INFORMATION
    {
        public uint dwFileAttributes;
        public FILETIME ftCreationTime;
        public FILETIME ftLastAccessTime;
        public FILETIME ftLastWriteTime;
        public uint dwVolumeSerialNumber;
        public uint nFileSizeHigh;
        public uint nFileSizeLow;
        public uint nNumberOfLinks;
        public uint nFileIndexHigh;
        public uint nFileIndexLow;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct WIN32_FIND_DATAW
    {
        public uint dwFileAttributes;
        public FILETIME ftCreationTime;
        public FILETIME ftLastAccessTime;
        public FILETIME ftLastWriteTime;
        public uint nFileSizeHigh;
        public uint nFileSizeLow;
        public uint dwReserved0;
        public uint dwReserved1;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)]
        public string cFileName;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 14)]
        public string cAlternateFileName;
    }

    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate void DokanInitFn();
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate void DokanShutdownFn();
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate int DokanMainFn(ref DOKAN_OPTIONS options, ref DOKAN_OPERATIONS operations);
    [UnmanagedFunctionPointer(CallingConvention.StdCall, CharSet = CharSet.Unicode)]
    private delegate bool DokanRemoveMountPointFn(string mountPoint);

    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate int FillFindDataFn(ref WIN32_FIND_DATAW findData, ref DOKAN_FILE_INFO info);

    [UnmanagedFunctionPointer(CallingConvention.StdCall, CharSet = CharSet.Unicode)]
    private delegate int ZwCreateFileFn(string fileName, IntPtr securityContext, uint desiredAccess, uint fileAttributes, uint shareAccess, uint createDisposition, uint createOptions, ref DOKAN_FILE_INFO info);
    [UnmanagedFunctionPointer(CallingConvention.StdCall, CharSet = CharSet.Unicode)]
    private delegate void CleanupFn(string fileName, ref DOKAN_FILE_INFO info);
    [UnmanagedFunctionPointer(CallingConvention.StdCall, CharSet = CharSet.Unicode)]
    private delegate void CloseFileFn(string fileName, ref DOKAN_FILE_INFO info);
    [UnmanagedFunctionPointer(CallingConvention.StdCall, CharSet = CharSet.Unicode)]
    private delegate int ReadFileFn(string fileName, IntPtr buffer, uint bufferLength, out uint readLength, long offset, ref DOKAN_FILE_INFO info);
    [UnmanagedFunctionPointer(CallingConvention.StdCall, CharSet = CharSet.Unicode)]
    private delegate int WriteFileFn(string fileName, IntPtr buffer, uint numberOfBytesToWrite, out uint numberOfBytesWritten, long offset, ref DOKAN_FILE_INFO info);
    [UnmanagedFunctionPointer(CallingConvention.StdCall, CharSet = CharSet.Unicode)]
    private delegate int FlushFileBuffersFn(string fileName, ref DOKAN_FILE_INFO info);
    [UnmanagedFunctionPointer(CallingConvention.StdCall, CharSet = CharSet.Unicode)]
    private delegate int GetFileInformationFn(string fileName, ref BY_HANDLE_FILE_INFORMATION buffer, ref DOKAN_FILE_INFO info);
    [UnmanagedFunctionPointer(CallingConvention.StdCall, CharSet = CharSet.Unicode)]
    private delegate int FindFilesFn(string fileName, FillFindDataFn fillFindData, ref DOKAN_FILE_INFO info);
    [UnmanagedFunctionPointer(CallingConvention.StdCall, CharSet = CharSet.Unicode)]
    private delegate int SetFileAttributesFn(string fileName, uint fileAttributes, ref DOKAN_FILE_INFO info);
    [UnmanagedFunctionPointer(CallingConvention.StdCall, CharSet = CharSet.Unicode)]
    private delegate int SetFileTimeFn(string fileName, IntPtr creationTime, IntPtr lastAccessTime, IntPtr lastWriteTime, ref DOKAN_FILE_INFO info);
    [UnmanagedFunctionPointer(CallingConvention.StdCall, CharSet = CharSet.Unicode)]
    private delegate int DeleteFileFn(string fileName, ref DOKAN_FILE_INFO info);
    [UnmanagedFunctionPointer(CallingConvention.StdCall, CharSet = CharSet.Unicode)]
    private delegate int DeleteDirectoryFn(string fileName, ref DOKAN_FILE_INFO info);
    [UnmanagedFunctionPointer(CallingConvention.StdCall, CharSet = CharSet.Unicode)]
    private delegate int MoveFileFn(string fileName, string newFileName, bool replaceIfExisting, ref DOKAN_FILE_INFO info);
    [UnmanagedFunctionPointer(CallingConvention.StdCall, CharSet = CharSet.Unicode)]
    private delegate int SetEndOfFileFn(string fileName, long byteOffset, ref DOKAN_FILE_INFO info);
    [UnmanagedFunctionPointer(CallingConvention.StdCall, CharSet = CharSet.Unicode)]
    private delegate int SetAllocationSizeFn(string fileName, long allocSize, ref DOKAN_FILE_INFO info);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate int GetDiskFreeSpaceFn(out ulong freeBytesAvailable, out ulong totalNumberOfBytes, out ulong totalNumberOfFreeBytes, ref DOKAN_FILE_INFO info);
    [UnmanagedFunctionPointer(CallingConvention.StdCall, CharSet = CharSet.Unicode)]
    private delegate int GetVolumeInformationFn(IntPtr volumeNameBuffer, uint volumeNameSize, out uint volumeSerialNumber, out uint maximumComponentLength, out uint fileSystemFlags, IntPtr fileSystemNameBuffer, uint fileSystemNameSize, ref DOKAN_FILE_INFO info);
    [UnmanagedFunctionPointer(CallingConvention.StdCall, CharSet = CharSet.Unicode)]
    private delegate int MountedFn(string mountPoint, ref DOKAN_FILE_INFO info);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate int UnmountedFn(ref DOKAN_FILE_INFO info);

    [StructLayout(LayoutKind.Sequential)]
    private struct DOKAN_OPERATIONS
    {
        public ZwCreateFileFn ZwCreateFile;
        public CleanupFn Cleanup;
        public CloseFileFn CloseFile;
        public ReadFileFn ReadFile;
        public WriteFileFn WriteFile;
        public FlushFileBuffersFn FlushFileBuffers;
        public GetFileInformationFn GetFileInformation;
        public FindFilesFn FindFiles;
        public IntPtr FindFilesWithPattern;
        public SetFileAttributesFn SetFileAttributes;
        public SetFileTimeFn SetFileTime;
        public DeleteFileFn DeleteFile;
        public DeleteDirectoryFn DeleteDirectory;
        public MoveFileFn MoveFile;
        public SetEndOfFileFn SetEndOfFile;
        public SetAllocationSizeFn SetAllocationSize;
        public IntPtr LockFile;
        public IntPtr UnlockFile;
        public GetDiskFreeSpaceFn GetDiskFreeSpace;
        public GetVolumeInformationFn GetVolumeInformation;
        public MountedFn Mounted;
        public UnmountedFn Unmounted;
        public IntPtr GetFileSecurity;
        public IntPtr SetFileSecurity;
        public IntPtr FindStreams;
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr LoadLibrary(string fileName);

    [DllImport("kernel32.dll", CharSet = CharSet.Ansi, SetLastError = true)]
    private static extern IntPtr GetProcAddress(IntPtr module, string procName);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool FreeLibrary(IntPtr module);

    [DllImport("kernel32.dll")]
    private static extern uint GetLogicalDrives();

    private sealed class PendingRpc
    {
        public readonly ManualResetEventSlim Done = new ManualResetEventSlim(false);
        public string Payload;
    }

    private static readonly object StdoutLock = new object();
    private static readonly ConcurrentDictionary<int, PendingRpc> Pending = new ConcurrentDictionary<int, PendingRpc>();
    private static int _nextRpcId;
    private static long _lastActivity;
    private static int _stopped;
    private static bool _readOnly = true;
    private static string _volumeLabel = "UU Remote Disk";
    private static string _mountPoint = "Z:\\";
    private static DokanRemoveMountPointFn _removeMountPoint;

    private static string FindDokanDll()
    {
        string programFiles = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles);
        string dokanDir = Path.Combine(programFiles, "Dokan");
        if (Directory.Exists(dokanDir))
        {
            string[] subDirs = Directory.GetDirectories(dokanDir, "DokanLibrary-2*");
            Array.Sort(subDirs, StringComparer.OrdinalIgnoreCase);
            for (int i = subDirs.Length - 1; i >= 0; i--)
            {
                string candidate = Path.Combine(subDirs[i], "dokan2.dll");
                if (File.Exists(candidate)) return candidate;
            }
        }
        return "dokan2.dll";
    }

    private static IntPtr LoadDokan(out string resolvedPath)
    {
        resolvedPath = FindDokanDll();
        IntPtr mod = LoadLibrary(resolvedPath);
        if (mod == IntPtr.Zero && resolvedPath != "dokan2.dll")
        {
            resolvedPath = "dokan2.dll";
            mod = LoadLibrary(resolvedPath);
        }
        return mod;
    }

    private static List<string> FreeDriveLetters()
    {
        uint mask = GetLogicalDrives();
        var list = new List<string>();
        for (char c = 'Z'; c >= 'M'; c--)
        {
            int bit = c - 'A';
            if ((mask & (1u << bit)) == 0) list.Add(c.ToString());
        }
        return list;
    }

    internal static int RunProbe()
    {
        string path;
        IntPtr mod = LoadDokan(out path);
        bool ok = mod != IntPtr.Zero &&
            GetProcAddress(mod, "DokanInit") != IntPtr.Zero &&
            GetProcAddress(mod, "DokanMain") != IntPtr.Zero &&
            GetProcAddress(mod, "DokanRemoveMountPoint") != IntPtr.Zero;
        if (mod != IntPtr.Zero) FreeLibrary(mod);
        var letters = FreeDriveLetters();
        var sb = new StringBuilder();
        sb.Append("{\"available\":").Append(ok ? "true" : "false").Append(",\"freeLetters\":[");
        for (int i = 0; i < letters.Count; i++)
        {
            if (i > 0) sb.Append(',');
            sb.Append('"').Append(letters[i]).Append('"');
        }
        sb.Append("]}");
        Console.WriteLine(sb.ToString());
        Console.Out.Flush();
        return 0;
    }

    private static string EscapeJson(string s)
    {
        if (string.IsNullOrEmpty(s)) return "";
        var sb = new StringBuilder(s.Length + 8);
        foreach (char c in s)
        {
            switch (c)
            {
                case '\\': sb.Append("\\\\"); break;
                case '"': sb.Append("\\\""); break;
                case '\n': sb.Append("\\n"); break;
                case '\r': sb.Append("\\r"); break;
                case '\t': sb.Append("\\t"); break;
                default:
                    if (c < 0x20) sb.Append("\\u").Append(((int)c).ToString("x4", CultureInfo.InvariantCulture));
                    else sb.Append(c);
                    break;
            }
        }
        return sb.ToString();
    }

    private static string RpcCall(string op, string paramsJson)
    {
        if (Interlocked.CompareExchange(ref _stopped, 0, 0) != 0) return null;
        int id = Interlocked.Increment(ref _nextRpcId);
        var pending = new PendingRpc();
        Pending[id] = pending;
        try
        {
            lock (StdoutLock)
            {
                Console.WriteLine("req|" + id.ToString(CultureInfo.InvariantCulture) + "|{\"op\":\"" + op + "\",\"params\":" + paramsJson + "}");
                Console.Out.Flush();
            }
            if (!pending.Done.Wait(5000)) return null;
            return pending.Payload;
        }
        finally
        {
            PendingRpc ignored;
            Pending.TryRemove(id, out ignored);
            pending.Done.Dispose();
        }
    }

    private static int MapError(string json)
    {
        if (string.IsNullOrEmpty(json)) return STATUS_UNSUCCESSFUL;
        string err = ExtractString(json, "error");
        if (string.IsNullOrEmpty(err)) return STATUS_SUCCESS;
        switch (err)
        {
            case "ENOENT": return STATUS_OBJECT_NAME_NOT_FOUND;
            case "EEXIST": return STATUS_OBJECT_NAME_COLLISION;
            case "EACCES":
            case "EPERM": return STATUS_ACCESS_DENIED;
            case "EROFS": return STATUS_MEDIA_WRITE_PROTECTED;
            case "ENOTEMPTY": return STATUS_DIRECTORY_NOT_EMPTY;
            case "ENOTDIR": return STATUS_NOT_A_DIRECTORY;
            case "EINVAL": return STATUS_INVALID_PARAMETER;
            default: return STATUS_UNSUCCESSFUL;
        }
    }

    private static string ExtractString(string json, string key)
    {
        string needle = "\"" + key + "\":\"";
        int idx = json.IndexOf(needle, StringComparison.Ordinal);
        if (idx < 0) return null;
        int start = idx + needle.Length;
        var sb = new StringBuilder();
        for (int i = start; i < json.Length; i++)
        {
            char c = json[i];
            if (c == '\\' && i + 1 < json.Length)
            {
                char n = json[++i];
                if (n == '"' || n == '\\' || n == '/') sb.Append(n);
                else if (n == 'n') sb.Append('\n');
                else if (n == 'r') sb.Append('\r');
                else if (n == 't') sb.Append('\t');
                else if (n == 'u' && i + 4 < json.Length)
                {
                    int code;
                    if (int.TryParse(json.Substring(i + 1, 4), NumberStyles.HexNumber, CultureInfo.InvariantCulture, out code))
                    {
                        sb.Append((char)code);
                        i += 4;
                    }
                }
            }
            else if (c == '"') return sb.ToString();
            else sb.Append(c);
        }
        return null;
    }

    private static long ExtractLong(string json, string key, long fallback)
    {
        string needle = "\"" + key + "\":";
        int idx = json.IndexOf(needle, StringComparison.Ordinal);
        if (idx < 0) return fallback;
        int start = idx + needle.Length;
        int end = start;
        while (end < json.Length && (json[end] == '-' || (json[end] >= '0' && json[end] <= '9'))) end++;
        long val;
        return long.TryParse(json.Substring(start, end - start), NumberStyles.Integer, CultureInfo.InvariantCulture, out val) ? val : fallback;
    }

    private static bool ExtractBool(string json, string key, bool fallback)
    {
        string needle = "\"" + key + "\":";
        int idx = json.IndexOf(needle, StringComparison.Ordinal);
        if (idx < 0) return fallback;
        int start = idx + needle.Length;
        if (start + 4 <= json.Length && json.Substring(start, 4) == "true") return true;
        if (start + 5 <= json.Length && json.Substring(start, 5) == "false") return false;
        return fallback;
    }

    private static FILETIME UnixMsToFileTime(long ms)
    {
        if (ms <= 0) ms = 1700000000000L;
        long ft = (ms * 10000L) + 116444736000000000L;
        return new FILETIME { dwLowDateTime = (uint)(ft & 0xFFFFFFFFL), dwHighDateTime = (uint)((ft >> 32) & 0xFFFFFFFFL) };
    }

    private static long FileTimePtrToUnixMs(IntPtr ptr)
    {
        if (ptr == IntPtr.Zero) return 0;
        FILETIME ft = (FILETIME)Marshal.PtrToStructure(ptr, typeof(FILETIME));
        long val = ((long)ft.dwHighDateTime << 32) | ft.dwLowDateTime;
        if (val <= 116444736000000000L) return 0;
        return (val - 116444736000000000L) / 10000L;
    }

    private static int OnZwCreateFile(string fileName, IntPtr securityContext, uint desiredAccess, uint fileAttributes,
        uint shareAccess, uint createDisposition, uint createOptions, ref DOKAN_FILE_INFO info)
    {
        bool wantDir = (createOptions & FILE_DIRECTORY_FILE) != 0;
        bool wantNonDir = (createOptions & FILE_NON_DIRECTORY_FILE) != 0;
        bool wantWrite = (desiredAccess & (FILE_WRITE_DATA | FILE_APPEND_DATA | GENERIC_WRITE | GENERIC_ALL)) != 0 ||
            createDisposition == FILE_CREATE || createDisposition == FILE_SUPERSEDE ||
            createDisposition == FILE_OVERWRITE || createDisposition == FILE_OVERWRITE_IF;
        if (wantWrite && _readOnly) return STATUS_MEDIA_WRITE_PROTECTED;
        bool create = createDisposition == FILE_CREATE || createDisposition == FILE_OPEN_IF ||
            createDisposition == FILE_OVERWRITE_IF || createDisposition == FILE_SUPERSEDE;
        bool truncate = createDisposition == FILE_OVERWRITE || createDisposition == FILE_OVERWRITE_IF || createDisposition == FILE_SUPERSEDE;
        bool exclusive = createDisposition == FILE_CREATE;
        string p = "{\"path\":\"" + EscapeJson(fileName) + "\",\"write\":" + (wantWrite ? "true" : "false") +
            ",\"create\":" + (create ? "true" : "false") + ",\"truncate\":" + (truncate ? "true" : "false") +
            ",\"exclusive\":" + (exclusive ? "true" : "false") + ",\"isDir\":" + (wantDir ? "true" : "false") + "}";
        string resp = RpcCall("open", p);
        int st = MapError(resp);
        if (st != STATUS_SUCCESS) return st;
        bool isDir = ExtractBool(resp, "isDir", false);
        bool existed = ExtractBool(resp, "existed", true);
        long handle = ExtractLong(resp, "handle", 0);
        if (wantDir && !isDir)
        {
            if (handle > 0) RpcCall("close", "{\"handle\":" + handle.ToString(CultureInfo.InvariantCulture) + "}");
            return STATUS_NOT_A_DIRECTORY;
        }
        if (wantNonDir && isDir)
        {
            if (handle > 0) RpcCall("close", "{\"handle\":" + handle.ToString(CultureInfo.InvariantCulture) + "}");
            return STATUS_ACCESS_DENIED;
        }
        info.Context = (ulong)handle;
        info.IsDirectory = isDir ? (byte)1 : (byte)0;
        if (existed && (createDisposition == FILE_OPEN_IF || createDisposition == FILE_OVERWRITE_IF || createDisposition == FILE_SUPERSEDE))
            return STATUS_OBJECT_NAME_COLLISION;
        return STATUS_SUCCESS;
    }

    private static void OnCleanup(string fileName, ref DOKAN_FILE_INFO info)
    {
        if (info.Context != 0)
        {
            RpcCall("close", "{\"handle\":" + info.Context.ToString(CultureInfo.InvariantCulture) + "}");
            info.Context = 0;
        }
        if (info.DeletePending != 0 && !_readOnly)
        {
            RpcCall(info.IsDirectory != 0 ? "rmdir" : "unlink", "{\"path\":\"" + EscapeJson(fileName) + "\"}");
        }
    }

    private static void OnCloseFile(string fileName, ref DOKAN_FILE_INFO info)
    {
        if (info.Context != 0)
        {
            RpcCall("close", "{\"handle\":" + info.Context.ToString(CultureInfo.InvariantCulture) + "}");
            info.Context = 0;
        }
    }

    private static int OnReadFile(string fileName, IntPtr buffer, uint bufferLength, out uint readLength, long offset, ref DOKAN_FILE_INFO info)
    {
        readLength = 0;
        if (info.Context == 0) return STATUS_INVALID_PARAMETER;
        uint total = 0;
        while (total < bufferLength)
        {
            uint chunk = Math.Min(bufferLength - total, 49152u);
            string resp = RpcCall("read", "{\"handle\":" + info.Context.ToString(CultureInfo.InvariantCulture) +
                ",\"offset\":" + (offset + total).ToString(CultureInfo.InvariantCulture) +
                ",\"length\":" + chunk.ToString(CultureInfo.InvariantCulture) + "}");
            int st = MapError(resp);
            if (st != STATUS_SUCCESS) return st;
            string b64 = ExtractString(resp, "dataB64");
            if (string.IsNullOrEmpty(b64)) break;
            byte[] bytes = Convert.FromBase64String(b64);
            if (bytes.Length == 0) break;
            int copy = (int)Math.Min((uint)bytes.Length, bufferLength - total);
            Marshal.Copy(bytes, 0, IntPtr.Add(buffer, (int)total), copy);
            total += (uint)copy;
            if (bytes.Length < chunk) break;
        }
        readLength = total;
        return STATUS_SUCCESS;
    }

    private static int OnWriteFile(string fileName, IntPtr buffer, uint numberOfBytesToWrite, out uint numberOfBytesWritten, long offset, ref DOKAN_FILE_INFO info)
    {
        numberOfBytesWritten = 0;
        if (_readOnly) return STATUS_MEDIA_WRITE_PROTECTED;
        if (info.Context == 0) return STATUS_INVALID_PARAMETER;
        uint total = 0;
        while (total < numberOfBytesToWrite)
        {
            int chunk = (int)Math.Min(numberOfBytesToWrite - total, 49152u);
            byte[] slice = new byte[chunk];
            Marshal.Copy(IntPtr.Add(buffer, (int)total), slice, 0, chunk);
            string resp = RpcCall("write", "{\"handle\":" + info.Context.ToString(CultureInfo.InvariantCulture) +
                ",\"offset\":" + (offset + total).ToString(CultureInfo.InvariantCulture) +
                ",\"dataB64\":\"" + Convert.ToBase64String(slice) + "\"}");
            int st = MapError(resp);
            if (st != STATUS_SUCCESS) return st;
            uint written = (uint)Math.Max(0, ExtractLong(resp, "written", chunk));
            total += written;
            if (written < chunk) break;
        }
        numberOfBytesWritten = total;
        return STATUS_SUCCESS;
    }

    private static int OnFlushFileBuffers(string fileName, ref DOKAN_FILE_INFO info)
    {
        if (info.Context == 0) return STATUS_SUCCESS;
        RpcCall("flush", "{\"handle\":" + info.Context.ToString(CultureInfo.InvariantCulture) + "}");
        return STATUS_SUCCESS;
    }

    private static int OnGetFileInformation(string fileName, ref BY_HANDLE_FILE_INFORMATION buffer, ref DOKAN_FILE_INFO info)
    {
        string resp = RpcCall("stat", "{\"path\":\"" + EscapeJson(fileName) + "\"}");
        int st = MapError(resp);
        if (st != STATUS_SUCCESS) return st;
        bool isDir = ExtractBool(resp, "isDir", false);
        bool ro = _readOnly || ExtractBool(resp, "readonly", false);
        long size = ExtractLong(resp, "size", 0);
        buffer.dwFileAttributes = (isDir ? FILE_ATTRIBUTE_DIRECTORY : FILE_ATTRIBUTE_NORMAL) | (ro ? FILE_ATTRIBUTE_READONLY : 0u);
        buffer.ftCreationTime = UnixMsToFileTime(ExtractLong(resp, "ctimeMs", 0));
        buffer.ftLastAccessTime = UnixMsToFileTime(ExtractLong(resp, "atimeMs", 0));
        buffer.ftLastWriteTime = UnixMsToFileTime(ExtractLong(resp, "mtimeMs", 0));
        buffer.dwVolumeSerialNumber = 0x55555244u;
        buffer.nFileSizeHigh = (uint)((ulong)size >> 32);
        buffer.nFileSizeLow = (uint)((ulong)size & 0xFFFFFFFFu);
        buffer.nNumberOfLinks = 1;
        return STATUS_SUCCESS;
    }

    private static int OnFindFiles(string fileName, FillFindDataFn fillFindData, ref DOKAN_FILE_INFO info)
    {
        string resp = RpcCall("readdir", "{\"path\":\"" + EscapeJson(fileName) + "\"}");
        int st = MapError(resp);
        if (st != STATUS_SUCCESS) return st;
        int start = resp.IndexOf("\"entries\":[", StringComparison.Ordinal);
        if (start < 0) return STATUS_SUCCESS;
        int pos = start + 11;
        while (pos < resp.Length)
        {
            int objStart = resp.IndexOf('{', pos);
            if (objStart < 0) break;
            int depth = 0;
            bool inStr = false;
            int objEnd = -1;
            for (int i = objStart; i < resp.Length; i++)
            {
                char c = resp[i];
                if (inStr)
                {
                    if (c == '\\') { i++; continue; }
                    if (c == '"') inStr = false;
                }
                else
                {
                    if (c == '"') inStr = true;
                    else if (c == '{') depth++;
                    else if (c == '}') { depth--; if (depth == 0) { objEnd = i; break; } }
                }
            }
            if (objEnd < 0) break;
            string item = resp.Substring(objStart, objEnd - objStart + 1);
            pos = objEnd + 1;
            string name = ExtractString(item, "name");
            if (string.IsNullOrEmpty(name) || name.Length > 255) continue;
            bool isDir = ExtractBool(item, "isDir", false);
            bool ro = _readOnly || ExtractBool(item, "readonly", false);
            long size = ExtractLong(item, "size", 0);
            var fd = new WIN32_FIND_DATAW
            {
                dwFileAttributes = (isDir ? FILE_ATTRIBUTE_DIRECTORY : FILE_ATTRIBUTE_NORMAL) | (ro ? FILE_ATTRIBUTE_READONLY : 0u),
                ftCreationTime = UnixMsToFileTime(ExtractLong(item, "ctimeMs", 0)),
                ftLastAccessTime = UnixMsToFileTime(ExtractLong(item, "atimeMs", 0)),
                ftLastWriteTime = UnixMsToFileTime(ExtractLong(item, "mtimeMs", 0)),
                nFileSizeHigh = (uint)((ulong)size >> 32),
                nFileSizeLow = (uint)((ulong)size & 0xFFFFFFFFu),
                cFileName = name,
                cAlternateFileName = ""
            };
            fillFindData(ref fd, ref info);
        }
        return STATUS_SUCCESS;
    }

    private static int OnSetFileAttributes(string fileName, uint fileAttributes, ref DOKAN_FILE_INFO info)
    {
        return _readOnly ? STATUS_MEDIA_WRITE_PROTECTED : STATUS_SUCCESS;
    }

    private static int OnSetFileTime(string fileName, IntPtr creationTime, IntPtr lastAccessTime, IntPtr lastWriteTime, ref DOKAN_FILE_INFO info)
    {
        if (_readOnly) return STATUS_MEDIA_WRITE_PROTECTED;
        long atime = FileTimePtrToUnixMs(lastAccessTime);
        long mtime = FileTimePtrToUnixMs(lastWriteTime);
        if (atime == 0 && mtime == 0) return STATUS_SUCCESS;
        string resp = RpcCall("utimes", "{\"path\":\"" + EscapeJson(fileName) + "\",\"atimeMs\":" +
            (atime > 0 ? atime : mtime).ToString(CultureInfo.InvariantCulture) + ",\"mtimeMs\":" +
            (mtime > 0 ? mtime : atime).ToString(CultureInfo.InvariantCulture) + "}");
        return MapError(resp);
    }

    private static int OnDeleteFile(string fileName, ref DOKAN_FILE_INFO info)
    {
        return _readOnly ? STATUS_MEDIA_WRITE_PROTECTED : STATUS_SUCCESS;
    }

    private static int OnDeleteDirectory(string fileName, ref DOKAN_FILE_INFO info)
    {
        if (_readOnly) return STATUS_MEDIA_WRITE_PROTECTED;
        string resp = RpcCall("readdir", "{\"path\":\"" + EscapeJson(fileName) + "\"}");
        int st = MapError(resp);
        if (st != STATUS_SUCCESS) return st;
        if (resp.IndexOf("\"name\":\"", StringComparison.Ordinal) >= 0) return STATUS_DIRECTORY_NOT_EMPTY;
        return STATUS_SUCCESS;
    }

    private static int OnMoveFile(string fileName, string newFileName, bool replaceIfExisting, ref DOKAN_FILE_INFO info)
    {
        if (_readOnly) return STATUS_MEDIA_WRITE_PROTECTED;
        if (info.Context != 0)
        {
            RpcCall("close", "{\"handle\":" + info.Context.ToString(CultureInfo.InvariantCulture) + "}");
            info.Context = 0;
        }
        string resp = RpcCall("rename", "{\"from\":\"" + EscapeJson(fileName) + "\",\"to\":\"" + EscapeJson(newFileName) +
            "\",\"replace\":" + (replaceIfExisting ? "true" : "false") + "}");
        return MapError(resp);
    }

    private static int OnSetEndOfFile(string fileName, long byteOffset, ref DOKAN_FILE_INFO info)
    {
        if (_readOnly) return STATUS_MEDIA_WRITE_PROTECTED;
        if (info.Context == 0) return STATUS_INVALID_PARAMETER;
        string resp = RpcCall("truncate", "{\"handle\":" + info.Context.ToString(CultureInfo.InvariantCulture) +
            ",\"size\":" + Math.Max(0L, byteOffset).ToString(CultureInfo.InvariantCulture) + "}");
        return MapError(resp);
    }

    private static int OnSetAllocationSize(string fileName, long allocSize, ref DOKAN_FILE_INFO info)
    {
        return _readOnly ? STATUS_MEDIA_WRITE_PROTECTED : STATUS_SUCCESS;
    }

    private static int OnGetDiskFreeSpace(out ulong freeBytesAvailable, out ulong totalNumberOfBytes, out ulong totalNumberOfFreeBytes, ref DOKAN_FILE_INFO info)
    {
        string resp = RpcCall("statfs", "{}");
        long total = ExtractLong(resp ?? "", "totalBytes", 64L * 1024 * 1024 * 1024);
        long free = ExtractLong(resp ?? "", "freeBytes", 32L * 1024 * 1024 * 1024);
        totalNumberOfBytes = (ulong)Math.Max(0L, total);
        freeBytesAvailable = (ulong)Math.Max(0L, free);
        totalNumberOfFreeBytes = freeBytesAvailable;
        return STATUS_SUCCESS;
    }

    private static void WriteWideString(IntPtr dest, uint maxChars, string value)
    {
        if (dest == IntPtr.Zero || maxChars == 0) return;
        string clipped = value.Length >= (int)maxChars ? value.Substring(0, (int)maxChars - 1) : value;
        char[] chars = new char[clipped.Length + 1];
        clipped.CopyTo(0, chars, 0, clipped.Length);
        chars[clipped.Length] = '\0';
        Marshal.Copy(chars, 0, dest, chars.Length);
    }

    private static int OnGetVolumeInformation(IntPtr volumeNameBuffer, uint volumeNameSize, out uint volumeSerialNumber,
        out uint maximumComponentLength, out uint fileSystemFlags, IntPtr fileSystemNameBuffer, uint fileSystemNameSize, ref DOKAN_FILE_INFO info)
    {
        WriteWideString(volumeNameBuffer, volumeNameSize, _volumeLabel);
        WriteWideString(fileSystemNameBuffer, fileSystemNameSize, "UUFS");
        volumeSerialNumber = 0x55555244u;
        maximumComponentLength = 255u;
        fileSystemFlags = FILE_CASE_PRESERVED_NAMES | FILE_UNICODE_ON_DISK | (_readOnly ? FILE_READ_ONLY_VOLUME : 0u);
        return STATUS_SUCCESS;
    }

    private static int OnMounted(string mountPoint, ref DOKAN_FILE_INFO info)
    {
        lock (StdoutLock)
        {
            Console.WriteLine("mounted|" + (mountPoint ?? _mountPoint));
            Console.Out.Flush();
        }
        return STATUS_SUCCESS;
    }

    private static int OnUnmounted(ref DOKAN_FILE_INFO info)
    {
        lock (StdoutLock)
        {
            Console.WriteLine("unmounted");
            Console.Out.Flush();
        }
        return STATUS_SUCCESS;
    }

    private static void TriggerUnmount()
    {
        if (Interlocked.Exchange(ref _stopped, 1) != 0) return;
        foreach (var kv in Pending) kv.Value.Done.Set();
        try { if (_removeMountPoint != null) _removeMountPoint(_mountPoint); } catch { }
    }

    internal static int RunMount(string[] args)
    {
        if (!Console.IsInputRedirected || !Console.IsOutputRedirected || args.Length < 4) return 1;
        string letter = args[1].Trim().ToUpperInvariant();
        if (letter.Length != 1 || letter[0] < 'D' || letter[0] > 'Z') return 1;
        _mountPoint = letter + ":\\";
        _readOnly = args[2] != "rw";
        try { _volumeLabel = Encoding.UTF8.GetString(Convert.FromBase64String(args[3])).Trim(); } catch { _volumeLabel = "UU Remote Disk"; }
        if (string.IsNullOrEmpty(_volumeLabel)) _volumeLabel = "UU Remote Disk";
        if (_volumeLabel.Length > 31) _volumeLabel = _volumeLabel.Substring(0, 31);

        string dllPath;
        IntPtr mod = LoadDokan(out dllPath);
        if (mod == IntPtr.Zero)
        {
            Console.WriteLine("unavailable");
            Console.Out.Flush();
            return 1;
        }
        IntPtr pInit = GetProcAddress(mod, "DokanInit");
        IntPtr pShutdown = GetProcAddress(mod, "DokanShutdown");
        IntPtr pMain = GetProcAddress(mod, "DokanMain");
        IntPtr pRemove = GetProcAddress(mod, "DokanRemoveMountPoint");
        if (pInit == IntPtr.Zero || pShutdown == IntPtr.Zero || pMain == IntPtr.Zero || pRemove == IntPtr.Zero)
        {
            FreeLibrary(mod);
            Console.WriteLine("unavailable");
            Console.Out.Flush();
            return 1;
        }

        var dokanInit = (DokanInitFn)Marshal.GetDelegateForFunctionPointer(pInit, typeof(DokanInitFn));
        var dokanShutdown = (DokanShutdownFn)Marshal.GetDelegateForFunctionPointer(pShutdown, typeof(DokanShutdownFn));
        var dokanMain = (DokanMainFn)Marshal.GetDelegateForFunctionPointer(pMain, typeof(DokanMainFn));
        _removeMountPoint = (DokanRemoveMountPointFn)Marshal.GetDelegateForFunctionPointer(pRemove, typeof(DokanRemoveMountPointFn));

        Interlocked.Exchange(ref _lastActivity, Stopwatch.GetTimestamp());

        Thread stdinThread = new Thread(() =>
        {
            try
            {
                string line;
                while ((line = Console.ReadLine()) != null)
                {
                    Interlocked.Exchange(ref _lastActivity, Stopwatch.GetTimestamp());
                    if (line == "keep") continue;
                    if (line == "unmount" || line == "stop")
                    {
                        TriggerUnmount();
                        break;
                    }
                    if (line.StartsWith("resp|", StringComparison.Ordinal))
                    {
                        int sep = line.IndexOf('|', 5);
                        int id;
                        if (sep > 5 && int.TryParse(line.Substring(5, sep - 5), NumberStyles.Integer, CultureInfo.InvariantCulture, out id))
                        {
                            PendingRpc item;
                            if (Pending.TryGetValue(id, out item))
                            {
                                item.Payload = line.Substring(sep + 1);
                                item.Done.Set();
                            }
                        }
                    }
                }
            }
            catch { }
            finally { TriggerUnmount(); }
        }) { IsBackground = true };
        stdinThread.Start();

        Thread watchdog = new Thread(() =>
        {
            while (Interlocked.CompareExchange(ref _stopped, 0, 0) == 0)
            {
                long elapsedMs = (Stopwatch.GetTimestamp() - Interlocked.Read(ref _lastActivity)) * 1000 / Stopwatch.Frequency;
                if (elapsedMs > LeaseMs)
                {
                    TriggerUnmount();
                    break;
                }
                Thread.Sleep(300);
            }
        }) { IsBackground = true };
        watchdog.Start();

        IntPtr mountPtr = Marshal.StringToHGlobalUni(_mountPoint);
        try
        {
            dokanInit();
            var opts = new DOKAN_OPTIONS
            {
                Version = DOKAN_VERSION,
                SingleThread = 1,
                Options = DOKAN_OPTION_CURRENT_SESSION | (_readOnly ? DOKAN_OPTION_WRITE_PROTECT : 0u),
                GlobalContext = 0,
                MountPoint = mountPtr,
                UNCName = IntPtr.Zero,
                Timeout = 15000,
                AllocationUnitSize = 4096,
                SectorSize = 4096,
                VolumeSecurityDescriptorLength = 0,
                VolumeSecurityDescriptor = new byte[VOLUME_SECURITY_DESCRIPTOR_MAX_SIZE]
            };
            var ops = new DOKAN_OPERATIONS
            {
                ZwCreateFile = OnZwCreateFile,
                Cleanup = OnCleanup,
                CloseFile = OnCloseFile,
                ReadFile = OnReadFile,
                WriteFile = OnWriteFile,
                FlushFileBuffers = OnFlushFileBuffers,
                GetFileInformation = OnGetFileInformation,
                FindFiles = OnFindFiles,
                SetFileAttributes = OnSetFileAttributes,
                SetFileTime = OnSetFileTime,
                DeleteFile = OnDeleteFile,
                DeleteDirectory = OnDeleteDirectory,
                MoveFile = OnMoveFile,
                SetEndOfFile = OnSetEndOfFile,
                SetAllocationSize = OnSetAllocationSize,
                GetDiskFreeSpace = OnGetDiskFreeSpace,
                GetVolumeInformation = OnGetVolumeInformation,
                Mounted = OnMounted,
                Unmounted = OnUnmounted
            };
            int status = dokanMain(ref opts, ref ops);
            dokanShutdown();
            GC.KeepAlive(ops);
            return status == 0 ? 0 : 1;
        }
        finally
        {
            TriggerUnmount();
            Marshal.FreeHGlobal(mountPtr);
            FreeLibrary(mod);
        }
    }
}
