// Internal desktop transport. No command line access to arbitrary desktop tools.
import fs from "node:fs";
import net from "node:net";
import crypto from "node:crypto";
import { requireCondition } from "./official_codex.mjs";

const PIPE_DIR = "\\\\.\\pipe\\";

function findAppToolsPipe() {
  const pipes = fs.readdirSync(PIPE_DIR);
  const matches = pipes.filter((p) => p.startsWith("codex-app-tools-"));
  requireCondition(matches.length < 2, "AMBIGUOUS_DESKTOP_INSTANCE");
  if (matches.length === 0) {
    throw new Error("DESKTOP_APP_NOT_OPEN");
  }
  return `${PIPE_DIR}${matches[0]}`;
}

function callPipeRpc(method, params, timeoutMs = 150000) {
  const pipePath = findAppToolsPipe();
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        sock.destroy();
        reject(new Error("DESKTOP_RPC_TIMEOUT"));
      }
    }, timeoutMs);

    const sock = net.createConnection(pipePath, () => {
      const payload = Buffer.from(
        JSON.stringify({ id: 1, jsonrpc: "2.0", method, params }),
        "utf8"
      );
      const header = Buffer.allocUnsafe(4);
      header.writeUInt32LE(payload.length, 0);
      sock.write(Buffer.concat([header, payload]));
    });

    const chunks = [];
    sock.on("error", (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(err);
      }
    });
    sock.on("data", (chunk) => {
      chunks.push(chunk);
      const buf = Buffer.concat(chunks);
      if (buf.length < 4) return;
      const frameLen = buf.readUInt32LE(0);
      if (frameLen > 8 * 1024 * 1024) {
        clearTimeout(timer);
        settled = true;
        sock.destroy();
        reject(new Error("DESKTOP_RESPONSE_TOO_LARGE"));
        return;
      }
      if (buf.length < 4 + frameLen) return;
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        sock.destroy();
        try {
          const resp = JSON.parse(buf.subarray(4, 4 + frameLen).toString("utf8"));
          if (resp.error) {
            reject(new Error("DESKTOP_RPC_FAILED"));
          } else {
            resolve(resp.result);
          }
        } catch (parseErr) {
          reject(parseErr);
        }
      }
    });
  });
}

export async function callAppTool(
  tool,
  args = {},
  callerThreadId,
  timeoutMs = 150000
) {
  requireCondition(["list_threads", "list_projects", "read_thread", "create_thread",
    "send_message_to_thread", "navigate_to_codex_page"].includes(tool), "INVALID_DESKTOP_OPERATION");
  requireCondition(Boolean(callerThreadId), "DESKTOP_CONTEXT_REQUIRED");
  const raw = await callPipeRpc(
    "tools/call",
    {
      tool,
      namespace: "codex_app",
      callerSource: "codex",
      hostId: "local",
      threadId: callerThreadId,
      turnId: `mcp-turn-${crypto.randomUUID()}`,
      callId: `mcp-call-${crypto.randomUUID()}`,
      arguments: args,
    },
    timeoutMs
  );
  const text = raw?.contentItems?.find((c) => c.type === "inputText")?.text ?? null;
  let parsed = null;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = text;
    }
  }
  if (!raw?.success) {
    throw new Error(
      "DESKTOP_" + tool.toUpperCase() + "_FAILED"
    );
  }
  return { raw, parsed };
}

export function localPath(p) {
  if (!p) return p;
  return p.replace(/^\\\\\?\\UNC\\/i, "\\\\").replace(/^\\\\\?\\(?=[A-Za-z]:\\)/, "");
}
