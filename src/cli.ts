#!/usr/bin/env node
// Shell front end for daemon.js: one CloakBrowser per session name, so parallel agents
// don't share tabs. Starts the daemon on first use and prints the tool's text result.
import { spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, unlinkSync } from "node:fs";
import { connect } from "node:net";
import { fileURLToPath } from "node:url";
import { SESSIONS_DIR, sessionFile } from "./config.js";
import type { ToolResult } from "./page-actions.js";

const USAGE = `cloak-cli — one CloakBrowser per named session, driven from the shell

  cloak-cli --session <name> <tool> [json | @file.json] [daemon flags]
  cloak-cli --session <name> status
  cloak-cli sessions

json is one JSON object of tool arguments (default {}); @file reads it from a file.
Daemon flags (--headed, --profile, --idle-minutes <n>, any cloak-mcp flag) come after
the tool and its arguments, and only matter on the call that starts the daemon.
The daemon exits on browser_close or after --idle-minutes (default 15) without a call.
Port files and logs: ${SESSIONS_DIR}
`;

const argv = process.argv.slice(2);
let name: string | undefined;
const positional: string[] = [];
const daemonFlags: string[] = [];
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === "--session") name = argv[++i];
  else if (argv[i] === "-h" || argv[i] === "--help") positional.unshift("help");
  else if (daemonFlags.length || argv[i].startsWith("--")) daemonFlags.push(argv[i]); // tool and json come first; the rest is the daemon's
  else positional.push(argv[i]);
}
const [command, rawArgs] = positional;

function readPort(n: string): { port: number; pid: number } | undefined {
  try {
    return JSON.parse(readFileSync(sessionFile(n, "json"), "utf8"));
  } catch {
    return undefined; // no file, or a half-written one: treat as not running
  }
}

/** A stale port file is left when a daemon is killed; a refused connection tells it apart. */
function alive(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const s = connect({ port, host: "127.0.0.1" });
    s.once("connect", () => (s.end(), resolve(true)));
    s.once("error", () => resolve(false));
  });
}

function request(port: number, payload: { tool: string; args: unknown }): Promise<ToolResult> {
  return new Promise((resolve, reject) => {
    const s = connect({ port, host: "127.0.0.1" });
    let buf = "";
    s.on("connect", () => s.write(`${JSON.stringify(payload)}\n`));
    s.on("data", (chunk) => {
      buf += chunk;
      const nl = buf.indexOf("\n");
      if (nl < 0) return;
      s.end();
      resolve(JSON.parse(buf.slice(0, nl)));
    });
    s.on("error", reject);
    s.on("close", () => reject(new Error("daemon closed the connection without replying")));
  });
}

async function startDaemon(n: string): Promise<number> {
  mkdirSync(SESSIONS_DIR, { recursive: true });
  try {
    unlinkSync(sessionFile(n, "json"));
  } catch {
    /* no stale file */
  }
  const log = openSync(sessionFile(n, "log"), "a");
  const child = spawn(
    process.execPath,
    [fileURLToPath(new URL("./daemon.js", import.meta.url)), "daemon", "--session", n, ...daemonFlags],
    { detached: true, stdio: ["ignore", "ignore", log], windowsHide: true },
  );
  closeSync(log);
  let exited: number | undefined;
  child.on("exit", (code) => (exited = code ?? 1));
  child.unref();
  for (const deadline = Date.now() + 20_000; Date.now() < deadline; ) {
    const info = readPort(n);
    if (info) return info.port;
    if (exited !== undefined) throw new Error(`daemon exited with code ${exited}; see ${sessionFile(n, "log")}`);
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`daemon did not start within 20 s; see ${sessionFile(n, "log")}`);
}

async function main(): Promise<number> {
  if (!command || command === "help") {
    process.stderr.write(USAGE);
    return command ? 0 : 2;
  }
  if (command === "sessions") {
    const files = existsSync(SESSIONS_DIR) ? readdirSync(SESSIONS_DIR).filter((f) => f.endsWith(".json")) : [];
    if (!files.length) console.log("No sessions.");
    for (const f of files) {
      const n = f.slice(0, -".json".length);
      const info = readPort(n);
      const up = info && (await alive(info.port));
      console.log(`${n}\t${up ? `running (pid ${info.pid}, port ${info.port})` : "stale (no daemon; next call restarts it)"}`);
    }
    return 0;
  }
  if (!name) throw new Error(`--session <name> is required\n\n${USAGE}`);
  const info = readPort(name);
  const up = info && (await alive(info.port));
  if (command === "status") {
    console.log(up ? `running (pid ${info.pid}, port ${info.port})` : "not running");
    return up ? 0 : 1;
  }
  const args = rawArgs === undefined ? {} : JSON.parse(rawArgs.startsWith("@") ? readFileSync(rawArgs.slice(1), "utf8") : rawArgs);
  if (up && daemonFlags.length) process.stderr.write(`cloak-cli: daemon "${name}" is already running; ${daemonFlags.join(" ")} ignored\n`);
  const port = up ? info.port : await startDaemon(name);
  const result = await request(port, { tool: command, args });
  for (const c of result.content) {
    console.log(c.type === "text" ? c.text : `[image ${c.mimeType}, ${c.data.length} base64 chars; pass path to save it to a file]`);
  }
  return result.isError ? 1 : 0;
}

main().then(
  (code) => (process.exitCode = code),
  (e: Error) => {
    process.stderr.write(`cloak-cli: ${e.message}\n`);
    process.exitCode = 1;
  },
);
