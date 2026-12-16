import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import crypto from "node:crypto";
import { createRequire } from "node:module";
import { APP_HOME, requireCondition } from "./official_codex.mjs";

const PIPE_DIR = "\\\\.\\pipe\\";
const STATE_DB_PATH = path.join(APP_HOME, "state_5.sqlite");

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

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

async function callAppTool(
  tool,
  args = {},
  callerThreadId,
  timeoutMs = 150000
) {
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

function normalized(cwd) {
  return cwd && path.resolve(localPath(cwd)).toLowerCase();
}

// The adapter never changes permissions. Reject unknown, unrestricted or
// cross-project contexts, including when the application schema has changed.
export function restrictedContext(row, cwd, write) {
  if (!row || !row.id || !row.cwd || normalized(row.cwd) !== normalized(cwd)) return false;
  if (!["on-request", "untrusted", "on-failure"].includes(row.approval_mode)) return false;
  try {
    const policy = JSON.parse(row.sandbox_policy);
    return policy.type === (write ? "workspace-write" : "read-only") &&
      !policy.network_access && !policy.networkAccess &&
      !policy.writable_roots?.length && !policy.writableRoots?.length;
  } catch { return false; }
}

function context(cwd, write, threadId) {
  requireCondition(fs.existsSync(STATE_DB_PATH), "DESKTOP_DB_MISSING");
  const {DatabaseSync} = createRequire(import.meta.url)("node:sqlite");
  const db = new DatabaseSync(STATE_DB_PATH, {readOnly:true});
  try {
    const columns = "SELECT id, cwd, approval_mode, sandbox_policy FROM threads WHERE archived = 0 AND source = 'vscode'";
    const rows = threadId
      ? db.prepare(columns + " AND id = ?").all(threadId)
      : db.prepare(columns + " AND thread_source = 'user' AND cwd COLLATE NOCASE IN (?, ?, ?) ORDER BY created_at DESC")
        .all(cwd, path.toNamespacedPath(cwd), cwd.replaceAll("\\", "/"));
    return rows.find((r) => restrictedContext(r, cwd, write));
  } finally {
    db.close();
  }
}

export async function readAppTurn(threadId) {
  const {parsed} = await callAppTool("read_thread", {
    threadId, turnLimit:1, includeTurns:true, includeOutputs:false,
    itemLimit:1, maxOutputCharsPerItem:0,
  }, threadId);
  const thread = parsed?.thread ?? {};
  const turn = parsed?.turns?.[0] ?? thread.turns?.at(-1);
  const approvalBlocked = thread.status?.activeFlags?.includes("waitingOnApproval") ?? false;
  return {turnStatus:turn?.status ?? (thread.status?.type === "active" ? "inProgress" : "unknown"),
    turnId:turn?.id ?? null, approvalBlocked};
}

export async function foregroundTarget(input, lookup = context, call = callAppTool, turn = readAppTurn) {
  const cwd = path.resolve(input.cwd);
  const write = input.workspaceWrite === true;
  const row = lookup(cwd, write, input.threadId);
  requireCondition(restrictedContext(row, cwd, write), "RESTRICTED_PROJECT_CONTEXT_REQUIRED");
  if (input.threadId) {
    requireCondition(row.id === input.threadId, "THREAD_ID_MISMATCH");
    const last = await turn(row.id);
    requireCondition(!last.approvalBlocked, "TARGET_WAITING_ON_APPROVAL");
    requireCondition(["completed", "failed", "cancelled", "interrupted"].includes(last.turnStatus),
      "TARGET_THREAD_NOT_IDLE");
    return {cwd, threadId:row.id, caller:row.id, previousTurnId:last.turnId};
  }

  const {parsed} = await call("list_projects", {}, row.id);
  const projects = (parsed?.projects ?? []).filter((p) =>
    p.projectId && (!p.hostId || p.hostId === "local") && normalized(p.path) === normalized(cwd));
  requireCondition(projects.length === 1, "LOCAL_PROJECT_NOT_UNIQUE");
  return {cwd, caller:row.id,
    target:{type:"project", projectId:projects[0].projectId, environment:{type:"local"}}};
}

export async function startForeground(input, dest, prompt, lookup = context, call = callAppTool, turn = readAppTurn) {
  const {model, thinking} = input;
  const {caller, cwd} = dest;
  const write = input.workspaceWrite === true;
  const current = lookup(cwd, write, caller);
  requireCondition(current?.id === caller && restrictedContext(current, cwd, write), "DESKTOP_CONTEXT_CHANGED");
  const response = dest.threadId
    ? await call("send_message_to_thread", {threadId:dest.threadId, prompt, model, thinking}, caller)
    : await call("create_thread", {prompt, target:dest.target, model, thinking,
      ...(input.title ? {title:input.title} : {})}, caller);
  const parsed = response.parsed;
  const threadId = dest.threadId ?? parsed?.threadId ?? parsed?.thread?.id;
  requireCondition(threadId, "MISSING_DISPATCH_RECEIPT");
  let verified = false;
  for (let attempt = 0; attempt < 10; attempt++) {
    const row = lookup(cwd, write, threadId);
    if (row?.id === threadId && restrictedContext(row, cwd, write)) {
      verified = true;
      break;
    }
    await sleep(250);
  }
  let opened = false;
  let turnId = parsed?.turnId ?? parsed?.turn?.id;
  if (verified) {
    try {
      await call("navigate_to_codex_page", {threadId}, caller);
      opened = true;
      if (!turnId) {
        const latest = await turn(threadId);
        if (latest.turnId !== dest.previousTurnId) turnId = latest.turnId;
      }
    } catch { /* Never resend a message on failure to open the conversation. */ }
  }
  return {threadId, turnId:turnId ?? null, desktopVerified:verified, opened,
    ...(dest.previousTurnId ? {previousTurnId:dest.previousTurnId} : {})};
}
