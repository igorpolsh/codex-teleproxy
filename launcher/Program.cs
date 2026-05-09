using System.Diagnostics;
using System.Net.Sockets;

const string DefaultDaemonHost = "127.0.0.1";
const string GlobalBypassFileName = "vscode-bypass.enabled";
const string LauncherEnvFileName = "launcher.env";

static string QuoteForLog(string value) => value.Contains(' ') ? $"\"{value}\"" : value;

static bool EnvFlag(string name)
{
    var value = Environment.GetEnvironmentVariable(name);
    return value is not null &&
        (value.Equals("1", StringComparison.OrdinalIgnoreCase) ||
         value.Equals("true", StringComparison.OrdinalIgnoreCase) ||
         value.Equals("yes", StringComparison.OrdinalIgnoreCase) ||
         value.Equals("on", StringComparison.OrdinalIgnoreCase));
}

static string GlobalBypassFile()
{
    var userProfile = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
    return Path.Combine(userProfile, ".codex-teleproxy", GlobalBypassFileName);
}

static string GlobalLauncherEnvFile()
{
    var userProfile = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
    return Path.Combine(userProfile, ".codex-teleproxy", LauncherEnvFileName);
}

static void LoadEnvFile(string path)
{
    if (!File.Exists(path))
    {
        return;
    }

    foreach (var rawLine in File.ReadAllLines(path))
    {
        var line = rawLine.Trim();
        if (line.Length == 0 || line.StartsWith('#'))
        {
            continue;
        }

        var separator = line.IndexOf('=');
        if (separator <= 0)
        {
            continue;
        }

        var name = line[..separator].Trim();
        var value = line[(separator + 1)..].Trim();
        if (name.Length == 0 || Environment.GetEnvironmentVariable(name) is not null)
        {
            continue;
        }

        Environment.SetEnvironmentVariable(name, value);
    }
}

static void LoadLauncherDefaults(string baseDir)
{
    LoadEnvFile(Path.Combine(baseDir, LauncherEnvFileName));
    LoadEnvFile(GlobalLauncherEnvFile());
}

static bool ShouldBypassTeleproxy(string baseDir)
{
    return EnvFlag("TELEPROXY_BYPASS") ||
        EnvFlag("TELEPROXY_DISABLED") ||
        File.Exists(GlobalBypassFile()) ||
        File.Exists(Path.Combine(baseDir, "teleproxy.disabled"));
}

static int CompareVersions(IReadOnlyList<int> left, IReadOnlyList<int> right)
{
    var length = Math.Max(left.Count, right.Count);
    for (var i = 0; i < length; i++)
    {
        var delta = (i < left.Count ? left[i] : 0) - (i < right.Count ? right[i] : 0);
        if (delta != 0)
        {
            return delta;
        }
    }

    return 0;
}

static IReadOnlyList<int> ExtensionVersion(string dir)
{
    var name = Path.GetFileName(dir);
    const string prefix = "openai.chatgpt-";
    const string suffix = "-win32-x64";
    if (!name.StartsWith(prefix, StringComparison.OrdinalIgnoreCase) ||
        !name.EndsWith(suffix, StringComparison.OrdinalIgnoreCase))
    {
        return [];
    }

    return name[prefix.Length..^suffix.Length]
        .Split('.', StringSplitOptions.RemoveEmptyEntries)
        .Select(part => int.TryParse(part, out var value) ? value : 0)
        .ToArray();
}

static string? FindLatestCodexExe()
{
    var userProfile = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
    var extensionsDir = Path.Combine(userProfile, ".vscode", "extensions");
    if (!Directory.Exists(extensionsDir))
    {
        return null;
    }

    return Directory
        .GetDirectories(extensionsDir, "openai.chatgpt-*-win32-x64")
        .Select(dir => new
        {
            Dir = dir,
            LastWriteTimeUtc = Directory.GetLastWriteTimeUtc(dir),
            Version = ExtensionVersion(dir),
            CodexExe = Path.Combine(dir, "bin", "windows-x86_64", "codex.exe"),
        })
        .Where(item => File.Exists(item.CodexExe))
        .OrderByDescending(item => item.Version, Comparer<IReadOnlyList<int>>.Create(CompareVersions))
        .ThenByDescending(item => item.LastWriteTimeUtc)
        .Select(item => item.CodexExe)
        .FirstOrDefault();
}

