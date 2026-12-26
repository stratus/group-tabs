// Native messaging host: Chrome starts this process, sends one request on stdin, and gets one
// answer on stdout. stdout belongs to the protocol — never print anything else to it.
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import {
  buildPrompt,
  claudeArgs,
  decodeMessage,
  encodeMessage,
  parseClassifyRequest,
  parseClaudeOutput,
} from "./protocol.mjs";

const CLAUDE = process.env.GROUP_TABS_CLAUDE || "claude";
const TIMEOUT_MS = Number(process.env.GROUP_TABS_TIMEOUT_MS) || 240_000;
let child;

function runClaude(args, input) {
  return new Promise((resolve, reject) => {
    // cwd is neutral so no project's CLAUDE.md is picked up; no shell, so nothing is interpolated
    child = spawn(CLAUDE, args, { cwd: tmpdir(), stdio: ["pipe", "pipe", "pipe"] });
    const out = [];
    const err = [];
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, TIMEOUT_MS);
    child.stdout.on("data", (chunk) => out.push(chunk));
    child.stderr.on("data", (chunk) => err.push(chunk));
    child.stdin.on("error", () => {}); // claude exited early; "close" reports why
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(
        new Error(
          error.code === "ENOENT"
            ? `Claude Code was not found at ${CLAUDE}. Run "npm run install-host" again.`
            : `Could not start Claude Code: ${error.message}`
        )
      );
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (timedOut) return reject(new Error(`Claude did not answer within ${Math.round(TIMEOUT_MS / 1000)} seconds`));
      resolve({ code, stdout: Buffer.concat(out).toString("utf8"), stderr: Buffer.concat(err).toString("utf8") });
    });
    child.stdin.end(input);
  });
}

async function handle(message) {
  if (message?.type === "ping") {
    const { code, stdout } = await runClaude(["--version"], "");
    if (code !== 0) throw new Error(`"claude --version" failed with exit code ${code}`);
    return { ok: true, version: stdout.trim() };
  }
  if (message?.type === "classify") {
    const request = parseClassifyRequest(message);
    const { code, stdout, stderr } = await runClaude(claudeArgs(request), buildPrompt(request));
    // On failure claude usually still prints a JSON result that explains it better than the exit code
    if (code !== 0 && !stdout.trim()) {
      throw new Error(`Claude exited with code ${code}: ${stderr.trim().slice(0, 300) || "no details"}`);
    }
    return { ok: true, groups: parseClaudeOutput(stdout) };
  }
  throw new Error("Unknown request");
}

let buffer = Buffer.alloc(0);
let handled = false;

async function answer(run) {
  handled = true;
  let response;
  try {
    response = await run();
  } catch (error) {
    response = { ok: false, error: error.message };
  }
  process.stdout.write(encodeMessage(response), () => process.exit(0));
}

process.stdin.on("data", (chunk) => {
  if (handled) return;
  buffer = Buffer.concat([buffer, chunk]);
  let message;
  try {
    message = decodeMessage(buffer);
  } catch (error) {
    return answer(() => Promise.reject(error));
  }
  if (message !== undefined) answer(() => handle(message));
});

// Chrome closes stdin when the extension disconnects: stop paying for an answer nobody will read
process.stdin.on("end", () => {
  child?.kill("SIGKILL");
  process.exit(0);
});
