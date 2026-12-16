import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import {
  RUN_HOME, buildBackgroundArgs, officialAccount, requireCondition, officialEnv,
} from "./official_codex.mjs";

export function runWorker(dir, id, envelope, getAccount = officialAccount, run = spawnSync) {
  const contract = JSON.parse(fs.readFileSync(path.join(dir, "contract.json"), "utf8"));
  requireCondition(contract.runId === id && contract.mode === "background" &&
    ["dispatching", "dispatched"].includes(contract.state), "WORKER_REQUEST_INVALID");
  // Only one worker can claim this previously confirmed background run.
  fs.writeFileSync(path.join(dir, "started"), "", {flag:"wx", mode:0o600});
  let success = false;
  try {
    const account = getAccount();
    requireCondition(envelope.binaryVersion === account.binaryVersion, "BINARY_CHANGED");
    const result = run(account.exe, buildBackgroundArgs(contract, dir, account.store), {
      cwd:contract.cwd, input:envelope.prompt, windowsHide:true, shell:false,
      env:officialEnv(), stdio:["pipe", "ignore", "ignore"],
    });
    success = result.status === 0 && !result.error;
  } finally {
    fs.writeFileSync(path.join(dir, "done.json"), JSON.stringify({success}), {flag:"wx", mode:0o600});
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const id = process.argv[2];
  requireCondition(/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(id), "INVALID_ID");
  const dir = path.join(RUN_HOME, "runs", id);
  requireCondition(path.resolve(process.cwd()) === dir, "WORKER_DIRECTORY_MISMATCH");
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  runWorker(dir, id, JSON.parse(Buffer.concat(chunks).toString("utf8")));
}
