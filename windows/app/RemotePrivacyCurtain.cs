using System;
using System.Runtime.InteropServices;

internal static class RemotePrivacyCurtain
{
    internal static int Run()
    {
        if (!MagInitialize()) return 1;

        ColorEffect previous = default(ColorEffect);
        bool effectApplied = false;
        bool cursorHidden = false;
        try
        {
            if (!MagGetFullscreenColorEffect(out previous)) return 1;
            var black = new ColorEffect { matrix = new float[25] };
            black.matrix[18] = 1; // Preserve alpha.
            black.matrix[24] = 1; // Preserve the homogeneous component.

            // The full-screen transform covers the composed desktop, including shell and IME windows.
            // Windows Graphics Capture still receives the original monitor frames.
            effectApplied = MagSetFullscreenColorEffect(ref black);
            if (!effectApplied) return 1;
            cursorHidden = MagShowSystemCursor(false);
            if (!cursorHidden || DwmFlush() != 0) return 1;

            Console.WriteLine("ready");
            // Closing the session pipe releases the local display even if the parent exits.
            Console.In.Read();
            return 0;
        }
        finally
        {
            if (effectApplied) MagSetFullscreenColorEffect(ref previous);
            if (cursorHidden) MagShowSystemCursor(true);
            MagUninitialize();
        }
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct ColorEffect
    {
        [MarshalAs(UnmanagedType.ByValArray, SizeConst = 25)]
        internal float[] matrix;
    }

    [DllImport("dwmapi")] private static extern int DwmFlush();
    [DllImport("Magnification.dll")] private static extern bool MagInitialize();
    [DllImport("Magnification.dll")] private static extern bool MagGetFullscreenColorEffect(out ColorEffect effect);
    [DllImport("Magnification.dll")] private static extern bool MagSetFullscreenColorEffect(ref ColorEffect effect);
    [DllImport("Magnification.dll")] private static extern bool MagShowSystemCursor(bool show);
    [DllImport("Magnification.dll")] private static extern bool MagUninitialize();
}
