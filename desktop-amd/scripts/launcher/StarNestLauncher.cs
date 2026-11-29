using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.Sockets;
using System.Runtime.InteropServices;
using System.Text;

// 星巢 StarNest · 一键启动器（本地 exe，无需 Electron / pnpm）
//
// 双击后做的事：
//   1. 定位仓库根 + Node
//   2. 端口上已有星巢？→ 对比「后端启动时间」与 src/server、src/shared 的最新改动时间：
//        代码没变 → 直接打开浏览器（不重启，保住正在跑的任务）
//        代码变过 → 杀掉旧后端，用最新源码重启（验收修改的关键）
//   3. 前端 src/web、src/shared 比 dist/web 新 → 自动 vite build
//   4. 起后端并打开浏览器；关闭窗口即停止服务
static class StarNestLauncher
{
    [DllImport("kernel32.dll")] static extern bool SetConsoleOutputCP(uint cp);
    [DllImport("kernel32.dll")] static extern bool SetConsoleCP(uint cp);

    const string DefaultRoot = @"C:\DSH_prj\starnest";

    static int Main(string[] args)
    {
        SetConsoleOutputCP(65001);
        SetConsoleCP(65001);
        try { Console.OutputEncoding = new UTF8Encoding(false); } catch { }
        Console.Title = "StarNest 星巢 · 工作台";

        bool keepRunning = args.Contains("--keep");
        bool noOpen = args.Contains("--no-open");

        Console.WriteLine();
        Console.WriteLine("  ================================================");
        Console.WriteLine("   StarNest · 星巢 私人 AI 工作台");
        Console.WriteLine("  ================================================");
        Console.WriteLine();

        string root = FindRoot();
        if (root == null)
        {
            Console.WriteLine("  [错误] 找不到星巢源码目录。");
            Console.WriteLine("         把本启动器放在仓库根目录（含 package.json 与 src\\server\\index.ts），");
            Console.WriteLine("         或设置环境变量 STARNEST_HOME 指向仓库根目录。");
            return Fail();
        }

        string node = FindNode();
        if (node == null)
        {
            Console.WriteLine("  [错误] 找不到 Node.js。装 Node 22+，或设置 STARNEST_NODE 指向 node.exe。");
            return Fail();
        }

        int port = 57301;
        int envPort;
        if (int.TryParse(Environment.GetEnvironmentVariable("STARNEST_PORT"), out envPort) && envPort > 0) port = envPort;
        string url = "http://127.0.0.1:" + port;

        Console.WriteLine("  仓库：" + root);
        Console.WriteLine("  Node：" + node);
        Console.WriteLine("  地址：" + url);
        Console.WriteLine();

        // ---- 默认：拉起桌面窗口（Electron），不是浏览器 ----
        bool forceWeb = args.Contains("--web");
        string electron = forceWeb ? null : FindElectron(root);
        if (!forceWeb && electron != null)
        {
            Console.WriteLine("  启动方式：桌面窗口（Electron）");
            Console.WriteLine("  关闭本窗口 = 退出星巢（后端是它的子进程，会一起退出）");
            Console.WriteLine();

            int fcode = EnsureFrontendBuilt(node, root);
            if (fcode != 0)
            {
                Console.WriteLine("  [错误] 前端构建失败（退出码 " + fcode + "），请看上面的报错。");
                return Fail();
            }

            Environment.SetEnvironmentVariable("STARNEST_NODE", node);
            Environment.SetEnvironmentVariable("ELECTRON_RUN_AS_NODE", null);
            Console.WriteLine("  正在打开桌面窗口…（首次启动约 3–8 秒）");
            var psi = new ProcessStartInfo(electron, ".");
            psi.WorkingDirectory = root;
            psi.UseShellExecute = false;
            try
            {
                var ep = Process.Start(psi);
                if (ep == null) return Fail();
                ep.WaitForExit();
                Console.WriteLine();
                Console.WriteLine("  桌面窗口已关闭（退出码 " + ep.ExitCode + "）。");
                return ep.ExitCode;
            }
            catch (Exception err)
            {
                Console.WriteLine("  [错误] 启动桌面窗口失败：" + err.Message);
                Console.WriteLine("         可改用 --web 以浏览器方式打开。");
                return Fail();
            }
        }
        if (!forceWeb && electron == null)
        {
            Console.WriteLine("  [提示] 未找到 Electron（node_modules\\electron\\dist\\electron.exe），本次改用浏览器模式。");
            Console.WriteLine("         要桌面窗口：在版本目录执行  node node_modules\\electron\\install.js  再重试。");
            Console.WriteLine();
        }

        // ---- 已有实例？判断是否需要重启 ----
        bool needBuild = NeedBuild(root);
        long uptimeMs = ProbeUptimeMs(port);
        if (uptimeMs >= 0)
        {
            DateTime startedAt = DateTime.UtcNow.AddMilliseconds(-uptimeMs);
            string stale = NewestSourceAfter(root, startedAt, new[] { "src\\server", "src\\shared" });
            if (stale == null || keepRunning)
            {
                Console.WriteLine("  星巢已在运行" + (keepRunning ? "（--keep：不重启）" : "，后端代码是最新的"));

                // 后端不用重启，但前端源码可能改过：只重建前端，刷新浏览器即可生效
                if (needBuild)
                {
                    Console.WriteLine("  前端源码有改动，正在重建（约 3 秒）…");
                    int bcode = RunNode(node, root, new[] { Path.Combine("node_modules", "vite", "bin", "vite.js"), "build" });
                    if (bcode != 0)
                    {
                        Console.WriteLine();
                        Console.WriteLine("  [错误] 前端构建失败（退出码 " + bcode + "），请看上面的报错。");
                        return Fail();
                    }
                    Console.WriteLine("  前端构建完成（浏览器里刷新即可看到新界面）。");
                }
                Console.WriteLine("  打开浏览器…");
                if (!noOpen) OpenBrowser(node, root, url);
                else Console.WriteLine("  （--no-open：跳过打开浏览器）");
                return 0;
            }
            Console.WriteLine("  检测到后端代码有更新：" + stale);
            Console.WriteLine("  正在重启后端以加载最新代码…");
            StopOnPort(port);
            if (!WaitPortFree(port, 12000))
            {
                Console.WriteLine("  [警告] 端口 " + port + " 仍未释放，仍尝试启动（若失败请手动结束旧进程）。");
            }
        }

        // ---- 前端构建（冷启动路径） ----
        if (needBuild)
        {
            Console.WriteLine("  前端源码比构建产物新，正在重建（约 3 秒）…");
            int code = RunNode(node, root, new[] { Path.Combine("node_modules", "vite", "bin", "vite.js"), "build" });
            if (code != 0)
            {
                Console.WriteLine();
                Console.WriteLine("  [错误] 前端构建失败（退出码 " + code + "），请看上面的报错。");
                return Fail();
            }
            Console.WriteLine("  前端构建完成。");
            Console.WriteLine();
        }

        // ---- 启动后端（start.mjs 负责开浏览器） ----
        var startArgs = new List<string> { Path.Combine("scripts", "start.mjs") };
        if (port != 57301 || noOpen) startArgs.Add("--no-open");
        int exit = RunNode(node, root, startArgs.ToArray());
        if (exit != 0)
        {
            Console.WriteLine();
            Console.WriteLine("  星巢已退出（退出码 " + exit + "）。");
            return Fail();
        }
        return 0;
    }

