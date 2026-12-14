import { parentPort, workerData } from "node:worker_threads";
import { SemanticIndex, type IndexOptions } from "./index.js";
import type { SemanticResponse } from "./search.js";

export type Request =
  | { type: "refresh" }
  | { type: "search"; id: number; query: string; limit: number };

export type Reply =
  | { type: "refreshed"; status: "ready" | "unavailable" }
  | { type: "result"; id: number; result: SemanticResponse };

const port = parentPort!;
let index: SemanticIndex | undefined;
let queue = Promise.resolve();

port.on("message", (message: Request) => {
  queue = queue.then(async () => {
    if (message.type === "refresh") {
      try {
        index ??= await SemanticIndex.open(workerData as IndexOptions);
        await index.reconcile();
        port.postMessage({ type: "refreshed", status: "ready" } satisfies Reply);
      } catch {
        port.postMessage({ type: "refreshed", status: "unavailable" } satisfies Reply);
      }
    } else {
      let result: SemanticResponse = { status: "unavailable", hits: [] };
      try {
        if (index) result = await index.search(message.query, message.limit);
      } catch {
        // The parent falls back to lexical retrieval on any semantic channel error.
      }
      port.postMessage({ type: "result", id: message.id, result } satisfies Reply);
    }
  });
});
