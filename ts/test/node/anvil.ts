import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { type Server, createServer } from "node:http";
import { type AddressInfo } from "node:net";

/** Whether `anvil` runs here; the node tests skip, or under CROSSECUTE_REQUIRE_NODE fail, without it. */
export function anvilAvailable(): boolean {
  try {
    execFileSync("anvil", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

export type Node = {
  url: string;
  chainId: number;
  /** One JSON-RPC call to the node itself, with no proxy in between. */
  rpc(method: string, params?: unknown[]): Promise<any>;
  mine(blocks: number): Promise<void>;
  head(): Promise<bigint>;
  stop(): Promise<void>;
};

/**
 * A fresh `anvil` on a free port. Anvil 1.8.1 answers the `finalized` tag with the head minus
 * `2 * slotsInAnEpoch` blocks (zero while the head is lower) and `safe` with the head minus
 * `slotsInAnEpoch`, so mining is how a test moves finality.
 */
export async function startAnvil({ chainId = 31337, slotsInAnEpoch = 1 } = {}): Promise<Node> {
  const child: ChildProcess = spawn(
    "anvil", ["--port", "0", "--chain-id", String(chainId), "--slots-in-an-epoch", String(slotsInAnEpoch)],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  const url = await new Promise<string>((resolve, reject) => {
    let output = "";
    const failed = (error: Error) => { clearTimeout(timer); reject(error); };
    const timer = setTimeout(() => { child.kill(); failed(new Error(`anvil did not start: ${output}`)); }, 15_000);
    child.stdout!.on("data", (chunk: Buffer) => {
      output += chunk;
      const listening = /Listening on (\S+)/.exec(output);
      if (!listening) return;
      clearTimeout(timer);
      resolve(`http://${listening[1]}`);
    });
    child.stderr!.on("data", (chunk) => { output += chunk; });
    child.once("error", failed);
    child.once("exit", (code) => failed(new Error(`anvil exited with ${code}: ${output}`)));
  });
  child.removeAllListeners("exit");
  const rpc = async (method: string, params: unknown[] = []) => {
    const response = await fetch(url, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    const { result, error } = await response.json() as { result?: unknown; error?: { message: string } };
    if (error) throw new Error(`${method}: ${error.message}`);
    return result;
  };
  return {
    url, chainId, rpc,
    mine: async (blocks) => { await rpc("anvil_mine", [`0x${blocks.toString(16)}`]); },
    head: async () => BigInt(await rpc("eth_blockNumber") as string),
    stop: () => new Promise((resolve) => {
      if (child.exitCode !== null) return resolve();
      child.once("exit", () => resolve());
      child.kill();
    }),
  };
}

export type JsonRpcRequest = { method: string; params: any[] };
/** A request the proxy answers with an error instead of forwarding it. */
export class Refusal extends Error {
  constructor(message: string, readonly code = -32000) {
    super(message);
  }
}

export type Proxy = {
  url: string;
  /** Every request received, in order, with the node's answer's `result` when it forwarded one. */
  requests: (JsonRpcRequest & { result?: unknown })[];
  /**
   * Runs before each request is forwarded. Throw a `Refusal` to answer with an error. Return nothing to
   * forward it, or a function to replace the node's `result` with its return value.
   */
  intercept: ((request: JsonRpcRequest) => void | ((result: any) => unknown) | Promise<void | ((result: any) => unknown)>) | undefined;
  count(method: string): number;
  stop(): Promise<void>;
};

/**
 * An HTTP server in front of `target`, so a test can count what an `archive` command asks of a node and
 * make the node refuse or alter an answer, as a provider does. Requests are answered one at a time.
 */
export async function startProxy(target: string): Promise<Proxy> {
  const proxy: Proxy = {
    url: "", requests: [], intercept: undefined,
    count: (method) => proxy.requests.filter((r) => r.method === method).length,
    stop: () => new Promise((resolve) => { server.close(() => resolve()); server.closeAllConnections(); }),
  };
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", async () => {
      const call = JSON.parse(Buffer.concat(chunks).toString());
      const { id, method, params = [] } = call;
      const logged: Proxy["requests"][number] = { method, params };
      proxy.requests.push(logged);
      const reply = (body: object) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id, ...body }));
      };
      try {
        const alter = await proxy.intercept?.({ method, params });
        const response = await fetch(target, {
          method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(call),
        });
        const answer = await response.json() as { result?: unknown; error?: unknown };
        if (answer.error) return reply({ error: answer.error });
        logged.result = answer.result;
        reply({ result: alter ? alter(answer.result) : answer.result });
      } catch (error) {
        if (!(error instanceof Refusal)) throw error;
        reply({ error: { code: error.code, message: error.message } });
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  proxy.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return proxy;
}