    /* ------------------------------------------------------------ 桌面窗口 */

    static string FindElectron(string root)
    {
        try
        {
            string exe = Path.Combine(root, "node_modules", "electron", "dist", "electron.exe");
            return File.Exists(exe) ? exe : null;
        }
        catch { return null; }
    }

    static int EnsureFrontendBuilt(string node, string root)
    {
        if (!NeedBuild(root)) return 0;
        Console.WriteLine("  前端源码有改动，正在重建（约 3 秒）…");
        int code = RunNode(node, root, new[] { Path.Combine("node_modules", "vite", "bin", "vite.js"), "build" });
        if (code == 0) Console.WriteLine("  前端构建完成。");
        return code;
    }

    static void OpenBrowser(string node, string root, string url)
    {
        try
        {
            var psi = new ProcessStartInfo(url) { UseShellExecute = true };
            Process.Start(psi);
        }
        catch (Exception err)
        {
            Console.WriteLine("  [提示] 自动打开浏览器失败：" + err.Message);
            Console.WriteLine("         请手动打开 " + url);
            Fail();
        }
    }

    static int Fail()
    {
        Console.WriteLine();
        Console.WriteLine("  按任意键关闭窗口…");
        try { Console.ReadKey(true); } catch { }
        return 1;
    }

    /* ------------------------------------------------------------ 探测 */

