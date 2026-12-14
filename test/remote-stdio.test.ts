import { EventEmitter } from "node:events";
import { beforeEach, expect, it, vi } from "vitest";
import { forward } from "../src/remote-stdio.js";

const { dial } = vi.hoisted(() => ({ dial: vi.fn() }));
vi.mock("node:https", () => ({ Agent: class {}, request: dial }));

const wan = { hostname: "vault.example.org", servername: "vault.example.org", port: 443 };
const lan = { ...wan, hostname: "192.168.1.10", port: 8443 };
const sent: string[] = [];
type Outcome = "offline" | "pending" | "success" | "lost";

function connection(outcome: Outcome) {
  return (_opts: unknown, receive: (reply: EventEmitter) => void) => {
    const socket = Object.assign(new EventEmitter(), { authorized: false });
    const req = Object.assign(new EventEmitter(), {
      destroyed: false,
      destroy(error: Error) { req.destroyed = true; req.emit("error", error); },
      end(body: string) {
        sent.push(body);
        if (outcome === "lost") return req.destroy(new Error("reply lost"));
        const response = Object.assign(new EventEmitter(), { statusCode: 200, setEncoding() {} });
        receive(response);
        response.emit("data", "ok");
        response.emit("end");
      },
    });
    queueMicrotask(() => {
      req.emit("socket", socket);
      if (outcome === "offline") req.destroy(new Error("no route"));
      else if (outcome !== "pending") {
        socket.authorized = true;
        socket.emit("secureConnect");
      }
    });
    return req;
  };
}

beforeEach(() => {
  dial.mockReset();
  sent.length = 0;
});

it("tries LAN before public TLS and submits the body once", async () => {
  dial.mockImplementationOnce(connection("offline")).mockImplementationOnce(connection("success"));
  expect(await forward(wan, lan, "edit", "test")).toBe("ok");
  expect(dial.mock.calls.map(([o]) => o.hostname)).toEqual([lan.hostname, wan.hostname]);
  expect(dial.mock.calls.every(([o]) => o.servername === wan.hostname && o.rejectUnauthorized)).toBe(true);
  expect(sent).toEqual(["edit"]);
});

it("never falls back or retries after sending a write", async () => {
  dial.mockImplementation(connection("lost"));
  await expect(forward(wan, lan, "append", "test")).rejects.toThrow("reply lost");
  expect(dial).toHaveBeenCalledTimes(1);
  expect(sent).toEqual(["append"]);
});

it("bounds handshake time and attempts without sending a body while offline", async () => {
  vi.useFakeTimers();
  try {
    dial.mockImplementation(connection("pending"));
    const check = expect(forward(wan, lan, "edit", "test")).rejects.toThrow("No authenticated route");
    await vi.advanceTimersByTimeAsync(8500);
    await check;
    expect(dial).toHaveBeenCalledTimes(4);
    expect(sent).toEqual([]);
  } finally {
    vi.useRealTimers();
  }
});
