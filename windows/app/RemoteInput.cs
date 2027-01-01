using System;
using System.Collections.Generic;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Text;

internal static partial class RemoteInput
{
    private const uint InputMouse = 0;
    private const uint InputKeyboard = 1;
    private const uint KeyUp = 0x0002;
    private const uint KeyUnicode = 0x0004;
    private const uint KeyExtended = 0x0001;
    private const uint MouseMove = 0x0001;
    private const uint MouseAbsolute = 0x8000;
    private const uint MouseVirtualDesk = 0x4000;
    private const uint MouseWheel = 0x0800;
    private const uint MouseHWheel = 0x1000;
    private const uint TouchFeedbackDefault = 0x00000001;
    private const uint PointerInputTouch = 2;
    private const uint PointerFlagInRange = 0x00000002;
    private const uint PointerFlagInContact = 0x00000004;
    private const uint PointerFlagCanceled = 0x00008000;
    private const uint PointerFlagDown = 0x00010000;
    private const uint PointerFlagUpdate = 0x00020000;
    private const uint PointerFlagUp = 0x00040000;
    private const uint TouchMaskContactArea = 0x00000001;
    private const uint TouchMaskOrientation = 0x00000002;
    private const uint TouchMaskPressure = 0x00000004;

    [StructLayout(LayoutKind.Sequential)]
    private struct Rect
    {
        public int Left;
        public int Top;
        public int Right;
        public int Bottom;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct PointerInfo
    {
        public uint PointerType;
        public uint PointerId;
        public uint FrameId;
        public uint PointerFlags;
        public IntPtr SourceDevice;
        public IntPtr HwndTarget;
        public Point PtPixelLocation;
        public Point PtHimetricLocation;
        public Point PtPixelLocationRaw;
        public Point PtHimetricLocationRaw;
        public uint DwTime;
        public uint HistoryCount;
        public int InputData;
        public uint DwKeyStates;
        public ulong PerformanceCount;
        public int ButtonChangeType;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct PointerTouchInfo
    {
        public PointerInfo PointerInfo;
        public uint TouchFlags;
        public uint TouchMask;
        public Rect RcContact;
        public Rect RcContactRaw;
        public uint Orientation;
        public uint Pressure;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct MouseInput
    {
        public int X;
        public int Y;
        public uint Data;
        public uint Flags;
        public uint Time;
        public IntPtr ExtraInfo;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct KeyboardInput
    {
        public ushort VirtualKey;
        public ushort Scan;
        public uint Flags;
        public uint Time;
        public IntPtr ExtraInfo;
    }

    [StructLayout(LayoutKind.Explicit)]
    private struct InputData
    {
        [FieldOffset(0)] public MouseInput Mouse;
        [FieldOffset(0)] public KeyboardInput Keyboard;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct Input
    {
        public uint Type;
        public InputData Data;
    }

    [DllImport("user32.dll", SetLastError = true)]
    private static extern uint SendInput(uint count, Input[] inputs, int size);

    [DllImport("user32.dll")]
    private static extern int GetSystemMetrics(int index);

    [DllImport("user32.dll")]
    private static extern bool SetProcessDpiAwarenessContext(IntPtr context);

    [DllImport("user32.dll")]
    private static extern bool SetProcessDPIAware();

    [DllImport("user32.dll")]
    private static extern short GetAsyncKeyState(int virtualKey);

    [StructLayout(LayoutKind.Sequential)]
    private struct Point
    {
        public int X;
        public int Y;
    }

    [DllImport("user32.dll")]
    private static extern bool GetCursorPos(out Point point);

    [DllImport("user32.dll")]
    private static extern bool SetCursorPos(int x, int y);

    [DllImport("user32.dll")]
    private static extern bool GetWindowDisplayAffinity(IntPtr window, out uint affinity);

    [DllImport("user32.dll")]
    private static extern bool LockWorkStation();

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool InitializeTouchInjection(uint maxCount, uint dwMode);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool InjectTouchInput(uint count, PointerTouchInfo[] contacts);

    [DllImport("dwmapi.dll")]
    private static extern int DwmFlush();

    private static readonly HashSet<ushort> PressedKeys = new HashSet<ushort>();
    private static readonly HashSet<int> PressedButtons = new HashSet<int>();
    private static readonly Dictionary<uint, Point> ActiveTouches = new Dictionary<uint, Point>();
    private static bool TouchInitialized;
    private static bool TouchUnavailable;
    private static readonly Dictionary<string, ushort> SpecialKeys = new Dictionary<string, ushort>(StringComparer.Ordinal)
    {
        { "Backspace", 0x08 }, { "Tab", 0x09 }, { "Enter", 0x0D }, { "NumpadEnter", 0x10D },
        { "Pause", 0x13 }, { "CapsLock", 0x14 }, { "Escape", 0x1B }, { "Space", 0x20 },
        { "PageUp", 0x121 }, { "PageDown", 0x122 }, { "End", 0x123 }, { "Home", 0x124 },
        { "ArrowLeft", 0x125 }, { "ArrowUp", 0x126 }, { "ArrowRight", 0x127 }, { "ArrowDown", 0x128 },
        { "PrintScreen", 0x12C }, { "Insert", 0x12D }, { "Delete", 0x12E },
        { "MetaLeft", 0x15B }, { "MetaRight", 0x15C }, { "ContextMenu", 0x15D }, { "NumLock", 0x190 },
        { "ScrollLock", 0x91 }, { "ShiftLeft", 0xA0 }, { "ShiftRight", 0xA1 },
        { "ControlLeft", 0xA2 }, { "ControlRight", 0x1A3 }, { "AltLeft", 0xA4 }, { "AltRight", 0x1A5 },
        { "Semicolon", 0xBA }, { "Equal", 0xBB }, { "Comma", 0xBC }, { "Minus", 0xBD },
        { "Period", 0xBE }, { "Slash", 0xBF }, { "Backquote", 0xC0 }, { "BracketLeft", 0xDB },
        { "Backslash", 0xDC }, { "BracketRight", 0xDD }, { "Quote", 0xDE }, { "IntlBackslash", 0xE2 },
        { "NumpadMultiply", 0x6A }, { "NumpadAdd", 0x6B }, { "NumpadSubtract", 0x6D },
        { "NumpadDecimal", 0x6E }, { "NumpadDivide", 0x16F }
    };

    private static ushort MapKey(string code)
    {
        ushort key;
        int number;
        if (SpecialKeys.TryGetValue(code, out key)) return key;
        if (code.Length == 4 && code.StartsWith("Key", StringComparison.Ordinal) && code[3] >= 'A' && code[3] <= 'Z')
            return code[3];
        if (code.Length == 6 && code.StartsWith("Digit", StringComparison.Ordinal) && code[5] >= '0' && code[5] <= '9')
            return code[5];
        if (code.Length == 7 && code.StartsWith("Numpad", StringComparison.Ordinal) && code[6] >= '0' && code[6] <= '9')
            return (ushort)(0x60 + code[6] - '0');
        if (code.Length >= 2 && code.Length <= 3 && code[0] == 'F' &&
            Int32.TryParse(code.Substring(1), out number) && number >= 1 && number <= 24)
            return (ushort)(0x6F + number);
        return 0;
    }

    private static bool LastSendFailed;

    private static bool Send(params Input[] inputs)
    {
#if REMOTE_INPUT_TEST
        bool sent = RecordInputs(inputs) == inputs.Length;
#else
        bool sent = SendInput((uint)inputs.Length, inputs, Marshal.SizeOf(typeof(Input))) == inputs.Length;
#endif
        LastSendFailed |= !sent;
        return sent;
    }

    private static bool KeyHeld(ushort key)
    {
        if (PressedKeys.Contains(key)) return true;
#if REMOTE_INPUT_TEST
        return false;
#else
        return (GetAsyncKeyState(key & 0xFF) & 0x8000) != 0;
#endif
    }

    private static int ModifierGroup(ushort key)
    {
        switch (key & 0xFF)
        {
            case 0xA0: case 0xA1: return 1; // Shift
            case 0xA2: case 0xA3: return 2; // Control
            case 0xA4: case 0xA5: return 4; // Alt
            case 0x5B: case 0x5C: return 8; // Windows
            default: return 0;
        }
    }

    private static bool IsSecureAttentionShortcut(ushort pressed, int modifiers)
    {
        bool delete = (pressed & 0xFF) == 0x2E || KeyHeld(0x12E);
        bool control = (modifiers & 2) != 0 || KeyHeld(0xA2) || KeyHeld(0x1A3);
        bool alt = (modifiers & 4) != 0 || KeyHeld(0xA4) || KeyHeld(0x1A5);
        return delete && control && alt;
    }

    private static void SendChord(string[] cells)
    {
        if (cells.Length < 2 || cells.Length > 5) return;
        int last = cells.Length - 1;
        ushort primary = MapKey(cells[last]);
        if (primary == 0 || (last > 1 && ModifierGroup(primary) != 0) || KeyHeld(primary)) return;

        var pressed = new List<ushort>(last);
        int modifiers = ModifierGroup(primary);
        for (int index = 1; index < last; index++)
        {
            ushort modifier = MapKey(cells[index]);
            int group = ModifierGroup(modifier);
            if (group == 0 || (modifiers & group) != 0) return;
            modifiers |= group;
            // Do not release keys already held by the local or remote user.
            if (!KeyHeld(modifier)) pressed.Add(modifier);
        }
        if (IsSecureAttentionShortcut(primary, modifiers)) return;
        pressed.Add(primary);

        var inputs = new Input[pressed.Count * 2];
        for (int index = 0; index < pressed.Count; index++)
        {
            inputs[index] = Key(pressed[index], false);
            inputs[inputs.Length - index - 1] = Key(pressed[index], true);
        }
        if (!Send(inputs))
        {
            // SendInput may report a partial dispatch. Release only the keys in this chord.
            for (int index = pressed.Count - 1; index >= 0; index--) Send(Key(pressed[index], true));
        }
    }

    private static Input Mouse(uint flags, int x = 0, int y = 0, int data = 0)
    {
        Input input = new Input();
        input.Type = InputMouse;
        input.Data.Mouse.X = x;
        input.Data.Mouse.Y = y;
        input.Data.Mouse.Flags = flags;
        input.Data.Mouse.Data = unchecked((uint)data);
        return input;
    }

    private static Input Key(ushort value, bool up, bool unicode = false)
    {
        Input input = new Input();
        input.Type = InputKeyboard;
        if (unicode)
        {
            input.Data.Keyboard.Scan = value;
            input.Data.Keyboard.Flags = KeyUnicode;
        }
        else
        {
            input.Data.Keyboard.VirtualKey = (ushort)(value & 0xFF);
            if ((value & 0x100) != 0) input.Data.Keyboard.Flags = KeyExtended;
        }
        if (up) input.Data.Keyboard.Flags |= KeyUp;
        return input;
    }

    private static int SystemMetric(int index)
    {
#if REMOTE_INPUT_TEST
        switch (index)
        {
            case 76: return -1920;
            case 77: return -200;
            case 78: return 3840;
            case 79: return 1280;
            default: throw new ArgumentOutOfRangeException("index");
        }
#else
        return GetSystemMetrics(index);
#endif
    }

    private static bool CursorPosition(out Point position)
    {
#if REMOTE_INPUT_TEST
        position = TestCursor;
        return true;
#else
        return GetCursorPos(out position);
#endif
    }

    private static Input? MoveTo(int x, int y)
    {
        int left = SystemMetric(76);
        int top = SystemMetric(77);
        int width = SystemMetric(78);
        int height = SystemMetric(79);
        if (width < 1 || height < 1 || x < left - 16 || y < top - 16 || x >= left + width + 16 || y >= top + height + 16) return null;
        if (x < left) x = left;
        else if (x >= left + width) x = left + width - 1;
        if (y < top) y = top;
        else if (y >= top + height) y = top + height - 1;
        int maxX = Math.Max(1, width - 1);
        int maxY = Math.Max(1, height - 1);
        int absoluteX = (int)((((long)x - left) * 65535 + maxX / 2) / maxX);
        int absoluteY = (int)((((long)y - top) * 65535 + maxY / 2) / maxY);
        return Mouse(MouseMove | MouseAbsolute | MouseVirtualDesk, absoluteX, absoluteY);
    }

    private static void MoveTrackpad(string[] cells)
    {
        if (cells.Length != 7) return;
        int dx = Value(cells[1]);
        int dy = Value(cells[2]);
        if ((dx == 0 && dy == 0) || Math.Abs((long)dx) > 2000 || Math.Abs((long)dy) > 2000) return;
        int left = Value(cells[3]);
        int top = Value(cells[4]);
        int width = Value(cells[5]);
        int height = Value(cells[6]);
        long lastX = (long)left + width - 1;
        long lastY = (long)top + height - 1;
        if (width < 1 || height < 1 || lastX > Int32.MaxValue || lastY > Int32.MaxValue) return;
        Point cursor;
        if (!CursorPosition(out cursor)) return;
        int x = (int)Math.Max(left, Math.Min(lastX, (long)cursor.X + dx));
        int y = (int)Math.Max(top, Math.Min(lastY, (long)cursor.Y + dy));
        if (x == cursor.X && y == cursor.Y) return;
#if REMOTE_INPUT_TEST
        TestCursor = new Point { X = x, Y = y };
        Console.WriteLine("CURSOR:{0}:{1}", x, y);
#else
        SetCursorPos(x, y);
#endif
    }

    private static Input Button(int button, bool down)
    {
        uint flag = button == 0 ? 0x0002u : button == 1 ? 0x0020u : 0x0008u;
        return Mouse(down ? flag : flag << 1);
    }

    private static bool EnsureTouchInjection()
    {
#if REMOTE_INPUT_TEST
        return true;
#else
        if (TouchInitialized) return true;
        if (TouchUnavailable) return false;
        try
        {
            TouchInitialized = InitializeTouchInjection(10, TouchFeedbackDefault);
            if (!TouchInitialized) TouchUnavailable = true;
            return TouchInitialized;
        }
        catch (EntryPointNotFoundException)
        {
            TouchUnavailable = true;
            return false;
        }
#endif
    }

    private static bool ClampVirtualDesktopPoint(int x, int y, out Point clamped)
    {
        clamped = new Point();
        int left = SystemMetric(76);
        int top = SystemMetric(77);
        int width = SystemMetric(78);
        int height = SystemMetric(79);
        if (width < 1 || height < 1 || x < left - 16 || y < top - 16 || x >= left + width + 16 || y >= top + height + 16) return false;
        if (x < left) x = left;
        else if (x >= left + width) x = left + width - 1;
        if (y < top) y = top;
        else if (y >= top + height) y = top + height - 1;
        clamped.X = x;
        clamped.Y = y;
        return true;
    }

    private static PointerTouchInfo MakeTouchContact(uint id, Point pt, uint flags)
    {
        PointerTouchInfo info = new PointerTouchInfo();
        info.PointerInfo.PointerType = PointerInputTouch;
        info.PointerInfo.PointerId = id;
        info.PointerInfo.PointerFlags = flags;
        info.PointerInfo.PtPixelLocation = pt;
        info.PointerInfo.PtPixelLocationRaw = pt;
        info.TouchMask = TouchMaskContactArea | TouchMaskOrientation | TouchMaskPressure;
        info.Orientation = 90;
        info.Pressure = 32000;
        info.RcContact.Left = pt.X - 2;
        info.RcContact.Top = pt.Y - 2;
        info.RcContact.Right = pt.X + 2;
        info.RcContact.Bottom = pt.Y + 2;
        info.RcContactRaw = info.RcContact;
        return info;
    }

    private static bool DispatchTouchFrame(List<PointerTouchInfo> contacts, List<string> testRecords)
    {
        if (contacts.Count == 0) return true;
#if REMOTE_INPUT_TEST
        Console.WriteLine("TOUCH:" + String.Join(";", testRecords.ToArray()));
        return true;
#else
        return InjectTouchInput((uint)contacts.Count, contacts.ToArray());
#endif
    }

    private static void HandleTouch(string[] cells)
    {
        if (cells.Length != 2 || String.IsNullOrEmpty(cells[1])) return;
        if (!EnsureTouchInjection()) return;
        string[] rawContacts = cells[1].Split(';');
        if (rawContacts.Length < 1 || rawContacts.Length > 10) return;

        var incomingOrder = new List<uint>(rawContacts.Length);
        var incomingPhase = new Dictionary<uint, char>();
        var incomingPos = new Dictionary<uint, Point>();
        for (int i = 0; i < rawContacts.Length; i++)
        {
            string[] fields = rawContacts[i].Split(':');
            if (fields.Length != 4 || fields[1].Length != 1) return;
            int idVal = Value(fields[0]);
            if (idVal < 0 || idVal > 9) return;
            uint id = (uint)idVal;
            char phase = fields[1][0];
            if (phase != 'd' && phase != 'm' && phase != 'u' && phase != 'c') return;
            if (incomingPhase.ContainsKey(id)) return;
            Point pt;
            if (!ClampVirtualDesktopPoint(Value(fields[2]), Value(fields[3]), out pt)) return;
            incomingOrder.Add(id);
            incomingPhase[id] = phase;
            incomingPos[id] = pt;
        }

        var contacts = new List<PointerTouchInfo>();
        var testRecords = new List<string>();
        var nextActive = new Dictionary<uint, Point>(ActiveTouches);

        for (int i = 0; i < incomingOrder.Count; i++)
        {
            uint id = incomingOrder[i];
            char phase = incomingPhase[id];
            Point pt = incomingPos[id];
            bool wasActive = ActiveTouches.ContainsKey(id);
            if (phase == 'd')
            {
                if (wasActive)
                {
                    contacts.Add(MakeTouchContact(id, pt, PointerFlagUpdate | PointerFlagInRange | PointerFlagInContact));
                    testRecords.Add(String.Format(CultureInfo.InvariantCulture, "{0}:m:{1}:{2}", id, pt.X, pt.Y));
                }
                else
                {
                    contacts.Add(MakeTouchContact(id, pt, PointerFlagDown | PointerFlagInRange | PointerFlagInContact));
                    testRecords.Add(String.Format(CultureInfo.InvariantCulture, "{0}:d:{1}:{2}", id, pt.X, pt.Y));
                }
                nextActive[id] = pt;
            }
            else if (phase == 'm')
            {
                if (wasActive)
                {
                    contacts.Add(MakeTouchContact(id, pt, PointerFlagUpdate | PointerFlagInRange | PointerFlagInContact));
                    testRecords.Add(String.Format(CultureInfo.InvariantCulture, "{0}:m:{1}:{2}", id, pt.X, pt.Y));
                }
                else
                {
                    contacts.Add(MakeTouchContact(id, pt, PointerFlagDown | PointerFlagInRange | PointerFlagInContact));
                    testRecords.Add(String.Format(CultureInfo.InvariantCulture, "{0}:d:{1}:{2}", id, pt.X, pt.Y));
                }
                nextActive[id] = pt;
            }
            else if (phase == 'u')
            {
                if (!wasActive) continue;
                contacts.Add(MakeTouchContact(id, pt, PointerFlagUp));
                testRecords.Add(String.Format(CultureInfo.InvariantCulture, "{0}:u:{1}:{2}", id, pt.X, pt.Y));
                nextActive.Remove(id);
            }
            else if (phase == 'c')
            {
                if (!wasActive) continue;
                contacts.Add(MakeTouchContact(id, pt, PointerFlagUp | PointerFlagCanceled));
                testRecords.Add(String.Format(CultureInfo.InvariantCulture, "{0}:c:{1}:{2}", id, pt.X, pt.Y));
                nextActive.Remove(id);
            }
        }

        // Win32 InjectTouchInput requires every currently active contact in the batch.
        var existingIds = new List<uint>(ActiveTouches.Keys);
        existingIds.Sort();
        for (int i = 0; i < existingIds.Count; i++)
        {
            uint id = existingIds[i];
            if (incomingPhase.ContainsKey(id)) continue;
            Point pt = ActiveTouches[id];
            contacts.Add(MakeTouchContact(id, pt, PointerFlagUpdate | PointerFlagInRange | PointerFlagInContact));
            testRecords.Add(String.Format(CultureInfo.InvariantCulture, "{0}:m:{1}:{2}", id, pt.X, pt.Y));
        }

        if (contacts.Count == 0) return;
        if (DispatchTouchFrame(contacts, testRecords))
        {
            ActiveTouches.Clear();
            foreach (KeyValuePair<uint, Point> entry in nextActive) ActiveTouches[entry.Key] = entry.Value;
        }
    }

    private static void ReleaseTouches()
    {
        if (ActiveTouches.Count == 0) return;
        var ids = new List<uint>(ActiveTouches.Keys);
        ids.Sort();
        var contacts = new List<PointerTouchInfo>(ids.Count);
        var testRecords = new List<string>(ids.Count);
        for (int i = 0; i < ids.Count; i++)
        {
            uint id = ids[i];
            Point pt = ActiveTouches[id];
            contacts.Add(MakeTouchContact(id, pt, PointerFlagUp | PointerFlagCanceled));
            testRecords.Add(String.Format(CultureInfo.InvariantCulture, "{0}:c:{1}:{2}", id, pt.X, pt.Y));
        }
        DispatchTouchFrame(contacts, testRecords);
        ActiveTouches.Clear();
    }

    private static void Release()
    {
        foreach (ushort key in PressedKeys) Send(Key(key, true));
        foreach (int button in PressedButtons) Send(Button(button, false));
        ReleaseTouches();
        PressedKeys.Clear();
        PressedButtons.Clear();
    }

    private static int Value(string text)
    {
        return Int32.Parse(text, NumberStyles.AllowLeadingSign, CultureInfo.InvariantCulture);
    }

    private static void Handle(string line)
    {
        string[] cells = line.Split('|');
        switch (cells[0])
        {
            case "release":
                Release();
                break;
            case "move":
                if (cells.Length != 3) return;
                Input? move = MoveTo(Value(cells[1]), Value(cells[2]));
                if (move.HasValue) Send(move.Value);
                break;
            case "relmove":
                if (cells.Length != 3) return;
                int rdx = Value(cells[1]);
                int rdy = Value(cells[2]);
                if (Math.Abs((long)rdx) > 2000 || Math.Abs((long)rdy) > 2000) return;
                if (rdx != 0 || rdy != 0) Send(Mouse(MouseMove, rdx, rdy));
                break;
            case "trackmove":
                MoveTrackpad(cells);
                break;
#if REMOTE_INPUT_TEST
            case "test-fail-next":
                FailNextInput = true;
                break;
            case "test-cursor":
                TestCursor = new Point { X = Value(cells[1]), Y = Value(cells[2]) };
                break;
#endif
            case "relbutton":
                if (cells.Length != 3) return;
                int rbtn = Value(cells[1]);
                if (rbtn < 0 || rbtn > 2 || (cells[2] != "0" && cells[2] != "1")) return;
                bool rpress = cells[2] == "1";
                if (!rpress && !PressedButtons.Contains(rbtn)) return;
                if (!Send(Button(rbtn, rpress))) return;
                if (rpress) PressedButtons.Add(rbtn);
                else PressedButtons.Remove(rbtn);
                break;
            case "button":
                if (cells.Length != 5) return;
                int button = Value(cells[1]);
                if (button < 0 || button > 2 || (cells[2] != "0" && cells[2] != "1")) return;
                bool press = cells[2] == "1";
                Input? at = MoveTo(Value(cells[3]), Value(cells[4]));
                if (press && !at.HasValue) return;
                if (!press && !PressedButtons.Contains(button)) return;
                bool delivered;
                if (at.HasValue)
                {
                    // Dispatch move before button so custom titlebars (e.g. Chrome/Edge close button)
                    // process hover/hit-test state prior to receiving the click.
                    bool moved = Send(at.Value);
                    // Never leave a held button down just because positioning failed.
                    delivered = (moved || !press) && Send(Button(button, press));
                }
                else
                {
                    delivered = Send(Button(button, false));
                }
                if (!delivered) return;
                if (press) PressedButtons.Add(button);
                else PressedButtons.Remove(button);
                break;
            case "key":
                if (cells.Length != 3 || (cells[2] != "0" && cells[2] != "1")) return;
                ushort key = MapKey(cells[1]);
                bool down = cells[2] == "1";
                if (key == 0 || (!down && !PressedKeys.Contains(key)) ||
                    (down && IsSecureAttentionShortcut(key, ModifierGroup(key))) || !Send(Key(key, !down))) return;
                if (down) PressedKeys.Add(key);
                else PressedKeys.Remove(key);
                break;
            case "chord":
                SendChord(cells);
                break;
            case "wheel":
            case "wheel-at":
                bool positionedWheel = cells[0] == "wheel-at";
                if (cells.Length != (positionedWheel ? 5 : 3)) return;
                int dx = Value(cells[1]);
                int dy = Value(cells[2]);
                if (positionedWheel)
                {
                    if ((dx == 0 && dy == 0) || Math.Abs((long)dx) > 480 || Math.Abs((long)dy) > 480) return;
                    Input? wheelAt = MoveTo(Value(cells[3]), Value(cells[4]));
                    if (!wheelAt.HasValue || !Send(wheelAt.Value)) return;
                }
                if (dx != 0 && Math.Abs((long)dx) <= 480) Send(Mouse(MouseHWheel, data: dx));
                if (dy != 0 && Math.Abs((long)dy) <= 480) Send(Mouse(MouseWheel, data: dy));
                break;
            case "text":
                if (cells.Length != 2) return;
                string text = Encoding.UTF8.GetString(Convert.FromBase64String(cells[1]));
                if (text.Length > 1000) return;
                foreach (char character in text) Send(Key(character, false, true), Key(character, true, true));
                break;
            case "touch":
                HandleTouch(cells);
                break;
        }
    }

    private static void Main(string[] args)
    {
#if REMOTE_VIRTUAL_DISPLAY
        if ((args.Length == 1 || args.Length == 2) && args[0] == "--privacy-curtain")
        {
            Environment.ExitCode = RemotePrivacyCurtain.Run(args.Length == 2 ? args[1] : null);
            return;
        }
#endif
#if REMOTE_ADMIN_MOUSE
        if (args.Length == 1 && args[0] == "--admin-mouse-bridge")
        {
            Environment.ExitCode = RunAdminMouseBridge();
            return;
        }
        if (args.Length == 4 && args[0] == "--admin-mouse-worker")
        {
            Environment.ExitCode = RunAdminMouseWorker(args[1], args[2], args[3]);
            return;
        }
#endif
#if REMOTE_OUTPUT_MUTE
        if (args.Length == 1 && args[0] == "--output-mute")
        {
            Environment.ExitCode = RemoteOutputMute.Run();
            return;
        }
#endif
        if (args.Length == 1 && args[0] == "--lock-screen")
        {
            Environment.ExitCode = LockWorkStation() ? 0 : 1;
            return;
        }
        if (args.Length == 2 && args[0] == "--capture-excluded")
        {
            ulong handle;
            uint affinity;
            Environment.ExitCode = UInt64.TryParse(args[1], NumberStyles.AllowHexSpecifier, CultureInfo.InvariantCulture, out handle) &&
                handle != 0 && DwmFlush() == 0 && GetWindowDisplayAffinity(new IntPtr(unchecked((long)handle)), out affinity) &&
                affinity == 0x11 ? 0 : 1;
            return;
        }
#if REMOTE_APP_LAUNCH
        if (args.Length == 1 && args[0] == "--remote-folder-probe")
        {
            Environment.ExitCode = RemoteAppLaunch.RunFolderProbe();
            return;
        }
        if (args.Length == 1 && args[0] == "--prepare-app")
        {
            Environment.ExitCode = RemoteAppLaunch.Run();
            return;
        }
#endif
#if REMOTE_DISPLAY_MODES
        if (args.Length == 1 && args[0] == "--display-modes")
        {
            Environment.ExitCode = RemoteDisplayModes.Run();
            return;
        }
#endif
#if REMOTE_VIRTUAL_DISPLAY
        if (args.Length == 1 && args[0] == "--virtual-display-probe")
        {
            Environment.ExitCode = RemoteVirtualDisplay.RunProbe();
            return;
        }
        if (args.Length == 1 && args[0] == "--virtual-display")
        {
            Environment.ExitCode = RemoteVirtualDisplay.RunGuardian();
            return;
        }
#endif
#if REMOTE_GAMEPAD
        if (args.Length == 1 && args[0] == "--gamepad-probe")
        {
            Environment.ExitCode = RemoteGamepad.RunProbe();
            return;
        }
        if (args.Length == 1 && args[0] == "--gamepad")
        {
            Environment.ExitCode = RemoteGamepad.Run();
            return;
        }
#endif
#if REMOTE_DISK_MOUNT
        if (args.Length == 1 && args[0] == "--disk-mount-probe")
        {
            Environment.ExitCode = RemoteDiskMount.RunProbe();
            return;
        }
        if (args.Length >= 4 && args[0] == "--disk-mount")
        {
            Environment.ExitCode = RemoteDiskMount.RunMount(args);
            return;
        }
#endif
        if (args.Length != 0) return;
        RunInputLoop(Console.In, Handle);
    }

    private static void RunInputLoop(System.IO.TextReader input, Action<string> dispatch)
    {
        try
        {
#if !REMOTE_INPUT_TEST
            try
            {
                if (!SetProcessDpiAwarenessContext(new IntPtr(-4))) SetProcessDPIAware();
            }
            catch (EntryPointNotFoundException)
            {
                SetProcessDPIAware();
            }
#endif
            string command;
            while ((command = input.ReadLine()) != null)
            {
                if (command.Length > 6000) continue;
                try { dispatch(command); }
                catch (FormatException) { }
                catch (OverflowException) { }
            }
        }
        finally
        {
            Release();
        }
    }

#if REMOTE_INPUT_TEST
    private static Point TestCursor;
    private static bool FailNextInput;

    private static int RecordInputs(Input[] inputs)
    {
        if (FailNextInput) { FailNextInput = false; return 0; }
        var codes = new List<string>();
        foreach (Input input in inputs)
        {
            if (input.Type == InputMouse)
            {
                var mouse = input.Data.Mouse;
                codes.Add(String.Format(CultureInfo.InvariantCulture, "MOUSE:{0:X}:{1}:{2}", mouse.Flags, mouse.X, mouse.Y));
                continue;
            }
            KeyboardInput key = input.Data.Keyboard;
            ushort code = (ushort)(key.VirtualKey | ((key.Flags & KeyExtended) != 0 ? 0x100 : 0));
            codes.Add(code.ToString("X3", CultureInfo.InvariantCulture) + ((key.Flags & KeyUp) != 0 ? "-" : "+"));
        }
        Console.WriteLine(String.Join(",", codes.ToArray()));
        return inputs.Length;
    }
#endif
}
