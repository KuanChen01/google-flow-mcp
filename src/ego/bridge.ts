import { spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { FlowConfig } from "../config.js";

export interface EgoProfileInfo {
  id: string;
  name: string;
  isDefault: boolean;
}

export interface EgoSpaceInfo {
  spaceId: number;
  spaceName: string;
  ownership: string;
  profileId?: string;
  profileName?: string;
}

export interface EgoFlowTabResult {
  label: string;
  targetId: string;
  openedBy: string;
  url: string;
  title: string;
  space: EgoSpaceInfo;
  createdSpace: boolean;
  availableProfiles: EgoProfileInfo[];
}

export interface EgoFinishSpaceRpcResult {
  finished: boolean;
  spaceName?: string;
  spaceId?: number;
  keep?: "all" | string[];
  closed?: boolean;
  ownership?: string;
  reason?: string;
}

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

function getWorkerScriptUrl(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const workerPath = path.resolve(here, "worker.js");
  return pathToFileURL(workerPath).href;
}

export class EgoBridge {
  private server: net.Server | null = null;
  private socket: net.Socket | null = null;
  private child: ChildProcess | null = null;
  private connectPromise: Promise<void> | null = null;
  private nextId = 1;
  private readonly pending = new Map<number, PendingRpc>();
  private exitListener: (() => void) | null = null;

  constructor(private readonly config: FlowConfig) {}

  isConnected(): boolean {
    return Boolean(this.socket && !this.socket.destroyed && this.child && this.child.exitCode === null);
  }

  private ensureExitCleanup(): void {
    if (this.exitListener) return;
    this.exitListener = () => {
      this.closeSync();
    };
    process.once("exit", this.exitListener);
  }

  private detachExitCleanup(): void {
    if (!this.exitListener) return;
    process.off("exit", this.exitListener);
    this.exitListener = null;
  }

  private rejectAllPending(reason: string): void {
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(new Error(reason));
      this.pending.delete(id);
    }
  }

  private teardown(reason?: string): void {
    this.detachExitCleanup();
    if (this.socket) {
      try {
        this.socket.destroy();
      } catch {
        // ignore
      }
      this.socket = null;
    }
    if (this.server) {
      try {
        this.server.close();
        this.server.unref();
      } catch {
        // ignore
      }
      this.server = null;
    }
    if (this.child) {
      const child = this.child;
      this.child = null;
      try {
        child.stdout?.destroy();
        child.stderr?.destroy();
      } catch {
        // ignore
      }
      if (child.exitCode === null) {
        try {
          child.kill();
        } catch {
          // ignore
        }
      }
      try {
        child.unref();
      } catch {
        // ignore
      }
    }
    if (reason) {
      this.rejectAllPending(reason);
    }
  }

  private closeSync(): void {
    this.teardown("Ego bridge closed.");
  }

  async close(): Promise<void> {
    this.connectPromise = null;
    this.teardown("Ego bridge closed.");
  }

  private async spawnAndConnectOnce(timeoutMs = 15_000): Promise<void> {
    const egoBrowserPath = this.config.egoBrowserPath;
    if (!egoBrowserPath || !fs.existsSync(egoBrowserPath)) {
      throw new Error(
        `ego-browser executable not found (${egoBrowserPath || "unset"}). Install ego lite or set FLOW_EGO_BROWSER_PATH.`,
      );
    }

    this.ensureExitCleanup();
    const token = crypto.randomBytes(24).toString("hex");
    const server = net.createServer();
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", reject);
        resolve();
      });
    });

    const address = server.address();
    if (!address || typeof address === "string") {
      server.close();
      throw new Error("Failed to bind local Ego bridge TCP port.");
    }
    const port = address.port;
    const workerUrl = getWorkerScriptUrl();
    const bootstrapCode = `globalThis.__FLOW_EGO_BOOTSTRAP__=${JSON.stringify({ port, token })};await import(${JSON.stringify(workerUrl)});`;

    const args: string[] = [];
    if (this.config.egoServerName) {
      args.push(`--ego-server-name=${this.config.egoServerName}`);
    }
    args.push("nodejs", "-e", bootstrapCode);

    const child = spawn(egoBrowserPath, args, {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });

    let stderrLog = "";
    child.stderr?.on("data", (d) => {
      if (stderrLog.length < 4000) stderrLog += d.toString();
    });

    try {
      const authedSocket = await new Promise<net.Socket>((resolve, reject) => {
        let settled = false;
        const finish = (err?: Error, sock?: net.Socket) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          server.off("connection", onConn);
          child.off("exit", onExit);
          child.off("error", onError);
          if (err) reject(err);
          else if (sock) resolve(sock);
        };

        const timer = setTimeout(() => {
          finish(
            new Error(
              `Timed out waiting for ego-browser worker handshake after ${Math.round(timeoutMs / 1000)}s.${stderrLog ? ` stderr: ${stderrLog.trim().slice(0, 400)}` : ""}`,
            ),
          );
        }, timeoutMs);
        timer.unref();

        const onError = (err: Error) => finish(err);
        const onExit = (code: number | null) => {
          finish(
            new Error(
              `ego-browser worker exited early (code=${code ?? "null"}).${stderrLog ? ` ${stderrLog.trim().slice(0, 400)}` : ""}`,
            ),
          );
        };

        const onConn = (sock: net.Socket) => {
          sock.setNoDelay(true);
          sock.setEncoding("utf8");
          let buf = "";
          const onData = (chunk: string) => {
            buf += chunk;
            const nl = buf.indexOf("\n");
            if (nl === -1) return;
            const firstLine = buf.slice(0, nl).trim();
            const remainder = buf.slice(nl + 1);
            sock.off("data", onData);
            try {
              const msg = JSON.parse(firstLine) as { type?: string; token?: string };
              if (msg.type !== "auth" || msg.token !== token) {
                sock.destroy();
                return;
              }
            } catch {
              sock.destroy();
              return;
            }
            if (remainder) {
              sock.unshift(remainder);
            }
            finish(undefined, sock);
          };
          sock.on("data", onData);
        };

        server.on("connection", onConn);
        child.once("error", onError);
        child.once("exit", onExit);
      });

      this.server = server;
      this.child = child;
      this.socket = authedSocket;

      let readBuffer = "";
      authedSocket.on("data", (chunk: string) => {
        readBuffer += chunk;
        let idx: number;
        while ((idx = readBuffer.indexOf("\n")) !== -1) {
          const line = readBuffer.slice(0, idx).trim();
          readBuffer = readBuffer.slice(idx + 1);
          if (!line) continue;
          let msg: { id?: number; ok?: boolean; result?: unknown; error?: string; code?: string };
          try {
            msg = JSON.parse(line);
          } catch {
            continue;
          }
          if (typeof msg.id !== "number") continue;
          const entry = this.pending.get(msg.id);
          if (!entry) continue;
          this.pending.delete(msg.id);
          clearTimeout(entry.timer);
          if (msg.ok) {
            entry.resolve(msg.result);
          } else {
            const err = new Error(msg.error || "Ego worker RPC failed.") as Error & { code?: string };
            if (msg.code) err.code = msg.code;
            entry.reject(err);
          }
        }
      });

      const handleDisconnect = () => {
        if (this.socket === authedSocket) {
          this.teardown("Ego browser worker disconnected.");
        }
      };
      authedSocket.once("close", handleDisconnect);
      authedSocket.once("error", handleDisconnect);
      child.once("exit", handleDisconnect);
    } catch (err) {
      try {
        server.close();
      } catch {
        // ignore
      }
      if (child.exitCode === null) {
        try {
          child.kill();
        } catch {
          // ignore
        }
      }
      throw err;
    }
  }

  private launchEgoApp(): void {
    const appPath = this.config.egoAppPath;
    if (!appPath || !fs.existsSync(appPath)) {
      throw new Error(
        `ego lite is not running and ego executable was not found (${appPath || "unset"}). Open ego lite manually or set FLOW_EGO_APP_PATH.`,
      );
    }
    const child = spawn(appPath, [], {
      detached: true,
      stdio: "ignore",
      windowsHide: false,
    });
    child.unref();
  }

  async ensureConnected(autoLaunch = true): Promise<void> {
    if (this.isConnected()) return;
    if (this.connectPromise) return this.connectPromise;

    this.connectPromise = (async () => {
      try {
        await this.spawnAndConnectOnce(12_000);
        // Verify Ego daemon actually responds to profiles()
        await this.callRaw("profiles", {}, 8_000);
        return;
      } catch (firstErr) {
        this.teardown();
        if (!autoLaunch || !this.config.egoAppPath) {
          throw firstErr;
        }
      }

      // Auto-launch ego lite and retry until the Ego browser service comes online
      this.launchEgoApp();
      const deadline = Date.now() + 25_000;
      let lastErr: unknown;
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 700));
        try {
          await this.spawnAndConnectOnce(8_000);
          await this.callRaw("profiles", {}, 6_000);
          return;
        } catch (err) {
          lastErr = err;
          this.teardown();
        }
      }
      throw new Error(
        `Launched ego lite (${this.config.egoAppPath}), but ego-browser service did not become ready within 25s. Last error: ${lastErr instanceof Error ? lastErr.message : String(lastErr)}`,
      );
    })().finally(() => {
      this.connectPromise = null;
    });

    return this.connectPromise;
  }

  private callRaw<T>(method: string, params: Record<string, unknown>, timeoutMs = 60_000): Promise<T> {
    if (!this.socket || this.socket.destroyed) {
      return Promise.reject(new Error("Ego bridge is not connected."));
    }
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Ego bridge RPC "${method}" timed out after ${Math.round(timeoutMs / 1000)}s.`));
      }, timeoutMs);
      timer.unref();
      this.pending.set(id, {
        resolve: (v) => resolve(v as T),
        reject,
        timer,
      });
      this.socket!.write(`${JSON.stringify({ id, method, params })}\n`);
    });
  }

  async call<T>(
    method: string,
    params: Record<string, unknown> = {},
    options: { timeoutMs?: number; autoLaunch?: boolean } = {},
  ): Promise<T> {
    await this.ensureConnected(options.autoLaunch ?? true);
    return this.callRaw<T>(method, params, options.timeoutMs ?? 60_000);
  }
}
