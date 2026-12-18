import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

export const APP_HOME = path.join(os.homedir(), ".codex");
const LOCAL = path.join(os.homedir(), "AppData", "Local");
export const RUN_HOME = path.join(LOCAL, "chatgpt-app-delegate");
const BIN_DIR = path.join(LOCAL, "OpenAI", "Codex", "bin");
const SCHEMA = fileURLToPath(new URL("./delivery.schema.json", import.meta.url));
const EFFORTS = ["ultra", "max", "xhigh", "high", "medium", "low", "minimal", "none"];
const CACHE_TTL = 5 * 60_000;

export function requireCondition(ok, code) {
  if (!ok) throw new Error(code);
}

function compareVersion(a, b) {
  const parts = (id) => /^gpt-(\d+(?:\.\d+)*)(?:-|$)/i.exec(id)?.[1].split(".").map(Number) ?? [];
  const left = parts(a);
  const right = parts(b);
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    const diff = (right[i] ?? 0) - (left[i] ?? 0);
    if (diff) return diff;
  }
  return 0;
}

export function selectModels(catalog) {
  const models = [];
  for (const m of catalog?.models ?? []) {
    if (m?.visibility !== "list" || !/^gpt-[\w.-]+$/i.test(m.slug) || m.disabled || m.hidden) continue;
    // "persistent" describes duration and is not an accepted desktop thinking value.
    const offered = (m.supported_reasoning_levels ?? []).map((level) => level.effort);
    const efforts = EFFORTS.filter((effort) => offered.includes(effort));
    if (!efforts.length || models.some((item) => item.model === m.slug)) continue;
    models.push({ model: m.slug, efforts, priority: m.priority ?? Number.MAX_SAFE_INTEGER });
  }
  models.sort((a, b) => compareVersion(a.model, b.model) || a.priority - b.priority ||
    a.model.localeCompare(b.model));
  requireCondition(models.length, "NO_VISIBLE_MODELS");
  return models.map(({model, efforts}) => ({model, efforts}));
}

export function officialEnv(source = process.env) {
  // Keep Windows and the user's network proxy settings. Neither a provider key
  // nor a parent server/CLI selection should reach this child.
  const env = {};
  for (const [k, v] of Object.entries(source)) {
    if (/^(?:USERPROFILE|HOMEDRIVE|HOMEPATH|USERNAME|COMPUTERNAME|USERDOMAIN|SYSTEMROOT|WINDIR|SYSTEMDRIVE|COMSPEC|APPDATA|LOCALAPPDATA|PROGRAMFILES(?:\(X86\))?|PROGRAMW6432|PROGRAMDATA|PUBLIC|TEMP|TMP|PATH|PATHEXT|NUMBER_OF_PROCESSORS|PROCESSOR_ARCHITECTURE|LANG|LC_ALL|TZ|(?:HTTP|HTTPS|ALL|NO|WS|WSS)_PROXY)$/i.test(k)) {
      env[k] = v;
    }
  }
  return {...env, CODEX_HOME: APP_HOME, NO_COLOR: "1"};
}

export function findDesktopBinary(root = BIN_DIR) {
  requireCondition(fs.existsSync(root), "DESKTOP_BINARY_MISSING");
  const bins = fs.readdirSync(root, { withFileTypes: true })
    .filter((d) => d.isDirectory() && /^[a-f0-9]{8,64}$/i.test(d.name))
    .map((d) => path.join(root, d.name, "codex.exe"))
    .filter((p) => fs.existsSync(p) && fs.lstatSync(p).isFile())
    .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
  const file = bins[0] ?? path.join(root, "codex.exe");
  requireCondition(fs.existsSync(file) && fs.lstatSync(file).isFile() &&
    path.resolve(fs.realpathSync(file)).toLowerCase() === path.resolve(file).toLowerCase(),
    "DESKTOP_BINARY_MISSING");
  return file;
}

