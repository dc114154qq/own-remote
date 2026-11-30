using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using Microsoft.Win32;

namespace UuRemoteServiceHost
{
    internal sealed class WindowsSignIn : IDisposable
    {
        internal const string Settings = @"SYSTEM\CurrentControlSet\Services\UuRemoteService\Parameters";
        internal const string Pending = "PendingWindowsSignIn";
        private const string PublicKey = "SignInPublicKey";
        private const int MaxPassword = 256;
        internal const int CiphertextSize = 384;
        private readonly RSACryptoServiceProvider _rsa;
        private long _windowExpires;

        internal static bool BootHostingConfigured()
        {
            using (var key = Registry.LocalMachine.OpenSubKey(Settings))
                return key != null && Equals(key.GetValue("BootSignIn"), 1);
        }

        internal static bool SaveBootProfile()
        {
            string path;
            using (var key = Registry.LocalMachine.OpenSubKey(Settings))
            {
                if (key == null || !Equals(key.GetValue("BootSignIn"), 1)) return false;
                path = key.GetValue("BootProfile") as string;
            }
            if (String.IsNullOrEmpty(path) || !Path.IsPathRooted(path)) return false;
            const int maxProfile = 1024 * 1024;
            using (var data = new MemoryStream())
            using (var input = Console.OpenStandardInput())
            {
                var buffer = new byte[4096];
                try
                {
                    int read;
                    while ((read = input.Read(buffer, 0, buffer.Length)) != 0)
                    {
                        if (data.Length + read > maxProfile) return false;
                        data.Write(buffer, 0, read);
                    }
                    if (data.Length == 0) { File.Delete(path); return true; }
                    byte[] plain = data.ToArray();
                    string next = path + ".new";
                    try
                    {
                        byte[] encrypted = ProtectedData.Protect(plain, null, DataProtectionScope.LocalMachine);
                        using (var file = new FileStream(next, FileMode.Create, FileAccess.Write, FileShare.None))
                        {
                            file.Write(encrypted, 0, encrypted.Length);
                            file.Flush(true);
                        }
                        if (File.Exists(path)) File.Replace(next, path, null);
                        else File.Move(next, path);
                        return true;
                    }
                    finally
                    {
                        Array.Clear(plain, 0, plain.Length);
                        if (File.Exists(next)) File.Delete(next);
                    }
                }
                finally
                {
                    Array.Clear(buffer, 0, buffer.Length);
                    Array.Clear(data.GetBuffer(), 0, (int)data.Length);
                }
            }
        }

        [DllImport("wtsapi32.dll", CharSet = CharSet.Unicode)]
        private static extern bool WTSQuerySessionInformation(IntPtr server, uint session, int infoClass,
            out IntPtr buffer, out uint bytes);

        [DllImport("wtsapi32.dll")]
        private static extern void WTSFreeMemory(IntPtr buffer);

        internal static bool IsLocked(uint session)
        {
            IntPtr buffer;
            uint bytes;
            // WTSInfoEx, x64 WTSINFOEXW followed by WTSINFOEX_LEVEL1_W.
            if (session == 0 || session == UInt32.MaxValue ||
                !WTSQuerySessionInformation(IntPtr.Zero, session, 25, out buffer, out bytes)) return false;
            try
            {
                return bytes >= 20 && Marshal.ReadInt32(buffer) == 1 &&
                    unchecked((uint)Marshal.ReadInt32(buffer, 8)) == session &&
                    Marshal.ReadInt32(buffer, 16) == 0;
            }
            finally { WTSFreeMemory(buffer); }
        }

        internal static bool CanStartBeforeLogon(uint session)
        {
            if (!BootHostingConfigured()) return false;
            IntPtr buffer;
            uint bytes;
            // WTSUserName. Winlogon has an active console before an interactive user is present.
            if (session == 0 || session == UInt32.MaxValue ||
                !WTSQuerySessionInformation(IntPtr.Zero, session, 5, out buffer, out bytes)) return false;
            try { return bytes >= 2 && Marshal.ReadInt16(buffer) == 0; }
            finally { WTSFreeMemory(buffer); }
        }

        internal static WindowsSignIn Start()
        {
            using (var key = Registry.LocalMachine.OpenSubKey(Settings, true))
            {
                if (key == null || !Equals(key.GetValue("WindowsSignIn"), 1)) return null;
                key.DeleteValue(Pending, false);
                var signer = new WindowsSignIn();
                try
                {
                    key.SetValue(PublicKey, signer._rsa.ExportCspBlob(false), RegistryValueKind.Binary);
                    return signer;
                }
                catch { signer.Dispose(); throw; }
            }
        }