static bool IsTcpOpen(string host, int port)
{
    try
    {
        using var client = new TcpClient();
        var connect = client.ConnectAsync(host, port);
        return connect.Wait(TimeSpan.FromMilliseconds(500)) && client.Connected;
    }
    catch
    {
        return false;
    }
}

static void EnsureSshTunnel()
{
    if (Environment.GetEnvironmentVariable("TELEPROXY_SSH_AUTOSTART") != "1")
    {
        return;
    }

    var localHost = Environment.GetEnvironmentVariable("TELEPROXY_HOST") ?? DefaultDaemonHost;
    var portText = Environment.GetEnvironmentVariable("TELEPROXY_PORT") ?? "47873";
    if (!int.TryParse(portText, out var localPort))
    {
        localPort = 47873;
    }

    if (localHost != "127.0.0.1" && localHost != "localhost")
    {
        return;
    }

    var sshHost = Environment.GetEnvironmentVariable("TELEPROXY_SSH_HOST");
    if (string.IsNullOrWhiteSpace(sshHost))
    {
        Console.Error.WriteLine("[codex-teleproxy-launcher] TELEPROXY_SSH_HOST is required when TELEPROXY_SSH_AUTOSTART=1.");
        return;
    }
    var remotePortText = Environment.GetEnvironmentVariable("TELEPROXY_SSH_REMOTE_PORT") ?? portText;
    if (!int.TryParse(remotePortText, out var remotePort))
    {
        remotePort = localPort;
    }
    var controlPortText = Environment.GetEnvironmentVariable("TELEPROXY_CONTROL_PORT") ?? (localPort + 1).ToString();
    if (!int.TryParse(controlPortText, out var controlPort))
    {
        controlPort = localPort + 1;
    }
    var remoteControlPortText = Environment.GetEnvironmentVariable("TELEPROXY_SSH_REMOTE_CONTROL_PORT") ?? controlPortText;
    if (!int.TryParse(remoteControlPortText, out var remoteControlPort))
    {
        remoteControlPort = controlPort;
    }

    var forwards = new List<string>();
    if (!IsTcpOpen("127.0.0.1", localPort))
    {
        forwards.Add($"{localPort}:127.0.0.1:{remotePort}");
    }
    if (!IsTcpOpen("127.0.0.1", controlPort))
    {
        forwards.Add($"{controlPort}:127.0.0.1:{remoteControlPort}");
    }
    if (forwards.Count == 0)
    {
        return;
    }

    var sshExe = Environment.GetEnvironmentVariable("TELEPROXY_SSH_EXE") ?? "ssh.exe";
    var startInfo = new ProcessStartInfo
    {
        FileName = sshExe,
        UseShellExecute = false,
        CreateNoWindow = true,
        RedirectStandardInput = false,
        RedirectStandardOutput = false,
        RedirectStandardError = false,
    };
    startInfo.ArgumentList.Add("-N");
    startInfo.ArgumentList.Add("-o");
    startInfo.ArgumentList.Add("ExitOnForwardFailure=yes");
    startInfo.ArgumentList.Add("-o");
    startInfo.ArgumentList.Add("ServerAliveInterval=30");
    foreach (var forward in forwards)
    {
        startInfo.ArgumentList.Add("-L");
        startInfo.ArgumentList.Add(forward);
    }
    startInfo.ArgumentList.Add(sshHost);

    try
    {
        Process.Start(startInfo);
    }
    catch (Exception ex)
    {
        Console.Error.WriteLine($"[codex-teleproxy-launcher] Failed to start SSH tunnel through {sshHost}: {ex.Message}");
        return;
    }

    for (var i = 0; i < 20; i++)
    {
        if (forwards.All(forward =>
            {
                var forwardedLocalPort = int.Parse(forward.Split(':', 2)[0]);
                return IsTcpOpen("127.0.0.1", forwardedLocalPort);
            }))
        {
            return;
        }
        Thread.Sleep(250);
    }

    Console.Error.WriteLine($"[codex-teleproxy-launcher] SSH tunnel to {sshHost} did not open all requested local forwards yet; proxy will keep retrying.");
}