    /// <summary>返回星巢后端已运行毫秒数；-1 = 端口上没有星巢</summary>
    static long ProbeUptimeMs(int port)
    {
        try
        {
            var req = (HttpWebRequest)WebRequest.Create("http://127.0.0.1:" + port + "/api/health");
            req.Timeout = 2500;
            req.ReadWriteTimeout = 2500;
            using (var res = (HttpWebResponse)req.GetResponse())
            using (var reader = new StreamReader(res.GetResponseStream(), Encoding.UTF8))
            {
                string body = reader.ReadToEnd();
                if (body.IndexOf("\"StarNest\"", StringComparison.Ordinal) < 0) return -1;
                int idx = body.IndexOf("\"uptimeMs\"", StringComparison.Ordinal);
                if (idx < 0) return 0;
                int colon = body.IndexOf(':', idx);
                if (colon < 0) return 0;
                var sb = new StringBuilder();
                for (int i = colon + 1; i < body.Length; i++)
                {
                    char c = body[i];
                    if (char.IsDigit(c)) sb.Append(c);
                    else if (sb.Length > 0) break;
                }
                long ms;
                return long.TryParse(sb.ToString(), out ms) ? ms : 0;
            }
        }
        catch { return -1; }
    }

    /// <summary>某目录下比 since 更新的文件（返回相对路径），没有则 null</summary>
    static string NewestSourceAfter(string root, DateTime since, string[] relDirs)
    {
        foreach (string rel in relDirs)
        {
            string dir = Path.Combine(root, rel);
            if (!Directory.Exists(dir)) continue;
            try
            {
                foreach (string f in Directory.EnumerateFiles(dir, "*", SearchOption.AllDirectories))
                {
                    if (f.IndexOf("__pycache__", StringComparison.OrdinalIgnoreCase) >= 0) continue;
                    if (File.GetLastWriteTimeUtc(f) > since)
                    {
                        return f.Substring(root.Length).TrimStart('\\');
                    }
                }
            }
            catch { }
        }
        return null;
    }

    static void StopOnPort(int port)
    {
        string output = RunCapture("netstat.exe", "-ano -p TCP");
        if (string.IsNullOrWhiteSpace(output)) return;
        var pids = new HashSet<int>();
        foreach (string raw in output.Split(new[] { '\r', '\n' }, StringSplitOptions.RemoveEmptyEntries))
        {
            string line = raw.Trim();
            if (!line.Contains(":" + port)) continue;
            if (line.IndexOf("LISTENING", StringComparison.OrdinalIgnoreCase) < 0) continue;
            var parts = line.Split(new[] { ' ', '\t' }, StringSplitOptions.RemoveEmptyEntries);
            if (parts.Length < 5) continue;
            int pid;
            if (int.TryParse(parts[parts.Length - 1], out pid) && pid > 0) pids.Add(pid);
        }
        foreach (int pid in pids)
        {
            Console.WriteLine("  停止旧后端进程 pid=" + pid);
            RunCapture("taskkill.exe", "/PID " + pid + " /T /F");
        }
    }

