import { spawn } from "node:child_process";

/**
 * Quack: on Windows the app is started by WMI (Win32_Process.Create), so it is not a child of
 * this process. A child stays in the job object of whoever ran `quack open`, and an AI session
 * that ends takes its whole job down with it: on 12/12/26 each Studio of the Exxo place closed
 * in the same second as the session that had opened it (six times in 25 minutes).
 */
const encodedCommand = (script: string) => Buffer.from(script, "utf16le").toString("base64");

/**
 * Opens the target with the shell's default app (ShellExecuteEx, Unicode). No cmd: it expands
 * %VAR% even inside quotes; no rundll32 url.dll: it takes the path in the ANSI code page and a
 * name outside it does not open. The target arrives as Base64, never as PowerShell syntax.
 */
export function windowsShellOpenScript(target: string): string {
  const encoded = Buffer.from(target, "utf8").toString("base64");
  return [
    "$ErrorActionPreference = 'Stop'",
    `$target = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encoded}'))`,
    "$info = New-Object System.Diagnostics.ProcessStartInfo",
    "$info.FileName = $target",
    "$info.UseShellExecute = $true",
    "[void][System.Diagnostics.Process]::Start($info)",
  ].join("\n");
}

/** Has WMI run a hidden PowerShell with windowsShellOpenScript: neither is a child of this process */
function windowsLaunchScript(target: string): string {
  const inner = `powershell.exe -NoProfile -NonInteractive -WindowStyle Hidden -EncodedCommand ${encodedCommand(windowsShellOpenScript(target))}`;
  return [
    "$ErrorActionPreference = 'Stop'",
    "$si = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ ShowWindow = [uint16]0 }",
    `$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = '${inner}'; ProcessStartupInformation = $si }`,
    // 1: WMI refused to create it
    "if ($r.ReturnValue -ne 0) { exit 1 }",
    // The inner PowerShell's own result (ShellExecute refused: no app for it, no such file) is 2.
    // Read while it runs; one that already finished before this line counts as opened.
    "$p = Get-Process -Id $r.ProcessId -ErrorAction SilentlyContinue",
    "if ($p) { $null = $p.Handle; if ($p.WaitForExit(15000) -and $p.ExitCode -ne 0) { exit 2 } }",
    "exit 0",
  ].join("\n");
}

/** A line break would end the command line; nothing else in a path or URI changes on the way */
export function windowsLaunchable(target: string): boolean {
  return target.length > 0 && !/[\r\n\0]/.test(target);
}

/** The PowerShell -EncodedCommand argument that opens `target` outside this process's job */
export function windowsDetachedLaunchArgs(target: string): string[] {
  if (!windowsLaunchable(target)) throw new Error(`cannot open a target with a line break: ${JSON.stringify(target)}`);
  return ["-NoProfile", "-NonInteractive", "-EncodedCommand", encodedCommand(windowsLaunchScript(target))];
}

/**
 * Opens the target outside this process's job, or says why not. Never falls back to a child: a
 * Studio in an AI session's job closes when the session ends, unsaved work and all.
 */
function launchOutsideJob(target: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn("powershell.exe", windowsDetachedLaunchArgs(target), { windowsHide: true, stdio: "ignore" });
    const timer = setTimeout(() => {
      child.kill();
      // WMI may have started it already: a second start could open a second Studio, which
      // closes the place in the first
      reject(new Error(`Windows took over 40 s to start ${target}; it may still open, so it was not started a second time`));
    }, 40_000);
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(new Error(`could not run PowerShell to open ${target}: ${error.message}`));
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else if (code === 2) reject(new Error(`Windows could not open ${target} (no app for it, or it does not exist)`));
      else reject(new Error(`Windows refused to start the opener for ${target} through WMI (exit ${code}); open it by hand`));
    });
  });
}

/** Opens a file or a URI (roblox-studio:...) with whatever the system has for it */
export async function openWithDefaultApp(target: string): Promise<void> {
  if (process.platform === "win32") {
    if (!windowsLaunchable(target)) throw new Error(`cannot open a target with a line break: ${JSON.stringify(target)}`);
    return launchOutsideJob(target);
  }
  return new Promise((resolvePromise, rejectPromise) => {
    const currentPlatform = process.platform;

    const argsByPlatform: Record<string, string[]> = {
      darwin: [target],
      linux: [target],
    };

    const commandByPlatform: Record<string, string> = {
      darwin: "open",
      linux: "xdg-open",
    };

    const commandName = commandByPlatform[currentPlatform];
    const commandArgs = argsByPlatform[currentPlatform];

    if (!commandName || !commandArgs) {
      rejectPromise(new Error(`Unsupported platform: ${currentPlatform}`));
      return;
    }

    const child = spawn(commandName, commandArgs, {
      detached: true,
      stdio: "ignore",
    });

    child.on("error", (error: NodeJS.ErrnoException) => {
      if (currentPlatform === "linux" && error.code === "ENOENT") {
        rejectPromise(
          new Error(
            "Could not open target because 'xdg-open' is not installed. Install it (i.e: 'sudo apt install xdg-utils' or 'sudo dnf install xdg-utils') and try again.",
          ),
        );
        return;
      }

      rejectPromise(error);
    });

    // Quack: settled once the process really started, so a spawn error (no xdg-open) rejects
    child.once("spawn", () => {
      child.unref();
      resolvePromise();
    });
  });
}
