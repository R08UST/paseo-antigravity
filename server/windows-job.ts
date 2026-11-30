import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Windows has no process groups, and an orphaned grandchild loses its parent link,
// so tree walks (taskkill /T) miss it. Instead a tiny helper puts itself in a Job
// Object with KILL_ON_JOB_CLOSE and launches the CLI inside it. Every descendant
// inherits the job, so terminating the helper, or the helper exiting after the CLI
// does, kills the whole tree, orphans included.
const source = String.raw`
using System; using System.Diagnostics; using System.Runtime.InteropServices;
public static class PaseoJob {
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern IntPtr CreateJobObject(IntPtr a, string n);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetInformationJobObject(IntPtr h, int c, ref Ext i, int l);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool AssignProcessToJobObject(IntPtr j, IntPtr p);
  [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
  struct Basic { public long A, B; public uint LimitFlags; public UIntPtr C, D; public uint E; public UIntPtr F; public uint G, H; }
  struct Io { public ulong A, B, C, D, E, F; }
  struct Ext { public Basic Basic; public Io Io; public UIntPtr P1, P2, P3, P4; }
  public static int Main() {
    var job = CreateJobObject(IntPtr.Zero, null);
    var info = new Ext(); info.Basic.LimitFlags = 0x2000; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
    if (job == IntPtr.Zero || !SetInformationJobObject(job, 9, ref info, Marshal.SizeOf(info)) || !AssignProcessToJobObject(job, GetCurrentProcess()))
      return ${0x2330}; // job setup failed
    Process p;
    // No redirection: the CLI inherits the helper's stdio pipes directly.
    var file = Environment.GetEnvironmentVariable("PASEO_JOB_FILE"); var args = Environment.GetEnvironmentVariable("PASEO_JOB_ARGS");
    // Keep the launch parameters out of the CLI's inherited environment.
    Environment.SetEnvironmentVariable("PASEO_JOB_FILE", null); Environment.SetEnvironmentVariable("PASEO_JOB_ARGS", null);
    try { p = Process.Start(new ProcessStartInfo(file, args) { UseShellExecute = false }); }
    catch (System.ComponentModel.Win32Exception) { return ${0x2331}; } // CLI could not start
    p.WaitForExit();
    return p.ExitCode; // Exiting closes the job handle and kills leftover descendants.
  }
}`;
export const JOB_SETUP_FAILED = 0x2330;
export const JOB_START_FAILED = 0x2331;

let helper: string | undefined;
// Compiled once per source version into the per-user temp dir (~1s, plus a one-time
// Defender scan); later spawns cost ~60ms. Only that first compile blocks the plugin loop.
function ensureHelper(): string {
  if (helper && existsSync(helper)) return helper;
  const hash = createHash("sha256").update(source).digest("hex").slice(0, 12);
  const target = join(tmpdir(), `paseo-antigravity-job-${hash}.exe`);
  if (!existsSync(target)) {
    // Must end in .exe: Add-Type derives the assembly from the file name, and a
    // non-.exe name yields "not a valid application for this OS platform".
    const partial = join(tmpdir(), `paseo-antigravity-job-${hash}-${process.pid}.exe`);
    const r = spawnSync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command",
        "Add-Type -TypeDefinition $env:PASEO_JOB_SRC -OutputAssembly $env:PASEO_JOB_OUT -OutputType ConsoleApplication"],
      { env: { ...process.env, PASEO_JOB_SRC: source, PASEO_JOB_OUT: partial }, windowsHide: true, timeout: 60000 },
    );
    if (r.status !== 0 || !existsSync(partial)) {
      rmSync(partial, { force: true });
      throw new Error("Failed to prepare Windows process cleanup (Job Object helper compile failed).");
    }
    try {
      renameSync(partial, target);
    } catch {
      // A concurrent compile won the rename; its identical output is fine.
      rmSync(partial, { force: true });
    }
  }
  return (helper = target);
}

/** Quote one argument per CommandLineToArgvW rules. */
export function quoteWindowsArg(arg: string): string {
  if (arg && !/[\s"]/.test(arg)) return arg;
  return `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1")}"`;
}

export function windowsJobLaunch(command: string, args: readonly string[]) {
  return {
    command: ensureHelper(),
    args: [] as string[],
    env: { PASEO_JOB_FILE: command, PASEO_JOB_ARGS: args.map(quoteWindowsArg).join(" ") },
  };
}
