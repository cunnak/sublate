import { spawn, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";

import { isWindowsPlatform } from "./platform";

export interface JobObjectLog {
  (level: "info" | "warn" | "error", message: string): void;
}

/**
 * Win32 Job Object keeper.
 *
 * Node cannot call CreateJobObject directly without a native addon, so a small
 * PowerShell helper owns the job handle (job-object.ps1 uses P/Invoke:
 * CreateJobObject + SetInformationJobObject(JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE)
 * + AssignProcessToJobObject). The Electron main process keeps the helper's
 * stdin pipe open for its entire lifetime. If the main process is killed, the
 * pipe closes, the helper exits, the last job handle closes and Windows kills
 * every process assigned to the job (the Python sidecar and its children).
 */
export class JobObjectKeeper {
  private helper: ChildProcess | null = null;
  private log: JobObjectLog;
  private scriptPath: string;
  private disposed = false;
  helperPid: number | null = null;
  assignedPid: number | null = null;
  ready = false;

  constructor(scriptPath: string, log?: JobObjectLog) {
    this.scriptPath = scriptPath;
    this.log = log ?? ((level, message) => console.log(`[job-object:${level}] ${message}`));
  }

  static get supported(): boolean {
    // 预埋 4：平台判断统一走 electron/platform 的语义函数，业务模块不再自写平台名。
    return isWindowsPlatform();
  }

  async attach(targetPid: number): Promise<void> {
    if (!JobObjectKeeper.supported) {
      this.log("warn", "job objects are only available on Windows; skipping");
      return;
    }
    if (!fs.existsSync(this.scriptPath)) {
      throw new Error(`job-object.ps1 not found at ${this.scriptPath}`);
    }
    const helper = spawn(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        this.scriptPath,
        "-TargetPid",
        String(targetPid),
      ],
      { stdio: ["pipe", "pipe", "pipe"], windowsHide: true },
    );
    this.helper = helper;
    this.helperPid = helper.pid ?? null;

    let stderr = "";
    helper.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
      if (stderr.length > 8192) stderr = stderr.slice(-8192);
    });

    await new Promise<void>((resolve, reject) => {
      let stdout = "";
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error(`job-object helper did not become ready in 15s: ${stderr.trim()}`));
      }, 15_000);
      const onData = (chunk: Buffer) => {
        stdout += chunk.toString("utf8");
        if (stdout.includes("READY")) {
          cleanup();
          this.ready = true;
          this.assignedPid = targetPid;
          this.log("info", `job object ready for pid ${targetPid} (helper pid ${helper.pid})`);
          resolve();
        }
      };
      const onExit = (code: number | null) => {
        cleanup();
        reject(new Error(`job-object helper exited early (code ${code}): ${stderr.trim()}`));
      };
      const cleanup = () => {
        clearTimeout(timer);
        helper.stdout?.off("data", onData);
        helper.off("exit", onExit);
      };
      helper.stdout?.on("data", onData);
      helper.once("exit", onExit);
    });

    helper.once("exit", (code) => {
      this.ready = false;
      if (!this.disposed) {
        this.log("warn", `job-object helper exited (code ${code}); sidecar is no longer job-bound`);
      }
    });
  }

  /** Assign a process and every current descendant (venv python.exe may be a launcher). */
  assignTree(rootPid: number): void {
    if (!this.helper?.stdin || !this.ready) {
      this.log("warn", `cannot assign process tree ${rootPid}: job helper not ready`);
      return;
    }
    this.helper.stdin.write(`ASSIGN_TREE ${rootPid}\n`);
  }

  assign(pid: number): void {
    if (!this.helper?.stdin || !this.ready) {
      this.log("warn", `cannot assign pid ${pid}: job helper not ready`);
      return;
    }
    this.helper.stdin.write(`ASSIGN ${pid}\n`);
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    if (!this.helper) return;
    try {
      this.helper.stdin?.write("EXIT\n");
      this.helper.stdin?.end();
    } catch {
      /* ignore */
    }
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        try {
          this.helper?.kill();
        } catch {
          /* ignore */
        }
        resolve();
      }, 2000);
      this.helper?.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
    });
    this.helper = null;
  }
}