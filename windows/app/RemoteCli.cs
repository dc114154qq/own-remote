using System;
using System.Collections.Generic;
using System.IO;
using System.Text;
using System.Text.RegularExpressions;
using System.Web.Script.Serialization;

internal static class RemoteCli
{
    internal static readonly UTF8Encoding Utf8 = new UTF8Encoding(false, true);
    internal const int RequestLimit = 8192;
    internal const int ResponseLimit = 1024 * 1024;
    private const string Usage = "uu-remote-cli [--json] <命令>\n" +
        "  --version\n  echo\n  status\n  device list\n  device status\n" +
        "  device connect DEVICE_ID\n  device disconnect [DEVICE_ID]";
    // Canonical base64url encoding of 32 bytes leaves two unused bits in the last digit.
    private static readonly Regex DeviceId = new Regex(@"\A[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]\z", RegexOptions.CultureInvariant);
    private static readonly JavaScriptSerializer Json = new JavaScriptSerializer { MaxJsonLength = ResponseLimit, RecursionLimit = 24 };

    private static int Main(string[] arguments)
    {
        Console.InputEncoding = Utf8;
        Console.OutputEncoding = Utf8;
        if (arguments.Length == 1 && arguments[0] == "--bridge")
        {
            if (!Console.IsInputRedirected || !Console.IsOutputRedirected)
                return PrintLocal(false, 2, "此参数由客户端内部使用。");
            return RemoteCliBridge.Run();
        }

        List<string> args = new List<string>(arguments);
        bool useJson = args.Remove("--json");
        if (args.Count == 1 && args[0] == "--help") return PrintLocal(useJson, 0, Usage);
        if (args.Count == 1 && args[0] == "--version")
            return PrintLocal(useJson, 0, CliBuildVersion.Value, new { version = CliBuildVersion.Value });

        string device;
        string command = Parse(args, out device);
        if (command == null) return PrintLocal(useJson, 2, "命令或设备 ID 无效。\n" + Usage);

        string request = device == null ? Json.Serialize(new { command = command }) :
            Json.Serialize(new { command = command, deviceId = device });
        string response;
        try
        {
            response = RemoteCliBridge.Request(request);
        }
        catch (Exception error)
        {
            if (!(error is IOException || error is TimeoutException || error is UnauthorizedAccessException ||
                  error is System.ComponentModel.Win32Exception || error is DecoderFallbackException)) throw;
            return PrintLocal(useJson, 3, "无法连接本机 Own Remote 客户端。请先打开同一便携包中的 Own Remote.exe。");
        }

        Dictionary<string, object> result = ReadResult(response);
        if (result == null) return PrintLocal(useJson, 3, "本机客户端返回了无效的命令结果。");
        int code = (int)result["code"];
        if (useJson) (code == 0 ? Console.Out : Console.Error).WriteLine(response);
        else PrintHuman(command, code, result);
        return code;
    }

    private static string Parse(List<string> args, out string device)
    {
        device = null;
        if (args.Count == 1 && (args[0] == "echo" || args[0] == "status")) return args[0];
        if (args.Count < 2 || args.Count > 3 || args[0] != "device") return null;

        string action = args[1];
        if ((action == "list" || action == "status" || action == "disconnect") && args.Count == 2)
            return "device-" + action;
        if ((action == "connect" || action == "disconnect") && args.Count == 3 && DeviceId.IsMatch(args[2]))
        {
            device = args[2];
            return "device-" + action;
        }
        return null;
    }

    private static Dictionary<string, object> ReadResult(string response)
    {
        if (response == null) return null;
        Dictionary<string, object> value;
        try { value = Json.DeserializeObject(response) as Dictionary<string, object>; }
        catch (ArgumentException) { return null; }
        catch (InvalidOperationException) { return null; }
        object success, code, message;
        if (value == null || !value.TryGetValue("success", out success) || !(success is bool) ||
            !value.TryGetValue("code", out code) || !(code is int) || (int)code < 0 || (int)code > 255 ||
            (bool)success != ((int)code == 0) || !value.TryGetValue("message", out message) || !(message is string)) return null;
        return value;
    }

    private static int PrintLocal(bool useJson, int code, string message, object data = null)
    {
        TextWriter output = code == 0 ? Console.Out : Console.Error;
        if (!useJson) output.WriteLine(message);
        else if (data == null) output.WriteLine(Json.Serialize(new { success = code == 0, code = code, message = message }));
        else output.WriteLine(Json.Serialize(new { success = code == 0, code = code, message = message, data = data }));
        return code;
    }

    private static object Value(Dictionary<string, object> row, string key)
    {
        object value;
        return row != null && row.TryGetValue(key, out value) ? value : null;
    }

    private static string Text(Dictionary<string, object> row, string key)
    {
        string text = Value(row, key) as string ?? "";
        StringBuilder output = new StringBuilder(text.Length);
        foreach (char character in text)
        {
            if (!char.IsControl(character) && char.GetUnicodeCategory(character) != System.Globalization.UnicodeCategory.Format)
                output.Append(character);
        }
        return output.ToString();
    }

    private static bool Flag(Dictionary<string, object> row, string key)
    {
        return object.Equals(Value(row, key), true);
    }

    private static void PrintHuman(string command, int code, Dictionary<string, object> result)
    {
        if (code != 0)
        {
            Console.Error.WriteLine(Text(result, "message"));
            return;
        }

        Dictionary<string, object> data = Value(result, "data") as Dictionary<string, object>;
        if (command == "status")
        {
            Console.WriteLine("客户端 {0} | 信令 {1} | {2}", Text(data, "serviceStatus"), Text(data, "networkStatus"),
                Flag(data, "isLoggedIn") ? "已登记" : "未登记");
            return;
        }
        if (command != "device-list" && command != "device-status")
        {
            Console.WriteLine(Text(result, "message"));
            return;
        }

        bool listing = command == "device-list";
        object[] rows = Value(data, listing ? "items" : "connections") as object[];
        if (rows == null || rows.Length == 0)
        {
            Console.WriteLine(Text(result, "message"));
            return;
        }
        foreach (object value in rows)
        {
            Dictionary<string, object> row = value as Dictionary<string, object>;
            if (row == null) continue;
            if (listing) Console.WriteLine("{0}  {1}  {2}  {3}", Text(row, "deviceId"), Text(row, "name"),
                Flag(row, "isOnline") ? "在线" : "离线", Flag(row, "isAuthorized") ? "已授权" : "未授权");
            else Console.WriteLine("{0}  {1}  {2}", Text(row, "deviceId"), Text(row, "connectionState"), Text(row, "lastError"));
        }
    }
}
