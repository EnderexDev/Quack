// The real-window harness's Win32 half (app/harness/desktop.mjs starts it in Windows PowerShell,
// one per run). It answers one JSON line per request on stdin. What it does, and nothing more:
//
//   - takes the harness's lock, one run at a time for this Windows user in any session (a named mutex: runs take turns; Windows frees it
//     if this process dies), released by `unlock` or by its exit
//   - makes a Windows desktop of its own (CreateDesktop) and starts the app ON IT, suspended, in a
//     job object that ends every process of the run when this process ends (KILL_ON_JOB_CLOSE),
//     with its output in a log file and no other handle inherited
//   - lists the top-level windows of the job's processes on the test desktop AND on this process's
//     own desktop and the input desktop (the owner's): the harness fails the run on any of them
//     outside the test desktop
//   - on the test desktop only, for a window of the job only: its rect, frame and placement,
//     a no-activate ShowWindow, and a PrintWindow capture
//
// Nothing here moves the mouse, sends a key or a window message, switches the visible desktop or
// activates a window: no SendInput, SendMessage, PostMessage, SwitchDesktop or SetForegroundWindow.
// C# 5 (Windows PowerShell's Add-Type compiler): no ?., no $"", no expression bodies.
using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;

namespace QuackDesk
{
    public static class Host
    {
        // ---------- Win32 ----------
        [StructLayout(LayoutKind.Sequential)] struct RECT { public int L, T, R, B; }
        [StructLayout(LayoutKind.Sequential)] struct POINT { public int X, Y; }

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        struct STARTUPINFO
        {
            public int cb; public string lpReserved; public string lpDesktop; public string lpTitle;
            public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
            public short wShowWindow, cbReserved2; public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError;
        }
        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        struct STARTUPINFOEX { public STARTUPINFO StartupInfo; public IntPtr lpAttributeList; }
        [StructLayout(LayoutKind.Sequential)]
        struct PROCESS_INFORMATION { public IntPtr hProcess, hThread; public int dwProcessId, dwThreadId; }
        [StructLayout(LayoutKind.Sequential)]
        struct SECURITY_ATTRIBUTES { public int nLength; public IntPtr lpSecurityDescriptor; public int bInheritHandle; }
        [StructLayout(LayoutKind.Sequential)]
        struct JOBOBJECT_BASIC_LIMIT_INFORMATION
        {
            public long PerProcessUserTimeLimit, PerJobUserTimeLimit; public uint LimitFlags;
            public UIntPtr MinimumWorkingSetSize, MaximumWorkingSetSize; public uint ActiveProcessLimit;
            public UIntPtr Affinity; public uint PriorityClass, SchedulingClass;
        }
        [StructLayout(LayoutKind.Sequential)]
        struct IO_COUNTERS { public ulong a, b, c, d, e, f; }
        [StructLayout(LayoutKind.Sequential)]
        struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION
        {
            public JOBOBJECT_BASIC_LIMIT_INFORMATION Basic; public IO_COUNTERS Io;
            public UIntPtr ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemoryUsed, PeakJobMemoryUsed;
        }
        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        struct MONITORINFOEX { public int cbSize; public RECT rcMonitor, rcWork; public int dwFlags; [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string szDevice; }
        [StructLayout(LayoutKind.Sequential)]
        struct WINDOWPLACEMENT { public int length, flags, showCmd; public POINT minPos, maxPos; public RECT normal; }

        delegate bool EnumWindowsProc(IntPtr h, IntPtr l);
        delegate bool EnumMonitorsProc(IntPtr m, IntPtr dc, ref RECT r, IntPtr l);

        [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        static extern IntPtr CreateDesktopW(string name, IntPtr dev, IntPtr mode, int flags, uint access, IntPtr sa);
        [DllImport("user32.dll", SetLastError = true)] static extern bool CloseDesktop(IntPtr h);
        [DllImport("user32.dll", SetLastError = true)] static extern bool SetThreadDesktop(IntPtr h);
        [DllImport("user32.dll")] static extern IntPtr GetThreadDesktop(int threadId);
        [DllImport("user32.dll", SetLastError = true)] static extern IntPtr OpenInputDesktop(int flags, bool inherit, uint access);
        [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        static extern bool GetUserObjectInformationW(IntPtr h, int index, StringBuilder info, int length, out int needed);
        [DllImport("user32.dll", SetLastError = true)] static extern bool EnumDesktopWindows(IntPtr desk, EnumWindowsProc f, IntPtr l);
        [DllImport("user32.dll")] static extern int GetWindowThreadProcessId(IntPtr h, out int pid);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowTextW(IntPtr h, StringBuilder s, int n);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassNameW(IntPtr h, StringBuilder s, int n);
        [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
        [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
        [DllImport("user32.dll")] static extern bool IsZoomed(IntPtr h);
        [DllImport("user32.dll")] static extern bool IsWindow(IntPtr h);
        [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out RECT r);
        [DllImport("user32.dll")] static extern bool GetClientRect(IntPtr h, out RECT r);
        [DllImport("user32.dll")] static extern bool ClientToScreen(IntPtr h, ref POINT p);
        [DllImport("user32.dll")] static extern bool GetWindowPlacement(IntPtr h, ref WINDOWPLACEMENT p);
        [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr h, int cmd);
        [DllImport("user32.dll")] static extern bool PrintWindow(IntPtr h, IntPtr dc, int flags);
        [DllImport("user32.dll")] static extern int GetWindowLongW(IntPtr h, int index);
        [DllImport("user32.dll")] static extern uint GetDpiForWindow(IntPtr h);
        [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
        [DllImport("user32.dll")] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr v);
        [DllImport("user32.dll")] static extern bool EnumDisplayMonitors(IntPtr dc, IntPtr clip, EnumMonitorsProc f, IntPtr l);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern bool GetMonitorInfoW(IntPtr m, ref MONITORINFOEX info);
        [DllImport("user32.dll")] static extern bool SystemParametersInfoW(int action, int param, out RECT r, int winIni);
        [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr h, int attr, out RECT r, int size);
        [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr h, int attr, out int v, int size);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        static extern bool CreateProcessW(string app, StringBuilder cmd, IntPtr pa, IntPtr ta, bool inherit, uint flags,
            IntPtr env, string dir, ref STARTUPINFOEX si, out PROCESS_INFORMATION pi);
        [DllImport("kernel32.dll", SetLastError = true)] static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, int flags, ref IntPtr size);
        [DllImport("kernel32.dll", SetLastError = true)] static extern bool UpdateProcThreadAttribute(IntPtr list, uint flags, IntPtr attr, IntPtr value, IntPtr size, IntPtr prev, IntPtr ret);
        [DllImport("kernel32.dll")] static extern void DeleteProcThreadAttributeList(IntPtr list);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        static extern IntPtr CreateFileW(string name, uint access, uint share, ref SECURITY_ATTRIBUTES sa, uint disposition, uint flags, IntPtr template);
        [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
        [DllImport("kernel32.dll")] static extern int ResumeThread(IntPtr h);
        [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr h, uint ms);
        [DllImport("kernel32.dll")] static extern bool GetExitCodeProcess(IntPtr h, out uint code);
        [DllImport("kernel32.dll")] static extern bool GetProcessTimes(IntPtr h, out long created, out long exited, out long kernel, out long user);
        [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr CreateJobObjectW(IntPtr sa, string name);
        [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetInformationJobObject(IntPtr job, int cls, ref JOBOBJECT_EXTENDED_LIMIT_INFORMATION info, int size);
        [DllImport("kernel32.dll", SetLastError = true)] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
        [DllImport("kernel32.dll", SetLastError = true)] static extern bool QueryInformationJobObject(IntPtr job, int cls, IntPtr info, int size, out int ret);
        [DllImport("kernel32.dll", SetLastError = true)] static extern bool TerminateJobObject(IntPtr job, uint code);
        [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool QueryFullProcessImageNameW(IntPtr h, int flags, StringBuilder name, ref int size);
        [DllImport("kernel32.dll", SetLastError = true)] static extern bool TerminateProcess(IntPtr h, uint code);
        [DllImport("kernel32.dll")] static extern int GetCurrentThreadId();

        static readonly IntPtr PER_MONITOR_V2 = new IntPtr(-4);
        // ShowWindow commands that never activate: the only ones `show` takes
        static readonly int[] NO_ACTIVATE = { 4 /* SW_SHOWNOACTIVATE */, 7 /* SW_SHOWMINNOACTIVE */, 8 /* SW_SHOWNA */ };

        // ---------- State ----------
        static Mutex mutex;
        static bool locked;
        static IntPtr desk = IntPtr.Zero;
        static string deskName;
        static IntPtr job = IntPtr.Zero;
        static IntPtr process = IntPtr.Zero;
        static int processId;
        static long processCreated;
        static readonly int mainThread = GetCurrentThreadId();
        static readonly JavaScriptSerializer json = new JavaScriptSerializer { MaxJsonLength = int.MaxValue };

        // ---------- The request loop ----------
        public static void Run()
        {
            SetThreadDpiAwarenessContext(PER_MONITOR_V2);
            string line;
            while ((line = Console.In.ReadLine()) != null)
            {
                if (line.Trim().Length == 0) continue;
                object id = null;
                Dictionary<string, object> answer;
                try
                {
                    var request = json.Deserialize<Dictionary<string, object>>(line);
                    id = request.ContainsKey("id") ? request["id"] : null;
                    object value = Dispatch((string)request["cmd"], request);
                    answer = new Dictionary<string, object> { { "id", id }, { "ok", true }, { "value", value } };
                }
                catch (Exception e)
                {
                    answer = new Dictionary<string, object> { { "id", id }, { "ok", false }, { "error", e.Message } };
                }
                Console.Out.WriteLine(Ascii(json.Serialize(answer)));
                Console.Out.Flush();
                if (answer.ContainsKey("value") && "bye".Equals(answer["value"])) break;
            }
            Shutdown();
        }

        /** Non-ASCII as \uXXXX: the pipe's code page then never matters */
        static string Ascii(string text)
        {
            var sb = new StringBuilder(text.Length);
            foreach (char c in text) { if (c < 128) sb.Append(c); else sb.AppendFormat("\\u{0:x4}", (int)c); }
            return sb.ToString();
        }

        static object Arg(Dictionary<string, object> r, string key) { return r.ContainsKey(key) ? r[key] : null; }
        static long Num(Dictionary<string, object> r, string key) { return Convert.ToInt64(r[key]); }

        static object Dispatch(string cmd, Dictionary<string, object> r)
        {
            switch (cmd)
            {
                case "lock": return Lock((string)r["name"], Num(r, "waitMs"));
                case "unlock": Unlock(); return true;
                case "desktop": return OpenDesk((string)r["name"]);
                case "desktops": return Desktops();
                case "launch": return Launch((string)r["exe"], (string)r["cwd"], (string)r["log"], (Dictionary<string, object>)r["env"]);
                case "status": return Status(r.ContainsKey("waitMs") ? Num(r, "waitMs") : 0);
                case "jobPids": return JobPids();
                case "windows": return Windows();
                case "monitors": return Monitors();
                case "window": return On(delegate { return Describe(Own(Num(r, "hwnd"))); });
                case "show": return Show(Num(r, "hwnd"), (int)Num(r, "how"));
                case "shot": return Shot(Num(r, "hwnd"), (string)r["path"]);
                case "process": return ProcessInfo((int)Num(r, "pid"));
                case "end": return End();
                case "quit": return "bye";
            }
            throw new Exception("unknown request " + cmd);
        }

        // ---------- The lock ----------
        static object Lock(string name, long waitMs)
        {
            if (locked) throw new Exception("already locked");
            // Waited on and released by this same thread (the request loop's)
            // Global: one run at a time across every session of this Windows user (RDP included).
            // The default DACL lets only its creator's user open it: a run of another user holding
            // it is refused here, never run alongside (the owner file is per user, so it cannot be named)
            if (mutex == null)
            {
                try { mutex = new Mutex(false, "Global\\" + name); }
                catch (UnauthorizedAccessException) { throw new Exception("the harness lock was made by a run this one may not open (another Windows user's, or an elevated one): wait for it to end"); }
            }
            bool abandoned = false;
            try { locked = mutex.WaitOne((int)Math.Min(waitMs, int.MaxValue)); }
            catch (AbandonedMutexException) { locked = true; abandoned = true; }
            return new Dictionary<string, object> { { "locked", locked }, { "abandoned", abandoned } };
        }

        static void Unlock()
        {
            if (locked) { mutex.ReleaseMutex(); locked = false; }
        }

        // ---------- Desktops ----------
        static string NameOf(IntPtr h)
        {
            if (h == IntPtr.Zero) return null;
            var sb = new StringBuilder(256); int needed;
            return GetUserObjectInformationW(h, 2 /* UOI_NAME */, sb, sb.Capacity * 2, out needed) ? sb.ToString() : null;
        }

        /** This process's own desktop (the owner's, where the harness was started) and the input desktop */
        static Dictionary<string, object> Desktops()
        {
            IntPtr input = OpenInputDesktop(0, false, 0x0001 /* DESKTOP_READOBJECTS */);
            string inputName = NameOf(input);
            if (input != IntPtr.Zero) CloseDesktop(input);
            return new Dictionary<string, object> { { "own", NameOf(GetThreadDesktop(mainThread)) }, { "input", inputName }, { "test", deskName } };
        }

        static object OpenDesk(string name)
        {
            if (desk != IntPtr.Zero) throw new Exception("a desktop is open already");
            var before = Desktops();
            if (name.Equals((string)before["own"], StringComparison.OrdinalIgnoreCase) || name.Equals((string)before["input"], StringComparison.OrdinalIgnoreCase) || name.Equals("Default", StringComparison.OrdinalIgnoreCase))
                throw new Exception("refused: " + name + " is the owner's desktop");
            // DESKTOP_ALL_ACCESS; never switched to
            desk = CreateDesktopW(name, IntPtr.Zero, IntPtr.Zero, 0, 0x01FF, IntPtr.Zero);
            if (desk == IntPtr.Zero) throw new Exception("CreateDesktop failed: " + Marshal.GetLastWin32Error());
            deskName = name;
            return Desktops();
        }

        /** Runs f on a new thread of the test desktop, per-monitor DPI aware (physical pixels) */
        static T On<T>(Func<T> f)
        {
            if (desk == IntPtr.Zero) throw new Exception("no test desktop");
            T result = default(T); Exception error = null;
            var t = new Thread(delegate ()
            {
                try
                {
                    if (!SetThreadDesktop(desk)) throw new Exception("SetThreadDesktop failed: " + Marshal.GetLastWin32Error());
                    SetThreadDpiAwarenessContext(PER_MONITOR_V2);
                    result = f();
                }
                catch (Exception e) { error = e; }
            });
            t.Start(); t.Join();
            if (error != null) throw error;
            return result;
        }

        // ---------- The app ----------
        static object Launch(string exe, string cwd, string log, Dictionary<string, object> env)
        {
            if (desk == IntPtr.Zero) throw new Exception("refused: no test desktop, nothing is started on the owner's");
            if (process != IntPtr.Zero || job != IntPtr.Zero) throw new Exception("this helper started its app already");
            job = CreateJobObjectW(IntPtr.Zero, null);
            if (job == IntPtr.Zero) throw new Exception("CreateJobObject failed: " + Marshal.GetLastWin32Error());
            try
            {
                return LaunchInJob(exe, cwd, log, env);
            }
            catch
            {
                // Nothing started, or the app was ended: the job goes with the failure
                CloseHandle(job);
                job = IntPtr.Zero;
                throw;
            }
        }

        static object LaunchInJob(string exe, string cwd, string log, Dictionary<string, object> env)
        {
            var limits = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
            limits.Basic.LimitFlags = 0x2000; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
            if (!SetInformationJobObject(job, 9, ref limits, Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION))))
                throw new Exception("SetInformationJobObject failed: " + Marshal.GetLastWin32Error());

            var sa = new SECURITY_ATTRIBUTES { nLength = Marshal.SizeOf(typeof(SECURITY_ATTRIBUTES)), bInheritHandle = 1 };
            // FILE_APPEND_DATA | SYNCHRONIZE, shared, OPEN_ALWAYS
            IntPtr logHandle = CreateFileW(log, 0x0004 | 0x00100000, 0x1 | 0x2, ref sa, 4, 0x80, IntPtr.Zero);
            if (logHandle == new IntPtr(-1)) throw new Exception("log file: " + Marshal.GetLastWin32Error());

            IntPtr size = IntPtr.Zero;
            InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref size);
            IntPtr list = Marshal.AllocHGlobal(size);
            IntPtr handles = Marshal.AllocHGlobal(IntPtr.Size);
            IntPtr block = IntPtr.Zero;
            bool initialized = false;
            try
            {
                if (!InitializeProcThreadAttributeList(list, 1, 0, ref size)) throw new Exception("attribute list: " + Marshal.GetLastWin32Error());
                initialized = true;
                // Only the log file is inherited: never this process's pipes to the harness
                Marshal.WriteIntPtr(handles, logHandle);
                if (!UpdateProcThreadAttribute(list, 0, new IntPtr(0x20002) /* HANDLE_LIST */, handles, new IntPtr(IntPtr.Size), IntPtr.Zero, IntPtr.Zero))
                    throw new Exception("handle list: " + Marshal.GetLastWin32Error());
                var si = new STARTUPINFOEX();
                si.StartupInfo.cb = Marshal.SizeOf(typeof(STARTUPINFOEX));
                si.StartupInfo.lpDesktop = "WinSta0\\" + deskName;
                si.StartupInfo.dwFlags = 0x100; // STARTF_USESTDHANDLES
                si.StartupInfo.hStdOutput = logHandle;
                si.StartupInfo.hStdError = logHandle;
                si.lpAttributeList = list;

                var keys = new List<string>(env.Keys);
                keys.Sort(StringComparer.OrdinalIgnoreCase);
                var text = new StringBuilder();
                foreach (var k in keys) text.Append(k).Append('=').Append(Convert.ToString(env[k])).Append('\0');
                text.Append('\0');
                block = Marshal.StringToHGlobalUni(text.ToString());

                var cmd = new StringBuilder("\"" + exe + "\"");
                PROCESS_INFORMATION pi;
                // CREATE_SUSPENDED | CREATE_UNICODE_ENVIRONMENT | EXTENDED_STARTUPINFO_PRESENT | CREATE_NO_WINDOW
                uint flags = 0x4 | 0x400 | 0x80000 | 0x08000000;
                if (!CreateProcessW(exe, cmd, IntPtr.Zero, IntPtr.Zero, true, flags, block, cwd, ref si, out pi))
                    throw new Exception("CreateProcess failed: " + Marshal.GetLastWin32Error());
                if (!AssignProcessToJobObject(job, pi.hProcess))
                {
                    int error = Marshal.GetLastWin32Error();
                    TerminateProcess(pi.hProcess, 1);
                    CloseHandle(pi.hThread); CloseHandle(pi.hProcess);
                    throw new Exception("AssignProcessToJobObject failed: " + error + " (the app was ended before it ran)");
                }
                process = pi.hProcess; processId = pi.dwProcessId;
                long exited, kernel, user;
                GetProcessTimes(process, out processCreated, out exited, out kernel, out user);
                ResumeThread(pi.hThread);
                CloseHandle(pi.hThread);
                return new Dictionary<string, object> { { "pid", processId }, { "created", processCreated.ToString() } };
            }
            finally
            {
                if (initialized) DeleteProcThreadAttributeList(list);
                Marshal.FreeHGlobal(list); Marshal.FreeHGlobal(handles);
                if (block != IntPtr.Zero) Marshal.FreeHGlobal(block);
                CloseHandle(logHandle);
            }
        }

        /** Whether the app still runs, its exit code once it ended (waits up to waitMs for it) */
        static object Status(long waitMs)
        {
            if (process == IntPtr.Zero) return new Dictionary<string, object> { { "started", false } };
            WaitForSingleObject(process, (uint)Math.Max(0, waitMs));
            uint code; GetExitCodeProcess(process, out code);
            bool running = code == 259 && WaitForSingleObject(process, 0) != 0;
            return new Dictionary<string, object> { { "started", true }, { "pid", processId }, { "running", running }, { "exitCode", running ? (object)null : (long)code } };
        }

        static List<int> JobPids()
        {
            var pids = new List<int>();
            if (job == IntPtr.Zero) return pids;
            int bytes = 8 + 8 * 4096;
            IntPtr buffer = Marshal.AllocHGlobal(bytes);
            try
            {
                int ret;
                if (!QueryInformationJobObject(job, 3 /* BasicProcessIdList */, buffer, bytes, out ret)) throw new Exception("job pids: " + Marshal.GetLastWin32Error());
                int count = Marshal.ReadInt32(buffer, 4);
                for (int i = 0; i < count; i++) pids.Add((int)Marshal.ReadInt64(buffer, 8 + 8 * i));
            }
            finally { Marshal.FreeHGlobal(buffer); }
            return pids;
        }

        /** Every process of the run, by the job: the only way this helper ends anything */
        static object End()
        {
            var before = JobPids();
            if (job != IntPtr.Zero) TerminateJobObject(job, 1);
            if (process != IntPtr.Zero) WaitForSingleObject(process, 10000);
            for (int i = 0; i < 100 && JobPids().Count > 0; i++) Thread.Sleep(100);
            return new Dictionary<string, object> { { "ended", before }, { "left", JobPids() } };
        }

        static void Shutdown()
        {
            if (job != IntPtr.Zero) { TerminateJobObject(job, 1); CloseHandle(job); job = IntPtr.Zero; }
            if (process != IntPtr.Zero) { CloseHandle(process); process = IntPtr.Zero; }
            if (desk != IntPtr.Zero) { CloseDesktop(desk); desk = IntPtr.Zero; }
            Unlock();
        }

        // ---------- A process another run left (the owner file names it) ----------
        static object ProcessInfo(int pid)
        {
            // PROCESS_QUERY_LIMITED_INFORMATION
            IntPtr h = OpenProcess(0x1000, false, pid);
            if (h == IntPtr.Zero) return null;
            try
            {
                long created, exited, kernel, user;
                GetProcessTimes(h, out created, out exited, out kernel, out user);
                var name = new StringBuilder(1024); int size = name.Capacity;
                string exe = QueryFullProcessImageNameW(h, 0, name, ref size) ? name.ToString() : null;
                uint code; GetExitCodeProcess(h, out code);
                return new Dictionary<string, object> { { "pid", pid }, { "created", created.ToString() }, { "exe", exe }, { "running", code == 259 } };
            }
            finally { CloseHandle(h); }
        }

        // ---------- Windows ----------
        /** Every top-level window of a desktop; an enumeration that fails is an error, never an empty list */
        static List<IntPtr> TopLevel(IntPtr desktop)
        {
            var list = new List<IntPtr>();
            EnumWindowsProc f = delegate (IntPtr h, IntPtr l) { list.Add(h); return true; };
            bool ok = EnumDesktopWindows(desktop, f, IntPtr.Zero);
            int error = Marshal.GetLastWin32Error();
            GC.KeepAlive(f);
            // FALSE with no error is a desktop with no window yet (the test one before the app's)
            if (!ok && error != 0) throw new Exception("EnumDesktopWindows failed: " + error);
            return list;
        }

        /** A process's executable name, null when it cannot be read */
        static string ExeOf(int pid)
        {
            IntPtr h = OpenProcess(0x1000, false, pid);
            if (h == IntPtr.Zero) return null;
            try
            {
                var name = new StringBuilder(1024); int size = name.Capacity;
                return QueryFullProcessImageNameW(h, 0, name, ref size) ? System.IO.Path.GetFileName(name.ToString()) : null;
            }
            finally { CloseHandle(h); }
        }

        static int[] R(RECT r) { return new[] { r.L, r.T, r.R, r.B }; }

        static Dictionary<string, object> Describe(IntPtr h)
        {
            int pid; GetWindowThreadProcessId(h, out pid);
            var title = new StringBuilder(256); GetWindowTextW(h, title, 256);
            var cls = new StringBuilder(256); GetClassNameW(h, cls, 256);
            RECT r; GetWindowRect(h, out r);
            RECT f; int[] frame = DwmGetWindowAttribute(h, 9 /* EXTENDED_FRAME_BOUNDS */, out f, 16) == 0 ? R(f) : null;
            int cloaked; bool isCloaked = DwmGetWindowAttribute(h, 14 /* CLOAKED */, out cloaked, 4) == 0 && cloaked != 0;
            RECT c; GetClientRect(h, out c); var origin = new POINT(); ClientToScreen(h, ref origin);
            var p = new WINDOWPLACEMENT(); p.length = Marshal.SizeOf(typeof(WINDOWPLACEMENT)); GetWindowPlacement(h, ref p);
            return new Dictionary<string, object> {
                { "hwnd", h.ToInt64() }, { "pid", pid }, { "cls", cls.ToString() }, { "title", title.ToString() },
                { "visible", IsWindowVisible(h) }, { "iconic", IsIconic(h) }, { "zoomed", IsZoomed(h) }, { "cloaked", isCloaked },
                { "rect", R(r) }, { "frame", frame }, { "client", new[] { origin.X, origin.Y, origin.X + c.R, origin.Y + c.B } },
                { "exStyle", (GetWindowLongW(h, -20)).ToString("x8") }, { "dpi", GetDpiForWindow(h) },
                { "showCmd", p.showCmd }, { "normal", R(p.normal) },
            };
        }

        /**
         * The job's top-level windows on each desktop: the test one, this process's own and the
         * input desktop (the owner's two, the same one unless the screen is locked). The owner's
         * lists must stay empty. Also the foreground window of this desktop and its process.
         */
        static object Windows()
        {
            var pids = new HashSet<int>(JobPids());
            Func<IntPtr, List<object>> ofJob = delegate (IntPtr d)
            {
                var found = new List<object>();
                foreach (var h in TopLevel(d)) { int pid; GetWindowThreadProcessId(h, out pid); if (pids.Contains(pid)) found.Add(Describe(h)); }
                return found;
            };
            // The positive control: the owner's desktop lists windows at all, and among them the
            // foreground window he sees (an enumeration that saw nothing would read as "none of ours")
            // The foreground read before and after the list: a window he opened or focused in between
            // proves nothing either way (null), only a foreground that stayed put and is missing does
            IntPtr fgBefore = GetForegroundWindow();
            var ownerAll = TopLevel(GetThreadDesktop(mainThread));
            IntPtr fg = GetForegroundWindow();
            if (fg != fgBefore) fg = IntPtr.Zero;
            var owner = ofJob(GetThreadDesktop(mainThread));
            var procs = new List<object>();
            foreach (var pid in pids) procs.Add(new Dictionary<string, object> { { "pid", pid }, { "exe", ExeOf(pid) } });
            IntPtr input = OpenInputDesktop(0, false, 0x0001 | 0x0040 /* READOBJECTS | ENUMERATE */);
            string inputName = NameOf(input);
            List<object> onInput = input != IntPtr.Zero ? ofJob(input) : null;
            if (input != IntPtr.Zero) CloseDesktop(input);
            var test = desk != IntPtr.Zero ? On(delegate { return ofJob(desk); }) : new List<object>();
            int fgPid; GetWindowThreadProcessId(GetForegroundWindow(), out fgPid);
            return new Dictionary<string, object> {
                { "pids", new List<int>(pids) }, { "test", test }, { "owner", owner }, { "input", onInput },
                { "inputName", inputName }, { "ownName", NameOf(GetThreadDesktop(mainThread)) }, { "testName", deskName },
                { "foregroundPid", fgPid }, { "ownerCount", ownerAll.Count },
                { "foregroundListed", fg == IntPtr.Zero ? (object)null : ownerAll.Contains(fg) }, { "procs", procs },
            };
        }

        /** A window of the job on the test desktop, or an error: nothing else is ever touched */
        static IntPtr Own(long value)
        {
            var h = new IntPtr(value);
            if (!IsWindow(h)) throw new Exception("no such window");
            int pid; GetWindowThreadProcessId(h, out pid);
            if (!JobPids().Contains(pid)) throw new Exception("refused: not a window of the run's processes");
            bool onTest = false;
            foreach (var w in TopLevel(desk)) if (w == h) onTest = true;
            if (!onTest) throw new Exception("refused: not a top-level window of the test desktop");
            return h;
        }

        static object Show(long hwnd, int cmd)
        {
            if (Array.IndexOf(NO_ACTIVATE, cmd) < 0) throw new Exception("refused: ShowWindow " + cmd + " may activate");
            return On(delegate { var h = Own(hwnd); ShowWindow(h, cmd); return Describe(h); });
        }

        /** PrintWindow with PW_RENDERFULLCONTENT, the whole window rect, and the share of pixels that are not black */
        static object Shot(long hwnd, string path)
        {
            return On(delegate
            {
                var h = Own(hwnd);
                RECT r; GetWindowRect(h, out r);
                int w = r.R - r.L, hh = r.B - r.T;
                if (w <= 0 || hh <= 0) throw new Exception("empty rect");
                using (var bmp = new Bitmap(w, hh, PixelFormat.Format32bppArgb))
                {
                    bool ok;
                    using (var g = Graphics.FromImage(bmp))
                    {
                        IntPtr dc = g.GetHdc();
                        ok = PrintWindow(h, dc, 2);
                        g.ReleaseHdc(dc);
                    }
                    if (!ok) throw new Exception("PrintWindow failed");
                    int lit = 0, n = 0;
                    for (int y = 0; y < hh; y += 7) for (int x = 0; x < w; x += 7) { n++; var c = bmp.GetPixel(x, y); if (c.R + c.G + c.B > 24) lit++; }
                    bmp.Save(path, ImageFormat.Png);
                    return (object)new Dictionary<string, object> { { "path", path }, { "size", new[] { w, hh } }, { "litPercent", Math.Round(100.0 * lit / n, 1) } };
                }
            });
        }

        // ---------- Monitors, as each desktop sees them ----------
        static List<object> MonitorList()
        {
            var list = new List<object>();
            EnumMonitorsProc f = delegate (IntPtr m, IntPtr dc, ref RECT r, IntPtr l)
            {
                var info = new MONITORINFOEX(); info.cbSize = Marshal.SizeOf(typeof(MONITORINFOEX));
                GetMonitorInfoW(m, ref info);
                list.Add(new Dictionary<string, object> { { "device", info.szDevice }, { "rect", R(info.rcMonitor) }, { "work", R(info.rcWork) }, { "primary", (info.dwFlags & 1) != 0 } });
                return true;
            };
            EnumDisplayMonitors(IntPtr.Zero, IntPtr.Zero, f, IntPtr.Zero);
            GC.KeepAlive(f);
            return list;
        }

        static object Monitors()
        {
            RECT own; SystemParametersInfoW(0x30 /* SPI_GETWORKAREA */, 0, out own, 0);
            var test = On(delegate { RECT r; SystemParametersInfoW(0x30, 0, out r, 0); return (object)new Dictionary<string, object> { { "monitors", MonitorList() }, { "workArea", R(r) } }; });
            return new Dictionary<string, object> { { "own", new Dictionary<string, object> { { "monitors", MonitorList() }, { "workArea", R(own) } } }, { "test", test } };
        }
    }
}