var baseDir = AppContext.BaseDirectory;
LoadLauncherDefaults(baseDir);

var configuredRoot = Environment.GetEnvironmentVariable("TELEPROXY_ROOT");
var projectRoot = string.IsNullOrWhiteSpace(configuredRoot)
    ? Path.GetFullPath(Path.Combine(baseDir, "..", ".."))
    : Path.GetFullPath(configuredRoot);
var proxyJs = Path.Combine(projectRoot, "dist", "proxy.js");
if (!File.Exists(proxyJs))
{
    Console.Error.WriteLine($"[codex-teleproxy-launcher] Missing proxy script: {proxyJs}");
    return 1;
}

var realCodex = Environment.GetEnvironmentVariable("CODEX_REAL_CLI");
if (string.IsNullOrWhiteSpace(realCodex))
{
    realCodex = FindLatestCodexExe();
}

if (string.IsNullOrWhiteSpace(realCodex) || !File.Exists(realCodex))
{
    Console.Error.WriteLine("[codex-teleproxy-launcher] Could not find Codex CLI under %USERPROFILE%\\.vscode\\extensions.");
    return 1;
}

if (ShouldBypassTeleproxy(baseDir))
{
    Console.Error.WriteLine("[codex-teleproxy-launcher] Teleproxy bypass enabled; starting Codex directly.");
    var directStartInfo = new ProcessStartInfo
    {
        FileName = realCodex,
        UseShellExecute = false,
        RedirectStandardInput = false,
        RedirectStandardOutput = false,
        RedirectStandardError = false,
    };
    foreach (var arg in args)
    {
        directStartInfo.ArgumentList.Add(arg);
    }

    try
    {
        using var directChild = Process.Start(directStartInfo);
        if (directChild is null)
        {
            Console.Error.WriteLine("[codex-teleproxy-launcher] Failed to start Codex directly.");
            return 1;
        }

        directChild.WaitForExit();
        return directChild.ExitCode;
    }
    catch (Exception ex)
    {
        Console.Error.WriteLine($"[codex-teleproxy-launcher] Failed to start Codex directly from {QuoteForLog(realCodex)}: {ex.Message}");
        return 1;
    }
}

EnsureSshTunnel();

var startInfo = new ProcessStartInfo
{
    FileName = Environment.GetEnvironmentVariable("NODE_EXE") ?? "node.exe",
    UseShellExecute = false,
    RedirectStandardInput = false,
    RedirectStandardOutput = false,
    RedirectStandardError = false,
};

startInfo.Environment["CODEX_REAL_CLI"] = realCodex;
if (string.IsNullOrWhiteSpace(Environment.GetEnvironmentVariable("TELEPROXY_HOST")))
{
    startInfo.Environment["TELEPROXY_HOST"] = DefaultDaemonHost;
}
if (string.IsNullOrWhiteSpace(Environment.GetEnvironmentVariable("TELEPROXY_SSH_AUTOSTART")))
{
    startInfo.Environment["TELEPROXY_SSH_AUTOSTART"] = "0";
}
startInfo.ArgumentList.Add(proxyJs);
foreach (var arg in args)
{
    startInfo.ArgumentList.Add(arg);
}

try
{
    using var child = Process.Start(startInfo);
    if (child is null)
    {
        Console.Error.WriteLine("[codex-teleproxy-launcher] Failed to start node proxy process.");
        return 1;
    }

    child.WaitForExit();
    return child.ExitCode;
}
catch (Exception ex)
{
    Console.Error.WriteLine($"[codex-teleproxy-launcher] Failed to start {QuoteForLog(startInfo.FileName)} {QuoteForLog(proxyJs)}: {ex.Message}");
    return 1;
}
