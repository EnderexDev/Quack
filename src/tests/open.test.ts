import test from "node:test";
import assert from "node:assert/strict";
import { windowsDetachedLaunchArgs, windowsLaunchable, windowsShellOpenScript } from "../util/open.js";

const decode = (args: string[]) => Buffer.from(args[args.indexOf("-EncodedCommand") + 1], "base64").toString("utf16le");
/** The script the WMI-created PowerShell runs, from the outer script's CommandLine */
const innerOf = (outer: string) => Buffer.from(/-EncodedCommand ([A-Za-z0-9+/=]+)'/.exec(outer)![1], "base64").toString("utf16le");
const targetIn = (script: string) => Buffer.from(/FromBase64String\('([^']*)'\)/.exec(script)![1], "base64").toString("utf8");

test("on Windows the app is started by WMI, outside the job of whoever ran quack open", () => {
  // A Studio started as a child died with the AI session that ran `quack open` (Exxo, 12/12/26)
  const uri = "roblox-studio:1+task:EditPlace+placeId:18849687932+universeId:0";
  const outer = decode(windowsDetachedLaunchArgs(uri));
  assert.match(outer, /Invoke-CimMethod -ClassName Win32_Process -MethodName Create/);
  assert.match(outer, /CommandLine = 'powershell\.exe -NoProfile -NonInteractive -WindowStyle Hidden -EncodedCommand /);
  assert.match(outer, /if \(\$r\.ReturnValue -ne 0\) \{ exit 1 \}/, "a refused create is an error, never a start inside the job");
  assert.match(outer, /WaitForExit\(15000\) -and \$p\.ExitCode -ne 0\) \{ exit 2 \}/, "ShellExecute's failure reaches the caller");
  const inner = innerOf(outer);
  assert.equal(inner, windowsShellOpenScript(uri));
  // ShellExecuteEx (Unicode): no cmd, which expands %VAR% in quotes; no rundll32 url.dll, which is ANSI
  assert.match(inner, /UseShellExecute = \$true/);
  assert.doesNotMatch(outer + inner, /cmd|rundll32/);
  assert.equal(targetIn(inner), uri);
});

test("every character of the target reaches Windows unchanged, never as PowerShell syntax", () => {
  for (const target of [
    String.raw`C:\Users\O'Neil\place.rbxl`,
    String.raw`C:\100%USERPROFILE%\a.rbxl`,
    String.raw`C:\a"b.rbxl`,
    "C:/Places/‘curly’ $(Get-Date) `tick` [x].rbxl",
    "C:/Places/漢字/place.rbxl",
  ]) {
    assert.equal(windowsLaunchable(target), true);
    assert.equal(targetIn(innerOf(decode(windowsDetachedLaunchArgs(target)))), target);
  }
});

test("a line break, which would end the command line, is refused", () => {
  assert.equal(windowsLaunchable("C:/a\nb.rbxl"), false);
  assert.equal(windowsLaunchable(""), false);
  assert.throws(() => windowsDetachedLaunchArgs("C:/a\r\nb.rbxl"), /line break/);
});
