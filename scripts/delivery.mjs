import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { officialEnv } from "./official_codex.mjs";

const SCHEMA = JSON.parse(fs.readFileSync(new URL("./delivery.schema.json", import.meta.url), "utf8"));

export function toStringArray(val) {
  if (Array.isArray(val)) {
    return val.map((x) => String(x ?? "").trim()).filter(Boolean);
  }
  if (typeof val === "string" && val.trim()) {
    return [val.trim()];
  }
  return [];
}

export function isRelativeFile(p) {
  return typeof p === "string" && Boolean(p.trim()) &&
    !/^[\\/]|[:\u0000-\u001f]/.test(p.trim()) && !p.split(/[\\/]/).includes("..");
}

export function normalizeRelPath(p) {
  if (!p) return "";
  return String(p)
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\.\/+/, "")
    .replace(/\/+$/, "");
}

export function compilePromptWithContract(input, dir) {
  const sections = [input.prompt.trim()];
  for (const [name, label] of [
    ["baselineAssumptions", "请保留以下假设，发生变化时逐项说明"],
    ["allowedPaths", "任务涉及的项目路径"],
  ]) {
    const values = toStringArray(input[name]);
    if (values.length) sections.push(label + "\n" + values.map((v) => "- " + v).join("\n"));
  }
  if (!input.workspaceWrite) {
    sections.push("本次项目只读。不得更改项目或其他资料。");
  }
  if (input.mode === "foreground") {
    const instructions = path.join(dir, "handoff.md");
    sections.push("请用自然语言向我说明进展、结论、依据和需要注意的事项。仅对独立回执有额外写入授权，若权限允许，请按本地文件「" +
      instructions + "」的说明单独保存简短摘要。若没有权限，请跳过回执。聊天里不用展示摘要格式。");
  } else {
    sections.push("仅按指定结构交付事实。使用任务语言，保留关键数字、假设变化、验证结果和未解决事项。" +
      "不要附带对话原文、长篇解释、推理过程或命令日志。");
  }
  return sections.join("\n\n");
}

export function writeHandoff(dir) {
  const result = path.join(dir, "result.json");
  const example = {outcome:"completed", summary:"", assumption_changes:[], changed_files:[], self_check:"", open_risks:[]};
  const body = [
    "请在完成任务、发出最终答复之前，把本轮结果写入下面的独立文件（UTF-8 JSON）。",
    result,
    "这份本地回执是任务交接的一部分。不要更改目录中的其他文件。项目本身仍遵守原有读写范围。",
    "以任务所用语言写简短事实。只列结论、关键数字和必要变更。不要复制对话、代码、日志或推理过程。",
    "outcome 必须是 completed、partial、blocked 或 failed。summary 必填，限 200 字。",
    "assumption_changes 逐项列出变更的假设、参数和范围。changed_files 只列项目相对路径。",
    "self_check 说明实际验证及结果，未运行就写未运行。open_risks 列出未解决问题。空列表表示没有对应项。",
    "请按以下字段填写，聊天中的回答直接面向用户，可以使用正常的段落、表格、公式或代码。",
    JSON.stringify(example),
  ];
  fs.writeFileSync(path.join(dir, "handoff.md"), body.join("\n"), {encoding:"utf8", flag:"wx"});
}

export function cleanPlainString(val, maxChars) {
  if (val === null || val === undefined) return "";
  let text = typeof val === "string" ? val : JSON.stringify(val);
  text = text.replace(/```[\s\S]*?```/g, "[code omitted]");
  text = text.replace(/<\/?(?:DERIVATION_LOG|DELIVERY_SUMMARY_JSON)>/gi, "").replace(/\s+/g, " ").trim();
  if (text.length > maxChars) {
    return `${text.slice(0, Math.max(0, maxChars - 1))}…`;
  }
  return text;
}

