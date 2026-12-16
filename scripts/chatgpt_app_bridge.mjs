#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import {
  RUN_HOME, requireCondition, officialAccount, discoverModels, startBackground, backgroundStatus,
} from "./official_codex.mjs";
import {
  readAppTurn, foregroundTarget, startForeground,
} from "./desktop_app.mjs";
import {
  toStringArray, compilePromptWithContract, writeHandoff, readDelivery, isRelativeFile,
  captureGitSnapshot, computeScopeAudit, compactReport,
} from "./delivery.mjs";

const UUID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const MODES = ["background", "foreground"];
const platform = {officialAccount, discoverModels, startBackground, backgroundStatus,
  foregroundTarget, startForeground, readAppTurn};

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseCliArgs(argv) {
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

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
}

function save(file, data) {
  const tmp = file + "." + crypto.randomUUID() + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(data), {flag:"wx", mode:0o600});
  fs.renameSync(tmp, file);
}

function loadInput(flags) {
  if (typeof flags["arg-file"] === "string") return readJson(path.resolve(flags["arg-file"]));
  return {};
}

function asId(value) {
  requireCondition(typeof value === "string" && UUID.test(value), "INVALID_ID");
  return value;
}

function selected(models, {model, thinking}) {
  return models.some((entry) => entry.model === model && entry.efforts.includes(thinking));
}

function checkConfirmation(input, request) {
  requireCondition(input.confirmed === true && MODES.includes(input.mode) &&
    input.confirmationId && input.model && input.thinking, "FRESH_CONFIRMATION_REQUIRED");
  requireCondition(input.confirmationId === request.id && selected(request.models, input),
    "UNCONFIRMED_MODEL_OR_EFFORT");
  requireCondition(request.expiresAt >= Date.now(), "CONFIRMATION_EXPIRED");
  const fields = ["confirmed", "confirmationId", "mode", "model", "thinking", "prompt", "cwd",
    "baselineAssumptions", "allowedPaths", "workspaceWrite", "auditGit"];
  if (input.mode === "foreground") fields.push("title", "threadId");
  requireCondition(Object.keys(input).every((key) => fields.includes(key)), "UNKNOWN_INPUT_FIELD");
  for (const field of ["workspaceWrite", "auditGit"]) {
    requireCondition(input[field] === undefined || typeof input[field] === "boolean", "INVALID_OPTION");
  }
  requireCondition(typeof input.prompt === "string" && input.prompt.trim(), "PROMPT_REQUIRED");
  requireCondition(!input.title || typeof input.title === "string", "INVALID_TITLE");
  requireCondition(typeof input.cwd === "string" && path.isAbsolute(input.cwd) &&
    !/^[\\/]{2}/.test(input.cwd) && fs.statSync(input.cwd, {throwIfNoEntry:false})?.isDirectory(),
    "LOCAL_CWD_REQUIRED");
  if (input.allowedPaths !== undefined) {
    requireCondition(Array.isArray(input.allowedPaths) && input.allowedPaths.every(isRelativeFile),
      "INVALID_RELATIVE_PATH");
  }
}

function cleanStatus(status) {
  const turnStatus = ["inProgress", "completed", "failed", "interrupted", "cancelled", "pending",
    "superseded", "unknown"].includes(status.turnStatus) ? status.turnStatus : "unknown";
  return {
    turnStatus,
    ...(status.approvalBlocked ? {approvalBlocked:true} : {}),
    ...(status.error && /^BACKGROUND_[A-Z_]+$/.test(status.error) ? {error:status.error} : {}),
  };
}

function compactResults(dir, flags) {
  const page = Number(flags.page ?? 1);
  const file = path.join(dir, "summary.json");
  let result;
  if (fs.existsSync(file)) {
    result = readDelivery(dir, "summary.json");
  } else {
    result = readDelivery(dir);
    if (result.deliverySummary) save(file, result.deliverySummary);
  }
  return compactReport(result, page);
}

