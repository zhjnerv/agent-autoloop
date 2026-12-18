using System;
using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;

static class TurnJob {
    const int ExtendedLimitInformation = 9;
    const uint KillOnJobClose = 0x2000;

    [StructLayout(LayoutKind.Sequential)]
    struct BasicLimits {
        public long ProcessTime, JobTime;
        public uint Flags;
        public UIntPtr MinWorkingSet, MaxWorkingSet;
        public uint ActiveProcessLimit;
        public UIntPtr Affinity;
        public uint Priority, Scheduling;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct ExtendedLimits {
        public BasicLimits Basic;
        public ulong ReadOperations, WriteOperations, OtherOperations, ReadBytes, WriteBytes, OtherBytes;
        public UIntPtr ProcessMemory, JobMemory, PeakProcessMemory, PeakJobMemory;
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern IntPtr CreateJobObject(IntPtr attributes, string name);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool SetInformationJobObject(IntPtr job, int kind, ref ExtendedLimits limits, uint size);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll")]
    static extern IntPtr GetCurrentProcess();

    static int Main(string[] args) {
        try {
            var limits = new ExtendedLimits();
            limits.Basic.Flags = KillOnJobClose;
            // The helper alone owns this handle. The OS closes it even on forced termination.
            IntPtr job = CreateJobObject(IntPtr.Zero, null);
            if (job == IntPtr.Zero ||
                !SetInformationJobObject(job, ExtendedLimitInformation, ref limits, (uint)Marshal.SizeOf(limits)) ||
                !AssignProcessToJobObject(job, GetCurrentProcess())) throw new Win32Exception();

            // Windows file paths cannot contain double quotes.
            var start = new ProcessStartInfo(args[0],
                "--disable-warning=ExperimentalWarning \"" + args[1] + "\" \"" + args[2] + "\"");
            start.UseShellExecute = false;
            using (var child = Process.Start(start)) {
                child.WaitForExit();
                return child.ExitCode;
            }
        } catch (Win32Exception error) {
            Console.Error.WriteLine(error.Message);
            return 1;
        }
    }
}
