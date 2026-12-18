import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { requireCondition } from "./official_codex.mjs";

const UUID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const MODES = ["background", "foreground"];

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function parseCliArgs(argv) {
  const positional = [];
  const flags = Object.create(null);
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i];
    if (tok.startsWith("--")) {
      const key = tok.slice(2);
      const next = argv[i + 1];
      let val = true;
      if (next !== undefined && !next.startsWith("--")) {
        val = next;
        i++;
      }
      if (Object.prototype.hasOwnProperty.call(flags, key)) {
        flags[key] = Array.isArray(flags[key]) ? [...flags[key], val] : [flags[key], val];
      } else {
        flags[key] = val;
      }
    } else {
      positional.push(tok);
    }
  }
  return { cmd: positional[0], positional: positional.slice(1), flags };
}

export function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
}

export function save(file, data) {
  const tmp = file + "." + crypto.randomUUID() + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(data), {flag:"wx", mode:0o600});
  fs.renameSync(tmp, file);
}

export function loadInput(flags) {
  if (typeof flags["arg-file"] === "string") return readJson(path.resolve(flags["arg-file"]));
  return {};
}

export function asId(value) {
  requireCondition(typeof value === "string" && UUID.test(value), "INVALID_ID");
  return value;
}

function selected(models, {model, thinking}) {
  return models.some((entry) => entry.model === model && entry.efforts.includes(thinking));
}

export function cleanStatus(status) {
  const turnStatus = ["inProgress", "completed", "failed", "interrupted", "cancelled", "pending",
    "superseded", "unknown"].includes(status.turnStatus) ? status.turnStatus : "unknown";
  return {
    turnStatus,
    ...(status.approvalBlocked ? {approvalBlocked:true} : {}),
    ...(status.error && /^BACKGROUND_[A-Z_]+$/.test(status.error) ? {error:status.error} : {}),
  };
}

// Store each host's confirmations and receipts under its own root.
export function createSession(root, api) {
  const runDir = (id) => path.join(root, "runs", asId(id));
  const threadPointer = (id) => path.join(root, "threads", asId(id) + ".json");
  const requestFile = (id) => path.join(root, "confirmations", asId(id) + ".json");
  function loadContract(id) {
    const file = path.join(runDir(id), "contract.json");
    requireCondition(fs.existsSync(file), "RUN_NOT_FOUND");
    const contract = readJson(file);
    requireCondition(contract.runId === id, "RUN_ID_MISMATCH");
    return contract;
  }

  function prepare(preview = false) {
    const account = api.officialAccount();
    const models = api.discoverModels(account);
    const recommended = {model:models[0].model, thinking:models[0].efforts[0]};
    const choice = recommended.model + " + " + recommended.thinking;
    const options = [
      "后台 · 官方 ChatGPT 登录 · " + choice + "（不留桌面会话）",
      "前台 · 桌面端可见 · " + choice + "（可追问，新会话发出后核验权限）",
      "自选运行方式、模型和思考强度",
      "取消",
    ];
    const info = {modes:MODES, recommended, options, models, account:"chatgpt"};
    if (preview) return info;
    const id = crypto.randomUUID();
    fs.mkdirSync(path.dirname(requestFile(id)), {recursive:true, mode:0o700});
    save(requestFile(id), {id, models, binaryVersion:account.binaryVersion, expiresAt:Date.now() + 15 * 60_000});
    return {confirmationId:id, ...info};
  }

  function authorize(cmd, input, validate) {
    requireCondition(input?.confirmed === true && UUID.test(input.confirmationId),
      "FRESH_CONFIRMATION_REQUIRED");
    const id = input.confirmationId;
    const file = requestFile(id);
    const dir = runDir(id);
    requireCondition(fs.existsSync(file), "UNKNOWN_CONFIRMATION");
    requireCondition(!fs.existsSync(dir), "CONFIRMATION_ALREADY_USED");
    const request = readJson(file);
    requireCondition(MODES.includes(input.mode) && input.model && input.thinking,
      "FRESH_CONFIRMATION_REQUIRED");
    requireCondition(input.confirmationId === request.id && selected(request.models, input),
      "UNCONFIRMED_MODEL_OR_EFFORT");
    requireCondition(Number.isSafeInteger(request.expiresAt) && request.expiresAt >= Date.now(),
      "CONFIRMATION_EXPIRED");
    validate(input);
    requireCondition(cmd === "send-message" || cmd === "create-thread", "UNKNOWN_COMMAND");
    const followup = cmd === "send-message";
    if (followup) {
      requireCondition(input.mode === "foreground" && input.threadId, "FOREGROUND_THREAD_REQUIRED");
      asId(input.threadId);
    } else requireCondition(!input.threadId, "USE_SEND_MESSAGE_FOR_FOLLOWUP");
    const account = api.officialAccount();
    const current = api.discoverModels(account);
    requireCondition(account.binaryVersion === request.binaryVersion && selected(current, input) &&
      JSON.stringify(request.models) === JSON.stringify(current), "CATALOG_CHANGED_RECONFIRM");
    return {id, dir, followup, account, claim:() => claim(dir, request.expiresAt)};
  }

  function claim(dir, expiresAt) {
    // Desktop and repository preflight can take longer than the remaining lifetime.
    requireCondition(expiresAt >= Date.now(), "CONFIRMATION_EXPIRED");
    fs.mkdirSync(path.dirname(dir), {recursive:true, mode:0o700});
    // Atomically claim the confirmation before dispatch. Never retry after an ambiguous receipt.
    try { fs.mkdirSync(dir, {mode:0o700}); } catch (e) {
      if (e.code === "EEXIST") throw new Error("CONFIRMATION_ALREADY_USED");
      throw e;
    }
  }
  return {runDir, threadPointer, loadContract, prepare, authorize};
}

export async function waitFor(read, input) {
  requireCondition(Array.isArray(input.targets) && input.targets.length > 0, "WAIT_TARGETS_REQUIRED");
  const timeout = Math.min(60_000, Math.max(0, Number(input.timeoutMs ?? 45000)));
  requireCondition(Number.isFinite(timeout), "INVALID_WAIT_TIMEOUT");
  const end = Date.now() + timeout;
  for (;;) {
    const polls = await Promise.all(input.targets.map((target) => read(target, {}, true)));
    if (polls.some((p) => p.approvalBlocked || !["pending","inProgress"].includes(p.turnStatus))) {
      return {polls, timedOut:false};
    }
    if (Date.now() >= end) return {polls, timedOut:true};
    await sleep(Math.min(1250, end - Date.now()));
  }
}
