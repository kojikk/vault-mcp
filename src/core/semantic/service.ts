import { Worker } from "node:worker_threads";
import type { Logger } from "../../logger.js";
import type { SemanticResponse, SemanticSearch } from "./search.js";
import { semanticSettings } from "./settings.js";
import type { Reply, Request } from "./worker.js";

const RECONCILE_MS = 60_000;
const SEARCH_TIMEOUT_MS = 4_000;
const MAX_PENDING = 8;

export function startSemanticSearch(root: string, log: Logger): (SemanticSearch & { invalidate(): void }) | undefined {
  const { mode, options } = semanticSettings(root, process.env);
  if (mode === "off") return undefined;
  if (!options) {
    log.warn("semantic_config_missing");
    return { mode, invalidate: () => undefined, search: async () => ({ status: "unavailable", hits: [] }) };
  }

  let worker: Worker | undefined;
  let status: "building" | "ready" | "unavailable" = "unavailable";
  let refreshAgain = false;
  let refreshTimer: NodeJS.Timeout | undefined;
  let id = 0;
  const pending = new Map<number, (result: SemanticResponse) => void>();

  function refresh(): void {
    if (status === "building") {
      refreshAgain = true;
      return;
    }
    if (!worker) {
      try {
        const created = new Worker(new URL("./worker.js", import.meta.url), {
          workerData: options, stdout: true, stderr: true,
        });
        worker = created;
        // Native runtime output must never enter the MCP stdio protocol or contain vault data in logs.
        created.stdout.resume();
        created.stderr.resume();
        const lost = () => {
          if (worker !== created) return;
          worker = undefined;
          status = "unavailable";
          for (const settle of pending.values()) settle({ status, hits: [] });
          pending.clear();
          log.warn("semantic_worker_unavailable");
        };
        created.on("error", lost);
        created.on("exit", lost);
        created.on("message", (message: Reply) => {
          if (worker !== created) return;
          if (message.type === "result") {
            pending.get(message.id)?.(message.result);
            pending.delete(message.id);
            if (message.result.status === "stale") scheduleRefresh();
            return;
          }
          status = message.status;
          if (status === "unavailable") log.warn("semantic_index_unavailable");
          if (refreshAgain) {
            refreshAgain = false;
            scheduleRefresh();
          }
        });
        created.unref();
      } catch {
        log.warn("semantic_worker_unavailable");
        return;
      }
    }
    status = "building";
    worker.postMessage({ type: "refresh" } satisfies Request);
  }

  function scheduleRefresh(): void {
    if (refreshTimer) return;
    refreshTimer = setTimeout(() => {
      refreshTimer = undefined;
      refresh();
    }, 300).unref();
  }

  setInterval(() => {
    if (status !== "building") refresh();
  }, RECONCILE_MS).unref();
  refresh();

  return {
    mode,
    invalidate: scheduleRefresh,
    async search(query, limit) {
      if (status !== "ready" || !worker) return { status, hits: [] };
      if (pending.size >= MAX_PENDING) return { status: "unavailable", hits: [] };
      const requestId = ++id;
      return new Promise((resolve) => {
        const finish = (result: SemanticResponse) => {
          clearTimeout(timer);
          resolve(result);
        };
        const timer = setTimeout(() => {
          pending.delete(requestId);
          finish({ status: "unavailable", hits: [] });
        }, SEARCH_TIMEOUT_MS).unref();
        pending.set(requestId, finish);
        worker!.postMessage({ type: "search", id: requestId, query, limit } satisfies Request);
      });
    },
  };
}
