export interface ServiceScript {
  scriptName: string;
  type?: "script" | "service";
  lifecycle: "running" | "stopped";
  terminalId?: string | null;
  tunnel?: { providerId: string } | null;
}

export interface TunnelOpener {
  open(workspaceId: string, scriptName: string): Promise<void>;
}

interface Entry {
  /** One run of the service. A restart gets a new terminal, and so a fresh share. */
  run: string;
  state: "opening" | "shared" | "left-alone";
  timer: ReturnType<typeof setTimeout> | null;
}

const FIRST_RETRY_MS = 1_000;
const MAX_RETRY_MS = 15_000;

/**
 * Shares each service once per run. It never touches a service that already has a tunnel, and it
 * doesn't share again after someone stops the tunnel while the service keeps running.
 */
export class AutoShare {
  private readonly entries = new Map<string, Entry>();
  private stopped = false;
  private readonly opener: TunnelOpener;
  private readonly log: (message: string) => void;
  private readonly firstRetryMs: number;

  constructor(opener: TunnelOpener, log: (message: string) => void, firstRetryMs = FIRST_RETRY_MS) {
    this.opener = opener;
    this.log = log;
    this.firstRetryMs = firstRetryMs;
  }

  /** Takes the complete script list of one workspace. */
  update(workspaceId: string, scripts: readonly ServiceScript[]): void {
    if (this.stopped) return;
    const running = new Set<string>();

    for (const script of scripts) {
      if (script.type !== "service" || script.lifecycle !== "running") continue;
      const key = `${workspaceId}\n${script.scriptName}`;
      running.add(key);

      const run = script.terminalId ?? "";
      const entry = this.entries.get(key);
      if (entry?.run === run) {
        if (entry.state === "shared" && !script.tunnel) entry.state = "left-alone";
        continue;
      }

      this.forget(key);
      const next: Entry = { run, state: script.tunnel ? "shared" : "opening", timer: null };
      this.entries.set(key, next);
      if (!script.tunnel) void this.open(workspaceId, script.scriptName, next, this.firstRetryMs);
    }

    for (const key of [...this.entries.keys()]) {
      if (key.startsWith(`${workspaceId}\n`) && !running.has(key)) this.forget(key);
    }
  }

  stop(): void {
    this.stopped = true;
    for (const key of [...this.entries.keys()]) this.forget(key);
  }

  private forget(key: string): void {
    const entry = this.entries.get(key);
    if (entry?.timer) clearTimeout(entry.timer);
    this.entries.delete(key);
  }

  private async open(workspaceId: string, scriptName: string, entry: Entry, retryMs: number): Promise<void> {
    const key = `${workspaceId}\n${scriptName}`;
    const isCurrent = () => !this.stopped && this.entries.get(key) === entry;
    try {
      await this.opener.open(workspaceId, scriptName);
      if (isCurrent()) entry.state = "shared";
    } catch (error) {
      if (!isCurrent()) return;
      // Normal right after a start: the dev server isn't accepting connections yet.
      if (retryMs === MAX_RETRY_MS) this.log(`${scriptName}: ${error instanceof Error ? error.message : error}`);
      entry.timer = setTimeout(() => {
        entry.timer = null;
        void this.open(workspaceId, scriptName, entry, Math.min(retryMs * 2, MAX_RETRY_MS));
      }, retryMs);
    }
  }
}