    static bool WaitPortFree(int port, int timeoutMs)
    {
        int waited = 0;
        while (waited < timeoutMs)
        {
            // 以「健康接口不再应答」为主判据，TCP 是否 LISTENING 作辅助
            if (ProbeUptimeMs(port) < 0 && !PortBusy(port)) return true;
            System.Threading.Thread.Sleep(300);
            waited += 300;
        }
        return false;
    }

    /// <summary>端口上是否有程序在监听（连接超时按「未监听」处理，避免误判）</summary>
    static bool PortBusy(int port)
    {
        using (var c = new TcpClient())
        {
            try
            {
                var ar = c.BeginConnect("127.0.0.1", port, null, null);
                if (!ar.AsyncWaitHandle.WaitOne(500)) return false;
                c.EndConnect(ar);
                return true;
            }
            catch { return false; }
        }
    }

    /* ------------------------------------------------------------ 路径 */

    static string FindRoot()
    {
        var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var candidates = new List<string>();

        string env = Environment.GetEnvironmentVariable("STARNEST_HOME");
        if (!string.IsNullOrWhiteSpace(env)) candidates.Add(env.Trim().Trim('"'));

        var bases = new List<string>();
        try
        {
            string dir = AppDomain.CurrentDomain.BaseDirectory.TrimEnd('\\', '/');
            for (int i = 0; i < 5; i++)
            {
                bases.Add(dir);
                candidates.Add(dir);
                string parent = Path.GetDirectoryName(dir);
                if (string.IsNullOrEmpty(parent) || parent == dir) break;
                dir = parent;
            }
        }
        catch { }

        bases.Add(DefaultRoot);
        candidates.Add(DefaultRoot);
        // three-version repo (2026-11-30 restructure): root has desktop-amd / laptop-nvidia / universal
        // 选择顺序：STARNEST_PLATFORM 显式指定 → 按显卡厂商（有 nvidia-smi 当 N 卡）→ 另一个 → universal。
        // 注意：exe 放在某个版本目录里时，上面的「逐级向上」已经能定位到该目录，这里的顺序只在 exe 放仓库根时生效。
        string platform = (Environment.GetEnvironmentVariable("STARNEST_PLATFORM") ?? string.Empty).Trim().ToLowerInvariant();
        bool nvidia = false;
        try { nvidia = File.Exists(Path.Combine(Environment.SystemDirectory, "nvidia-smi.exe")); } catch { }
        var order = new List<string>();
        if (platform == "laptop-nvidia" || platform == "laptop" || platform == "nvidia") order.Add("laptop-nvidia");
        else if (platform == "desktop-amd" || platform == "desktop" || platform == "amd") order.Add("desktop-amd");
        order.Add(nvidia ? "laptop-nvidia" : "desktop-amd");
        order.Add(nvidia ? "desktop-amd" : "laptop-nvidia");
        order.Add("universal");
        foreach (string sub in order)
        {
            // exe 放在仓库根（父目录里没有 package.json）时：root\<版本> 才是真正项目目录
            foreach (string b in bases) candidates.Add(Path.Combine(b, sub));
        }

        foreach (string c in candidates)
        {
            if (string.IsNullOrWhiteSpace(c)) continue;
            string full;
            try { full = Path.GetFullPath(c); } catch { continue; }
            if (!seen.Add(full)) continue;
            if (File.Exists(Path.Combine(full, "package.json")) &&
                File.Exists(Path.Combine(full, "src", "server", "index.ts")))
            {
                return full;
            }
        }
        return null;
    }

    static string FindNode()
    {
        string env = Environment.GetEnvironmentVariable("STARNEST_NODE");
        if (!string.IsNullOrWhiteSpace(env) && File.Exists(env.Trim().Trim('"'))) return env.Trim().Trim('"');

        var candidates = new List<string>();
        try { candidates.Add(Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "node.exe")); } catch { }

        string where = RunCapture("where.exe", "node");
        if (!string.IsNullOrWhiteSpace(where))
        {
            foreach (string line in where.Split(new[] { '\r', '\n' }, StringSplitOptions.RemoveEmptyEntries))
            {
                candidates.Add(line.Trim());
            }
        }