        private WindowsSignIn()
        {
            _rsa = new RSACryptoServiceProvider(3072, new CspParameters { Flags = CspProviderFlags.CreateEphemeralKey });
        }

        internal static byte[] SealInput()
        {
            var raw = new byte[MaxPassword + 1];
            var plain = new byte[8 + MaxPassword];
            try
            {
                int total = 0;
                using (var input = Console.OpenStandardInput())
                {
                    while (total < raw.Length)
                    {
                        int read = input.Read(raw, total, raw.Length - total);
                        if (read == 0) break;
                        total += read;
                    }
                }
                if (total == 0 || total > MaxPassword || total % 2 != 0) return null;
                object encoded;
                using (var key = Registry.LocalMachine.OpenSubKey(Settings))
                    encoded = key == null ? null : key.GetValue(PublicKey);
                var publicKey = encoded as byte[];
                if (publicKey == null || publicKey.Length > 1024) return null;
                Buffer.BlockCopy(BitConverter.GetBytes(DateTime.UtcNow.AddSeconds(5).ToFileTimeUtc()), 0, plain, 0, 8);
                Buffer.BlockCopy(raw, 0, plain, 8, total);
                var sized = new byte[8 + total];
                try
                {
                    Buffer.BlockCopy(plain, 0, sized, 0, sized.Length);
                    using (var rsa = new RSACryptoServiceProvider(new CspParameters { Flags = CspProviderFlags.CreateEphemeralKey }))
                    {
                        rsa.ImportCspBlob(publicKey);
                        if (!rsa.PublicOnly || rsa.KeySize != 3072) return null;
                        return rsa.Encrypt(sized, true);
                    }
                }
                finally { Array.Clear(sized, 0, sized.Length); }
            }
            finally { Array.Clear(raw, 0, raw.Length); Array.Clear(plain, 0, plain.Length); }
        }

        internal bool Submit(uint session, byte[] ciphertext, bool beforeLogon)
        {
            Func<uint, bool> permitted = beforeLogon ? (Func<uint, bool>)CanStartBeforeLogon : IsLocked;
            if (ciphertext == null || ciphertext.Length != CiphertextSize || !permitted(session)) return false;
            long now = DateTime.UtcNow.ToFileTimeUtc();
            if (now < _windowExpires) return false;
            byte[] plain = null;
            byte[] password = null;
            try
            {
                plain = _rsa.Decrypt(ciphertext, true);
                if (plain.Length <= 8 || plain.Length > 8 + MaxPassword || plain.Length % 2 != 0) return false;
                long expires = BitConverter.ToInt64(plain, 0);
                if (expires < now || expires - now > TimeSpan.TicksPerSecond * 6) return false;
                password = new byte[plain.Length - 8];
                Buffer.BlockCopy(plain, 8, password, 0, password.Length);
                for (int index = 0; index < password.Length; index += 2)
                    if (password[index] == 0 && password[index + 1] == 0) return false;
                var protectedPassword = ProtectedData.Protect(password, null, DataProtectionScope.CurrentUser);
                var request = new byte[12 + protectedPassword.Length];
                long deadline = now + TimeSpan.TicksPerSecond * 12;
                Buffer.BlockCopy(BitConverter.GetBytes(deadline), 0, request, 0, 8);
                Buffer.BlockCopy(BitConverter.GetBytes(session), 0, request, 8, 4);
                Buffer.BlockCopy(protectedPassword, 0, request, 12, protectedPassword.Length);
                using (var key = Registry.LocalMachine.OpenSubKey(Settings, true))
                {
                    if (key == null || !Equals(key.GetValue("WindowsSignIn"), 1) || !permitted(session)) return false;
                    key.SetValue(Pending, request, RegistryValueKind.Binary);
                }
                _windowExpires = deadline;
                return true;
            }
            catch (CryptographicException) { return false; }
            finally
            {
                if (plain != null) Array.Clear(plain, 0, plain.Length);
                if (password != null) Array.Clear(password, 0, password.Length);
            }
        }

        internal static void ClearPending()
        {
            using (var key = Registry.LocalMachine.OpenSubKey(Settings, true))
                if (key != null) key.DeleteValue(Pending, false);
        }

        public void Dispose()
        {
            _rsa.Dispose();
            using (var key = Registry.LocalMachine.OpenSubKey(Settings, true))
            {
                if (key == null) return;
                key.DeleteValue(PublicKey, false);
                key.DeleteValue(Pending, false);
            }
        }
    }
}