export function checkRouting(home = APP_HOME) {
  // login status and debug models have no --ignore-user-config. Refuse any
  // provider overrides before these metadata calls. Never inspect auth.json.
  const read = (name) => {
    const f = path.join(home, name);
    return fs.existsSync(f) ? fs.readFileSync(f, "utf8").replace(/^\uFEFF/, "") : "";
  };
  const config = read("config.toml").replace(/^\s*#.*$/gm, "").replace(/['"]/g, "");
  const unsafe = /^\s*(?:(?:[^\s=]+\.)?(?:openai_base_url|chatgpt_base_url|model_catalog_json|profile)\s*=|(?:\[\s*)?(?:[\w.-]+\.)?model_providers\s*\.\s*openai\b|(?:[\w.-]+\.)?model_provider\s*=\s*(?!\s*openai\s*(?:#.*)?$)|forced_login_method\s*=\s*api\b)/im;
  requireCondition(!unsafe.test(config), "DESKTOP_PROVIDER_OVERRIDE");
  const store = /^\s*cli_auth_credentials_store\s*=\s*(\w+)/mi.exec(config)?.[1] ?? "file";
  requireCondition(["file", "keyring", "auto"].includes(store), "UNSUPPORTED_AUTH_STORE");
  const dotenv = read(".env");
  requireCondition(!/^\s*(?:export\s+)?(?:OPENAI_|CODEX_|AGENT_SWITCH_|AZURE_OPENAI_|CHATGPT_)[\w]*\s*=/im.test(dotenv),
    "DESKTOP_ENV_OVERRIDE");
  return store;
}

function getNativeOutput(exe, args, timeout = 10000) {
  const result = spawnSync(exe, args, {
    cwd: APP_HOME, env: officialEnv(), encoding: "utf8", windowsHide: true,
    timeout, maxBuffer: 8 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"],
  });
  return {ok: result.status === 0 && !result.error,
    stdout: result.stdout ?? "", stderr: result.stderr ?? ""};
}

export function verifyLogin(exe, store, run = getNativeOutput) {
  const r = run(exe, ["--no-daemon", "-c", 'model_provider="openai"', "-c",
    "cli_auth_credentials_store=" + JSON.stringify(store), "login", "status"]);
  const text = r.stdout + "\n" + r.stderr;
  requireCondition(r.ok && /^Logged in (using|with) ChatGPT\s*$/im.test(text) &&
    !/api[ -]?key/i.test(text), "OFFICIAL_CHATGPT_LOGIN_REQUIRED");
}

export function officialAccount() {
  requireCondition(process.platform === "win32", "WINDOWS_REQUIRED");
  const store = checkRouting();
  const exe = findDesktopBinary();
  verifyLogin(exe, store);
  const stat = fs.statSync(exe);
  return {exe, store, binaryVersion: path.basename(path.dirname(exe)) + ":" + stat.size + ":" + stat.mtimeMs};
}

export function discoverModels(account, home = APP_HOME, run = getNativeOutput, now = Date.now()) {
  const cached = () => {
    const entries = [];
    for (const name of ["models_cache.json", "models_cache.codex_work_desktop.json"]) {
      try {
        const data = JSON.parse(fs.readFileSync(path.join(home, name), "utf8"));
        const stamp = Date.parse(data.fetched_at);
        if (Number.isFinite(stamp) && stamp <= Date.now() + 60_000) {
          entries.push({stamp, models: selectModels(data)});
        }
      } catch { /* Fall back to the other official cache or refresh. */ }
    }
    return entries.sort((a,b) => b.stamp - a.stamp)[0];
  };
  let current = cached();
  if (!current || now - current.stamp > CACHE_TTL) {
    // Ask only for model metadata, never infer availability from --bundled.
    run(account.exe, ["--no-daemon", "-c", 'model_provider="openai"', "-c",
      "cli_auth_credentials_store=" + JSON.stringify(account.store), "debug", "models"], 20000);
    current = cached();
    // The CLI may emit its older bundled catalog on network errors. Do not
    // turn that silent fallback into a recommendation for this account.
    requireCondition(current && now - current.stamp <= CACHE_TTL, "OFFICIAL_MODEL_CATALOG_UNAVAILABLE");
  }
  return current.models;
}

export function buildBackgroundArgs(input, dir, store) {
  return [
    "--no-daemon", "exec", "--ephemeral", "--ignore-user-config", "--json",
    "--skip-git-repo-check", "--color", "never", "--disable", "plugins",
    "--sandbox", input.workspaceWrite === true ? "workspace-write" : "read-only",
    "-c", 'model_provider="openai"', "-c", 'forced_login_method="chatgpt"',
    "-c", "cli_auth_credentials_store=" + JSON.stringify(store),
    "-m", input.model, "-c", "model_reasoning_effort=" + JSON.stringify(input.thinking),
    "-C", input.cwd, "--output-schema", SCHEMA, "-o", path.join(dir, "result.json"), "-",
  ];
}

// The detached worker receives the prompt only on stdin. Persist the final
// structured answer and process completion, without transcripts or stderr.
export async function startBackground(account, input, dir, prompt, launch = spawn) {
  const worker = new URL("./background_worker.mjs", import.meta.url);
  const child = launch(process.execPath, [fileURLToPath(worker), input.runId], {
    cwd:dir, detached:true, shell:false, windowsHide:true,
    stdio:["pipe", "ignore", "ignore"], env:officialEnv(),
  });
  await new Promise((resolve, reject) => {
    const fail = () => reject(new Error("BACKGROUND_START_FAILED"));
    child.once("error", fail);
    child.stdin.once("error", fail);
    child.stdin.end(JSON.stringify({prompt, binaryVersion:account.binaryVersion}), resolve);
  });
  child.unref();
  return {pid:child.pid};
}

export function backgroundStatus(dir, pid) {
  const file = path.join(dir, "done.json");
  if (fs.existsSync(file)) {
    try {
      const {success} = JSON.parse(fs.readFileSync(file, "utf8"));
      if (success === true) return {turnStatus:"completed"};
      if (success === false) return {turnStatus:"failed", error:"BACKGROUND_TURN_FAILED"};
    } catch { /* The completion marker may still be incomplete. */ }
  }
  if (Number.isInteger(pid) && pid > 0) {
    try { process.kill(pid, 0); return {turnStatus:"inProgress"}; }
    catch (e) { if (e.code === "EPERM") return {turnStatus:"inProgress"}; }
  }
  return {turnStatus:"failed", error:"BACKGROUND_EXIT_WITHOUT_COMPLETION"};
}