// No recovery from neighboring prose, markdown, tool output or a different turn.
export function sanitizeDelivery(obj) {
  const invalid = {formatStatus:"summary_invalid", deliverySummary:null};
  if (!obj || typeof obj !== "object" || Array.isArray(obj) ||
      Object.keys(obj).length !== SCHEMA.required.length) return invalid;
  for (const key of SCHEMA.required) {
    const def = SCHEMA.properties[key];
    const value = obj[key];
    if (def.type === "array") {
      if (!Array.isArray(value) || !value.every((s) => typeof s === "string" && s.trim())) return invalid;
    } else if (typeof value !== "string" || !value.trim() || (def.enum && !def.enum.includes(value))) {
      return invalid;
    }
  }
  if (obj.changed_files.some((p) => !isRelativeFile(p))) return invalid;
  const summary = cleanPlainString(obj.summary, 200);
  if (!summary || summary === "[code omitted]") return invalid;
  const clean = (values, max) => values.map((v) => cleanPlainString(v, max)).filter(Boolean);
  return {
    formatStatus:"sanitized_ok",
    deliverySummary: {
      outcome: obj.outcome, summary,
      assumption_changes: clean(obj.assumption_changes, 140),
      changed_files: clean(obj.changed_files.map(normalizeRelPath), 220),
      self_check: cleanPlainString(obj.self_check, 120),
      open_risks: clean(obj.open_risks, 140),
    },
  };
}

export function readDelivery(dir, name = "result.json") {
  const file = path.join(dir, name);
  if (!fs.existsSync(file)) return {formatStatus:"summary_missing", deliverySummary:null};
  try {
    const st = fs.lstatSync(file);
    if (st.isFile() && st.size <= 512 * 1024) {
      return sanitizeDelivery(JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "")));
    }
  } catch { /* Quarantine malformed or partially written data. */ }
  return {formatStatus:"summary_invalid", deliverySummary:null};
}

// An opt-in Git check. Run only in a trusted repository, outside summary reads.
export function captureGitSnapshot(cwd) {
  if (!cwd || !fs.existsSync(path.join(cwd, ".git"))) return null;
  const res = spawnSync("git", ["--no-optional-locks", "-c", "core.fsmonitor=false", "-C", cwd,
    "status", "--porcelain=v1", "-z", "--no-renames", "--ignore-submodules=all", "-uall"], {
    encoding:"utf8", windowsHide:true, env:officialEnv(), timeout:8000, maxBuffer:4 * 1024 * 1024,
  });
  if (res.status !== 0 || res.error) return null;
  const files = Object.create(null);
  for (const line of res.stdout.split("\0")) {
    if (!line) continue;
    const file = line.slice(3);
    if (!isRelativeFile(file)) return null;
    let stat;
    try { stat = fs.lstatSync(path.join(cwd, file)); } catch { /* missing file */ }
    files[file] = [line.slice(0, 2), stat?.size, stat?.mtimeMs];
  }
  return files;
}

export function computeScopeAudit(cwd, before, claimed, allowedPaths) {
  const after = captureGitSnapshot(cwd);
  if (!before || !after) return {gitAvailable:false};
  const paths = new Set([...Object.keys(before), ...Object.keys(after)]);
  const changed = [...paths].filter((p) =>
    JSON.stringify(before[p]) !== JSON.stringify(after[p])).sort();
  const reported = new Set(claimed.map((p) => normalizeRelPath(p).toLowerCase()));
  const allowed = allowedPaths.map((p) => normalizeRelPath(p).toLowerCase());
  return {
    gitAvailable:true, changedCount:changed.length,
    unclaimedChanges:changed.filter((p) => !reported.has(p.toLowerCase())),
    outOfScopeFiles:!allowed.length ? [] : changed.filter((p) => !allowed.some((prefix) =>
      p.toLowerCase() === prefix || p.toLowerCase().startsWith(prefix + "/"))),
  };
}

// Keep stdout small even for a large code review. All counts and overflow
// indicators are local. Page N reads the same sanitized lists without GPT.
export function compactReport(result, page = 1) {
  const omitted = {};
  const slice = (name, values, n) => {
    if (values.length > n * page) omitted[name] = values.length - n * page;
    return values.slice(n * (page - 1), n * page);
  };
  const s = result.deliverySummary;
  const deliverySummary = s ? {
    outcome: s.outcome, summary:s.summary, self_check:s.self_check,
    assumption_changes: slice("assumption_changes", s.assumption_changes, 4),
    changed_files: slice("changed_files", s.changed_files, 6),
    open_risks: slice("open_risks", s.open_risks, 4),
  } : null;
  return {formatStatus:result.formatStatus, deliverySummary,
    ...(Object.keys(omitted).length ? {omitted, nextPage:page+1} : {})};
}