        string pf = Environment.GetEnvironmentVariable("ProgramFiles") ?? @"C:\Program Files";
        string pf86 = Environment.GetEnvironmentVariable("ProgramFiles(x86)") ?? @"C:\Program Files (x86)";
        string localApp = Environment.GetEnvironmentVariable("LOCALAPPDATA") ?? "";
        string userProfile = Environment.GetEnvironmentVariable("USERPROFILE") ?? "";

        candidates.Add(Path.Combine(pf, "nodejs", "node.exe"));
        candidates.Add(Path.Combine(pf86, "nodejs", "node.exe"));
        if (!string.IsNullOrEmpty(localApp)) candidates.Add(Path.Combine(localApp, "Programs", "nodejs", "node.exe"));
        if (!string.IsNullOrEmpty(userProfile))
        {
            candidates.Add(Path.Combine(userProfile, ".dsh", "dsh-runtimes", "dsh-primary-runtime",
                "dependencies", "node", "bin", "node.exe"));
        }

        foreach (string c in candidates)
        {
            try { if (!string.IsNullOrWhiteSpace(c) && File.Exists(c)) return c; } catch { }
        }
        return null;
    }

    /* ------------------------------------------------------------ 构建 */

    static bool NeedBuild(string root)
    {
        string index = Path.Combine(root, "dist", "web", "index.html");
        if (!File.Exists(index)) return true;
        DateTime built = File.GetLastWriteTimeUtc(index);

        var watchDirs = new[] { Path.Combine(root, "src", "web"), Path.Combine(root, "src", "shared") };
        foreach (string d in watchDirs)
        {
            if (!Directory.Exists(d)) continue;
            try
            {
                foreach (string f in Directory.EnumerateFiles(d, "*", SearchOption.AllDirectories))
                {
                    if (File.GetLastWriteTimeUtc(f) > built) return true;
                }
            }
            catch { }
        }

        foreach (string name in new[] { "vite.config.ts", "tsconfig.json", "package.json", "index.html" })
        {
            string p = Path.Combine(root, name);
            try { if (File.Exists(p) && File.GetLastWriteTimeUtc(p) > built) return true; } catch { }
        }
        return false;
    }

    static int RunNode(string node, string root, string[] nodeArgs)
    {
        var psi = new ProcessStartInfo
        {
            FileName = node,
            Arguments = string.Join(" ", nodeArgs.Select(Quote)),
            WorkingDirectory = root,
            UseShellExecute = false,
            CreateNoWindow = false,
        };

        try
        {
            using (var p = Process.Start(psi))
            {
                p.WaitForExit();
                return p.ExitCode;
            }
        }
        catch (Exception err)
        {
            Console.WriteLine("  [错误] 启动失败：" + err.Message);
            return 1;
        }
    }

    /// <summary>Windows 命令行参数转义（路径里可能有空格）</summary>
    static string Quote(string arg)
    {
        if (string.IsNullOrEmpty(arg)) return "\"\"";
        if (arg.IndexOfAny(new[] { ' ', '\t', '"' }) < 0) return arg;
        var sb = new StringBuilder("\"");
        int backslashes = 0;
        foreach (char c in arg)
        {
            if (c == '\\') { backslashes++; sb.Append(c); continue; }
            if (c == '"')
            {
                sb.Append('\\', backslashes + 1);
                sb.Append('"');
                backslashes = 0;
                continue;
            }
            backslashes = 0;
            sb.Append(c);
        }
        sb.Append('\\', backslashes);
        sb.Append('"');
        return sb.ToString();
    }

    static string RunCapture(string file, string args)
    {
        try
        {
            var psi = new ProcessStartInfo(file, args)
            {
                UseShellExecute = false,
                RedirectStandardOutput = true,
                CreateNoWindow = true,
            };
            using (var p = Process.Start(psi))
            {
                string output = p.StandardOutput.ReadToEnd();
                p.WaitForExit(8000);
                return output;
            }
        }
        catch { return null; }
    }
}
