#!/usr/bin/env node
// One browser per named session, driven over a local TCP socket by cli.js. The daemon runs
// detached, so stdout is nobody's channel; cloakbrowser's console.log progress goes to stderr,
// which the CLI points at ~/.cloak-mcp/sessions/<name>.log. Must run before cloakbrowser is imported.
console.log = console.error;
console.info = console.error;

import { mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo, type Socket } from "node:net";
import { z } from "zod";
import { parseArgs, SESSIONS_DIR, sessionFile } from "./config.js";
import { text, type ToolResult } from "./page-actions.js";
import { Session } from "./session.js";
import { tools } from "./tools.js";

// daemon --session <name> [--idle-minutes <n>] [server flags, see config.ts]
const argv = process.argv.slice(2);
let name: string | undefined;
let idleMinutes = 15;
const serverFlags: string[] = [];
for (let i = argv[0] === "daemon" ? 1 : 0; i < argv.length; i++) {
  if (argv[i] === "--session") name = argv[++i];
  else if (argv[i] === "--idle-minutes") idleMinutes = Number(argv[++i]);
  else serverFlags.push(argv[i]);
}

// A declaration, not an arrow const: TS only narrows after a never-call to a declared function.
function fail(msg: string): never {
  process.stderr.write(`cloak-cli daemon: ${msg}\n`);
  process.exit(2);
}
if (!name) fail("--session <name> is required");
if (!Number.isFinite(idleMinutes) || idleMinutes <= 0) fail("--idle-minutes expects a positive number");
let cfg;
let portFile = "";
try {
  portFile = sessionFile(name, "json");
  cfg = parseArgs(serverFlags);
} catch (e) {
  fail((e as Error).message);
}

const session = new Session(cfg);
const enabled = tools.filter((t) => !t.cap || cfg.caps.has(t.cap));
const byName = new Map(enabled.map((t) => [t.name, t]));

async function call(req: { tool?: string; args?: unknown }): Promise<ToolResult> {
  const tool = byName.get(req.tool ?? "");
  if (!tool) return text(`Unknown tool ${req.tool}.`, true);
  const parsed = tool.schema.safeParse(req.args ?? {});
  if (!parsed.success) return text(`Invalid arguments: ${z.prettifyError(parsed.error)}`, true);
  try {
    return await session.serialize(() => tool.handler(session, parsed.data));
  } catch (e) {
    return text(`Error: ${(e as Error).message.split("\n")[0]}`, true);
  }
}

let idle: NodeJS.Timeout | undefined;
const armIdle = () => {
  clearTimeout(idle);
  idle = setTimeout(shutdown, idleMinutes * 60_000);
};

let closing = false;
async function shutdown(): Promise<void> {
  if (closing) return;
  closing = true;
  clearTimeout(idle);
  await session.close();
  try {
    unlinkSync(portFile);
  } catch {
    /* already gone */
  }
  process.exit(0);
}

/** One request per line: {tool, args}. The reply is the ToolResult as one JSON line. */
async function handle(line: string, socket: Socket): Promise<void> {
  clearTimeout(idle); // a long humanized action must not count as idle time
  let req: { tool?: string; args?: unknown } = {};
  let result: ToolResult;
  try {
    req = JSON.parse(line);
    result = await call(req);
  } catch (e) {
    result = text(`Bad request: ${(e as Error).message}`, true);
  }
  armIdle();
  socket.write(`${JSON.stringify(result)}\n`, () => {
    // A finished agent closes the browser; nothing should stay running after that.
    if (req.tool === "browser_close" && !result.isError) void shutdown();
  });
}

const server = createServer((socket) => {
  let buf = "";
  socket.on("data", (chunk) => {
    buf += chunk;
    for (let nl; (nl = buf.indexOf("\n")) >= 0; ) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      void handle(line, socket);
    }
  });
  socket.on("error", () => undefined); // the CLI may hang up early; the browser is unaffected
});

server.listen(0, "127.0.0.1", () => {
  const { port } = server.address() as AddressInfo;
  mkdirSync(SESSIONS_DIR, { recursive: true });
  writeFileSync(portFile, JSON.stringify({ port, pid: process.pid }));
  armIdle();
});
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