// Dependencies are injected only by the offline tests. No CLI option can change
// the executable, host, API provider, account home, or trusted state directory.
export function createBridge(root = RUN_HOME, api = platform) {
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

  async function dispatch(cmd, input) {
    requireCondition(input?.confirmed === true && UUID.test(input.confirmationId),
      "FRESH_CONFIRMATION_REQUIRED");
    const id = input.confirmationId;
    const file = requestFile(id);
    const dir = runDir(id);
    requireCondition(fs.existsSync(file), "UNKNOWN_CONFIRMATION");
    requireCondition(!fs.existsSync(dir), "CONFIRMATION_ALREADY_USED");
    const request = readJson(file);
    checkConfirmation(input, request);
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
    const dest = input.mode === "background" ? {cwd:path.resolve(input.cwd)} : await api.foregroundTarget(input);
    const settings = {
      workspaceWrite:input.workspaceWrite === true, allowedPaths:toStringArray(input.allowedPaths),
      baselineAssumptions:toStringArray(input.baselineAssumptions),
    };
    const baseline = input.auditGit ? captureGitSnapshot(dest.cwd) : null;
    requireCondition(!input.auditGit || baseline, "GIT_BASELINE_UNAVAILABLE");
    fs.mkdirSync(path.dirname(dir), {recursive:true, mode:0o700});
    // Atomically claim the confirmation before dispatch. Never retry after an ambiguous receipt.
    try { fs.mkdirSync(dir, {mode:0o700}); } catch (e) {
      if (e.code === "EEXIST") throw new Error("CONFIRMATION_ALREADY_USED");
      throw e;
    }
    const prompt = compilePromptWithContract({...input, ...settings}, dir);
    if (input.mode === "foreground") writeHandoff(dir);
    const contract = {
      runId:id, mode:input.mode, model:input.model, thinking:input.thinking,
      cwd:dest.cwd, workspaceWrite:settings.workspaceWrite,
      ...(baseline ? {gitBefore:baseline, allowedPaths:settings.allowedPaths} : {}),
      state:"dispatching", createdAt:new Date().toISOString(),
    };
    const contractFile = path.join(dir, "contract.json");
    save(contractFile, contract);
    try {
      if (input.mode === "background") {
        const receipt = await api.startBackground(account, contract, dir, prompt);
        requireCondition(Number.isSafeInteger(receipt.pid) && receipt.pid > 0, "BACKGROUND_START_FAILED");
        contract.pid = receipt.pid;
      } else {
        const receipt = await api.startForeground(input, dest, prompt);
        contract.threadId = asId(receipt.threadId);
        contract.opened = receipt.opened === true;
        contract.desktopVerified = receipt.desktopVerified === true;
        if (receipt.turnId) contract.turnId = asId(receipt.turnId);
        if (receipt.previousTurnId) contract.previousTurnId = asId(receipt.previousTurnId);
      }
      contract.state = "dispatched";
      save(contractFile, contract);
      if (contract.threadId) {
        fs.mkdirSync(path.dirname(threadPointer(contract.threadId)), {recursive:true, mode:0o700});
        save(threadPointer(contract.threadId), {runId:id});
      }
    } catch (e) {
      if (contract.state === "dispatching") {
        contract.state = "unconfirmed";
        save(contractFile, contract);
      }
      throw e;
    }
    return {runId:id, mode:input.mode, model:input.model, thinking:input.thinking, dispatched:true,
      workspaceWrite:contract.workspaceWrite, auditGit:!!contract.gitBefore,
      ...(contract.threadId ? {threadId:contract.threadId, opened:contract.opened,
        desktopVerified:contract.desktopVerified, doNotResend:true} : {account:"chatgpt", ephemeral:true})};
  }

  async function read(input, flags = {}, statusOnly = false) {
    let id = input.runId;
    if (!id && input.threadId) {
      const pointer = threadPointer(input.threadId);
      requireCondition(fs.existsSync(pointer), "RUN_NOT_FOUND");
      id = readJson(pointer).runId;
    }
    requireCondition(id, "RUN_ID_REQUIRED");
    const contract = loadContract(id);
    if (flags.page !== undefined) {
      requireCondition(Number.isSafeInteger(Number(flags.page)) && Number(flags.page) >= 1, "INVALID_PAGE");
    }
    const dir = runDir(id);
    const status = {runId:id, mode:contract.mode};
    if (contract.state !== "dispatched") return {...status, turnStatus:contract.state, doNotResend:true};
    if (contract.threadId) {
      status.threadId = contract.threadId;
      if (!contract.desktopVerified) return {...status, turnStatus:"unconfirmed", doNotResend:true};
    }
    if (fs.existsSync(path.join(dir, "summary.json"))) {
      status.turnStatus = "completed";
      return statusOnly ? status : {...status, ...compactResults(dir, flags)};
    }
    let turn;
    if (contract.mode === "background") {
      turn = api.backgroundStatus(dir, contract.pid);
    } else {
      turn = await api.readAppTurn(contract.threadId);
      if (turn.turnId && turn.turnId === contract.previousTurnId) {
        return {...status, turnStatus:"pending"};
      }
      const changed = contract.turnId && turn.turnId && contract.turnId !== turn.turnId;
      if (changed) {
        // Do not attribute a later user turn to this request.
        return {...status, turnStatus:"superseded", ...(statusOnly ? {} :
          compactReport(readDelivery(dir), Number(flags.page ?? 1)))};
      }
      if (!contract.turnId && turn.turnId) {
        contract.turnId = asId(turn.turnId);
        save(path.join(dir, "contract.json"), contract);
      }
    }
    Object.assign(status, cleanStatus(turn));
    if (statusOnly || status.turnStatus !== "completed" || status.approvalBlocked) return status;
    return {...status, ...compactResults(dir, flags)};
  }

  async function wait(input) {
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

  function auditScope(id) {
    const contract = loadContract(id);
    requireCondition(contract.gitBefore, "GIT_AUDIT_NOT_REQUESTED");
    const summary = path.join(runDir(id), "summary.json");
    requireCondition(fs.existsSync(summary), "READ_SUMMARY_FIRST");
    const claimed = readDelivery(runDir(id), "summary.json").deliverySummary?.changed_files;
    requireCondition(claimed, "INVALID_SUMMARY");
    return computeScopeAudit(contract.cwd, contract.gitBefore, claimed, contract.allowedPaths);
  }

  async function execute(cmd, flags = {}) {
    const fields = {
      "prepare":[], "preview":[], "create-thread":["arg-file"], "send-message":["arg-file"],
      "read-summary":["run-id","thread-id","page","arg-file"], "status":["run-id","thread-id","arg-file"],
      "wait-threads":["arg-file"], "audit-scope":["run-id"],
    };
    requireCondition(Object.hasOwn(fields, cmd), "UNKNOWN_COMMAND");
    requireCondition(Object.keys(flags).every((k) => fields[cmd].includes(k) &&
      typeof flags[k] === "string"), "INVALID_OPTION");
    switch (cmd) {
      case "prepare": return prepare(false);
      case "preview": return prepare(true);
      case "audit-scope": return auditScope(flags["run-id"]);
      case "create-thread":
      case "send-message": return dispatch(cmd, loadInput(flags));
      case "read-summary":
      case "status": {
        const input = loadInput(flags);
        return read({runId:flags["run-id"] ?? input.runId, threadId:flags["thread-id"] ?? input.threadId},
          flags, cmd === "status");
      }
      case "wait-threads": return wait(loadInput(flags));
    }
  }
  return {prepare, dispatch, read, wait, execute};
}

const main = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (main) {
  const {cmd, flags, positional} = parseCliArgs(process.argv.slice(2));
  try {
    requireCondition(positional.length === 0, "INVALID_OPTION");
    const data = await createBridge().execute(cmd, flags);
    console.log(JSON.stringify(data));
    if (data.desktopVerified === false || data.opened === false) process.exitCode = 3;
  } catch (error) {
    // RPC messages, CLI stderr, stack traces, and malformed user content stay local.
    const code = /^[A-Z][A-Z_0-9]+$/.test(error.message) ? error.message :
      error instanceof SyntaxError ? "INVALID_INPUT_JSON" : error.code ?? "BRIDGE_FAILED";
    console.error(JSON.stringify({error:code,
      ...(["create-thread","send-message"].includes(cmd) ? {doNotResend:true} : {})}));
    process.exitCode = 2;
  }
}
