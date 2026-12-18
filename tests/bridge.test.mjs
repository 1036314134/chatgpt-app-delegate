// Offline tests only. Fixtures never call Codex or touch a user's App threads.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawn, execFileSync } from "node:child_process";
import { runWorker } from "../scripts/background_worker.mjs";
import { createBridge } from "../scripts/chatgpt_app_bridge.mjs";
import {
  APP_HOME, selectModels, officialEnv, verifyLogin, checkRouting, findDesktopBinary,
  discoverModels, buildBackgroundArgs, startBackground, backgroundStatus,
} from "../scripts/official_codex.mjs";
import {
  sanitizeDelivery,
} from "../scripts/delivery.mjs";
import { localPath, restrictedContext, foregroundTarget, startForeground } from "../scripts/desktop_app.mjs";

const base = fs.realpathSync(import.meta.dirname);
function scratch(t) {
  const root = fs.mkdtempSync(path.join(base,".delegate-fixture-"));
  t.after(() => {
    const actual = fs.realpathSync(root);
    assert.equal(path.dirname(actual), base);
    assert.match(path.basename(actual), /^\.delegate-fixture-[a-zA-Z0-9]+$/);
    fs.rmSync(actual, {recursive:true, maxRetries:5, retryDelay:100});
  });
  return root;
}

const catalog = (slug, levels, priority=2, visibility="list") => ({
  slug, supported_reasoning_levels:levels.map((effort) => ({effort})), priority, visibility,
});
const syntheticModels = [
  catalog("gpt-8.9-small",["low","xhigh","ultra"],1),
  catalog("gpt-8.10-example",["low","ultra","max","persistent"]),
  catalog("gpt-9-hidden",["ultra"],0,"hide"),
  catalog("gpt-8-basic",["high","low"]),
];
const result = () => ({
  outcome:"completed", summary:"两项检查已通过", assumption_changes:[],
  changed_files:["src/main.js"], self_check:"2/2 通过", open_risks:[],
});
function setup(t) {
  const root = scratch(t);
  const cwd = path.join(root,"带空格的工作 目录");
  fs.mkdirSync(cwd);
  const state = {
    threadId:crypto.randomUUID(), turnId:crypto.randomUUID(), calls:[],
    models:selectModels({models:syntheticModels}), status:"inProgress",
  };
  const api = {
    officialAccount:() => ({binaryVersion:"sample",store:"file",exe:"must-not-run"}),
    discoverModels:() => state.models,
    foregroundTarget:async (input) => ({cwd, threadId:input.threadId}),
    startForeground:async (input, dest, prompt) => {
      state.calls.push({mode:"foreground", prompt, input, dest});
      return {threadId:state.threadId, turnId:state.turnId, desktopVerified:true, opened:true,
        response:"NEVER_FORWARD_APP_DATA"};
    },
    startBackground:async (account, input, dir) => {
      state.calls.push({mode:"background",account,input,dir});
      return {pid:42};
    },
    backgroundStatus:() => ({turnStatus:state.status, raw:"NEVER_FORWARD_RAW_EVENT"}),
    readAppTurn:async () => ({turnId:state.turnId, turnStatus:state.status,
      message:"NEVER_FORWARD_APP_TEXT", approvalBlocked:state.blocked}),
  };
  const bridge = createBridge(root,api);
  const confirm = (mode="background") => {
    const q = bridge.prepare();
    return {confirmed:true,confirmationId:q.confirmationId,mode,...q.recommended,
      prompt:"检查项目，只改授权路径。",allowedPaths:["src/"],baselineAssumptions:["保持接口不变"],
      cwd};
  };
  const dir = (input) => path.join(root,"runs",input.confirmationId);
  const write = (input, obj = result()) => fs.writeFileSync(path.join(dir(input),"result.json"),
    typeof obj === "string" ? obj : JSON.stringify(obj));
  return {root,cwd,state,api,bridge,confirm,dir,write};
}

test("model ranking compares numeric versions, skips hidden entries and treats duration separately", () => {
  const list = selectModels({models:syntheticModels});
  assert.deepEqual(list.map((m) => m.model),["gpt-8.10-example","gpt-8.9-small","gpt-8-basic"]);
  assert.deepEqual(list[0].efforts, ["ultra","max","low"]);
  assert.equal(list[2].efforts[0],"high");
  assert.throws(() => selectModels({models:[syntheticModels[2]]}), /NO_VISIBLE_MODELS/);
});

test("fresh model discovery is local, stale discovery only refreshes official metadata", (t) => {
  const root = scratch(t), file=path.join(root,"models_cache.json");
  const write = (stamp) => fs.writeFileSync(file,JSON.stringify({fetched_at:new Date(stamp).toISOString(),models:syntheticModels}));
  const account={exe:"example",store:"file"};
  write(Date.now());
  const initial = discoverModels(account,root,()=>assert.fail("unexpected refresh"));
  write(0);
  assert.throws(()=>discoverModels(account,root,()=>({ok:true,stdout:'{"models":[]}'})),/CATALOG_UNAVAILABLE/);
  const refreshed=discoverModels(account,root,(exe,args)=>{
    assert.equal(exe,account.exe);
    assert.deepEqual(args.slice(-2),["debug","models"]);
    write(Date.now()); return {ok:true};
  });
  assert.deepEqual(initial,refreshed);
});

test("chooses only the versioned desktop installation, never PATH or a service shim", (t) => {
  const root=scratch(t);
  fs.writeFileSync(path.join(root,"codex.cmd"),"");
  assert.throws(()=>findDesktopBinary(root),/BINARY_MISSING/);
  fs.mkdirSync(path.join(root,"aabbccdd"));
  for (const d of [root,path.join(root,"aabbccdd")]) fs.writeFileSync(path.join(d,"codex.exe"),"");
  assert.equal(findDesktopBinary(root),path.join(root,"aabbccdd","codex.exe"));
});

test("official environment keeps network connectivity but excludes service, remote host and auth overrides", () => {
  const e = officialEnv({CODEX_HOME:"non-official",PATH:"local-path",http_proxy:"proxy",
    OpenAI_api_key:"x", CODEX_API_KEY:"x", OPENAI_BASE_URL:"x",
    CODEX_THREAD_ID:"x", CODEX_REMOTE:"x", CODEX_ACCESS_TOKEN:"x", NODE_OPTIONS:"x", UNRELATED_VAR:"x"});
  assert.deepEqual(e,{CODEX_HOME:APP_HOME,PATH:"local-path",http_proxy:"proxy",NO_COLOR:"1"});
});

test("login preflight only accepts a successful ChatGPT status, never echoes stderr or tokens", () => {
  const check=(stderr, ok=true)=>verifyLogin("example","file",()=>({ok,stderr,stdout:""}));
  check("Logged in using ChatGPT\r\n");
  for(const msg of ["Logged in using an API key - BLOCK_ME","Not logged in","unavailable",""]) {
    assert.throws(()=>check(msg),{message:"OFFICIAL_CHATGPT_LOGIN_REQUIRED"});
  }
  assert.throws(()=>check("Logged in using ChatGPT",false),/OFFICIAL_CHATGPT_LOGIN_REQUIRED/);
});

test("rejects active provider or home overrides without changing config or the user's login", (t) => {
  const root=scratch(t);
  const cfg=(value)=>fs.writeFileSync(path.join(root,"config.toml"),value);
  cfg('model_provider="openai"\ncli_auth_credentials_store = "file"\n[model_providers.unused]\nname="other"');
  assert.equal(checkRouting(root),"file");
  for (const s of ['model_provider="other"','openai_base_url = "custom"','chatgpt_base_url="custom"',
    '[model_providers."openai"]','model_catalog_json = "custom"', 'profile="other"']) {
    cfg(s); assert.throws(()=>checkRouting(root),/PROVIDER_OVERRIDE/);
  }
  cfg("");
  fs.writeFileSync(path.join(root,".env"),"CODEX_HOME=fixture");
  assert.throws(()=>checkRouting(root),/ENV_OVERRIDE/);
});

test("new runs and follow-ups reject obsolete flags, missing choices and stale confirmations", async (t) => {
  const {bridge,state,confirm}=setup(t);
  await assert.rejects(bridge.dispatch("create-thread",{modelAndThinkingConfirmed:true}),/FRESH_CONFIRMATION/);
  await assert.rejects(bridge.dispatch("send-message",{keepThreadModel:true}),/FRESH_CONFIRMATION/);
  const input=confirm();
  for (const [key,value] of [["confirmed",false],["mode",null],["mode","unknown"],["model",""],
    ["thinking",""],["thinking","persistent"],["model","gpt-9-hidden"],["keepThreadModel",true],
    ["disableOutputContract",true],["workspaceWrite","yes"],["hostId","remote"],["cwd","relative"]]) {
    await assert.rejects(bridge.dispatch("create-thread",{...input,[key]:value}));
  }
  state.models=[{model:"gpt-10",efforts:["ultra"]},...state.models];
  await assert.rejects(bridge.dispatch("create-thread",input),/CATALOG_CHANGED_RECONFIRM/);
  assert.equal(state.calls.length,0);
});

test("two attempts with one confirmation can dispatch at most once", async (t) => {
  const {bridge,state,confirm}=setup(t);
  const input=confirm("foreground");
  const both=await Promise.allSettled([bridge.dispatch("create-thread",input),bridge.dispatch("create-thread",input)]);
  assert.equal(both.filter((q)=>q.status==="fulfilled").length,1);
  assert.equal(state.calls.length,1);
  assert.match(both.find((x)=>x.status==="rejected").reason.message,/ALREADY_USED/);
});

test("a lost receipt cannot trigger a retry or a change of service",async (t)=>{
  const {api,bridge,state,confirm}=setup(t);
  const input=confirm();
  api.startBackground=async()=>{state.calls.push("started");throw Error("TIMEOUT");};
  await assert.rejects(bridge.dispatch("create-thread",input),/TIMEOUT/);
  await assert.rejects(bridge.dispatch("create-thread",input),/ALREADY_USED/);
  assert.equal((await bridge.read({runId:input.confirmationId})).doNotResend,true);
  assert.deepEqual(state.calls,["started"]);
});

test("background launch is a hidden ephemeral official process with an independent schema and no desktop calls", async (t) => {
  const {bridge,state,api,confirm,dir,write}=setup(t);
  api.foregroundTarget=()=>assert.fail("cannot contact the app");
  api.readAppTurn=()=>assert.fail("cannot read the app");
  const input=confirm();
  const receipt=await bridge.dispatch("create-thread",input);
  assert.equal(receipt.ephemeral,true);
  assert.equal(receipt.threadId,undefined);
  assert.equal(state.calls[0].mode,"background");
  const args=buildBackgroundArgs(input,dir(input),"file");
  for (const value of ["exec","--ephemeral","--ignore-user-config","--json","--output-schema",
    'model_provider="openai"','forced_login_method="chatgpt"','model_reasoning_effort="ultra"',input.model,input.cwd]) {
    assert.ok(args.includes(value),value);
  }
  assert.equal(args.at(-1),"-");
  assert.equal(args[args.indexOf("--sandbox")+1], "read-only");
  const writeArgs = buildBackgroundArgs({...input, workspaceWrite:true},dir(input),"file");
  assert.equal(writeArgs[writeArgs.indexOf("--sandbox")+1], "workspace-write");
  assert.ok(!args.includes(input.prompt));
  assert.equal(fs.existsSync(path.join(dir(input),"handoff.md")),false);
  assert.equal((await bridge.read(receipt)).turnStatus,"inProgress");
  state.status="completed";
  write(input);
  const out=await bridge.read(receipt);
  assert.equal(out.deliverySummary.summary,result().summary);
  assert.doesNotMatch(JSON.stringify(out),/NEVER_FORWARD|quarantine|stderr|prompt\.md/);
});

test("foreground prompt is readable, with a separate result and no automatic repair", async (t) => {
  const {bridge,state,confirm,dir,write}=setup(t);
  const input=confirm("foreground");
  const output=await bridge.dispatch("create-thread",input);
  const actual=state.calls[0].prompt;
  assert.match(actual,/自然语言/);
  assert.match(actual,/保持接口不变/);
  assert.match(actual,/handoff\.md/);
  assert.doesNotMatch(actual,/DELIVERY_SUMMARY_JSON|DERIVATION_LOG|assumption_changes|self_check/);
  assert.match(fs.readFileSync(path.join(dir(input),"handoff.md"),"utf8"),/result\.json/);
  assert.doesNotMatch(JSON.stringify(output),/NEVER_FORWARD/);
  state.status="completed";
  assert.equal((await bridge.read(output)).formatStatus,"summary_missing");
  write(input,"{}");
  assert.equal((await bridge.read(output)).formatStatus,"summary_invalid");
  write(input,"malformed text");
  assert.equal((await bridge.read(output)).formatStatus,"summary_invalid");
  write(input,"\uFEFF"+JSON.stringify(result()));
  const clean=await bridge.read(output);
  assert.equal(clean.formatStatus,"sanitized_ok");
  assert.equal(state.calls.length,1);
  assert.doesNotMatch(JSON.stringify(clean),/NEVER_FORWARD/);
});

test("follow-up asks afresh and never binds the next human answer to an older task", async(t)=>{
  const {bridge,state,confirm,write,dir}=setup(t);
  const original=confirm("foreground");
  const receipt=await bridge.dispatch("create-thread",original);
  write(original);
  await assert.rejects(bridge.dispatch("send-message",{...original,threadId:state.threadId}),/ALREADY_USED/);
  state.turnId=crypto.randomUUID();
  const follow={...confirm("foreground"),threadId:state.threadId,model:"gpt-8-basic",thinking:"high"};
  delete follow.allowedPaths; delete follow.baselineAssumptions;
  const receipt2=await bridge.dispatch("send-message",follow);
  assert.notEqual(receipt2.runId,receipt.runId);
  assert.doesNotMatch(state.calls.at(-1).prompt,/保持接口不变/);
  assert.equal(fs.existsSync(path.join(dir(follow),"prompt.md")),false);
  state.status="completed";
  write(follow,{...result(),summary:"新的问题"});
  assert.equal((await bridge.read(receipt)).turnStatus,"superseded");
  assert.equal((await bridge.read(receipt)).deliverySummary.summary,result().summary);
  assert.equal((await bridge.read(receipt2)).deliverySummary.summary,"新的问题");
  assert.equal((await bridge.read({threadId:state.threadId})).deliverySummary.summary,"新的问题");
});

test("status and waiting never expose arbitrary fields or run verification",async (t)=>{
  const {bridge,state,confirm}=setup(t);
  const receipt=await bridge.dispatch("create-thread",confirm("foreground"));
  const pending=await bridge.wait({targets:[receipt],timeoutMs:0});
  assert.equal(pending.timedOut,true);
  state.blocked=true;
  const waiting=await bridge.wait({targets:[receipt]});
  assert.equal(waiting.polls[0].approvalBlocked,true);
  assert.doesNotMatch(JSON.stringify(waiting),/NEVER_FORWARD|deliverySummary|verificationReport/);
  await assert.rejects(bridge.execute("raw",{tool:"send_message_to_thread"}),/UNKNOWN_COMMAND/);
  await assert.rejects(bridge.execute("read-thread",{"allow-raw":true}),/UNKNOWN_COMMAND/);
  await assert.rejects(bridge.read({runId:"../outside"}),/INVALID_ID/);
});

test("empty and oversized results fail closed, long lists are available by page",async(t)=>{
  for (const obj of [{},null,[],{...result(),summary:" "},{...result(),self_check:[]},
    {...result(),hidden:"NEVER_FORWARD"},{...result(),outcome:"invalid"}]) {
    assert.equal(sanitizeDelivery(obj).deliverySummary,null);
  }
  const {bridge,state,confirm,write}=setup(t);
  const input=confirm();
  const task=await bridge.dispatch("create-thread",input);
  state.status="completed";
  write(input,"a".repeat(530000));
  assert.equal((await bridge.read(task)).formatStatus,"summary_invalid");
  write(input,{...result(),summary:"短".repeat(400),open_risks:Array(10).fill("注意"),
    assumption_changes:Array(11).fill("参数变化"),changed_files:Array(40).fill("test.md")});
  const page=await bridge.read(task);
  assert.equal(page.deliverySummary.summary.length,200);
  assert.equal(page.omitted.assumption_changes,7);
  assert.equal(page.nextPage,2);
  assert.equal((await bridge.read(task,{page:3})).deliverySummary.open_risks.length,2);
  assert.equal((await bridge.read(task,{page:7})).nextPage,undefined);
});

test("Git scope checks are independent, opt in and never run on summary reads", async(t) => {
  const {bridge,state,confirm,write,cwd}=setup(t);
  execFileSync("git", ["init","-q",cwd], {windowsHide:true});
  const input=confirm();
  await assert.rejects(bridge.dispatch("create-thread", {...input,verificationCommands:["example"]}),
    /UNKNOWN_INPUT_FIELD/);
  const receipt = await bridge.dispatch("create-thread", {...input,auditGit:true});
  const flags = {"run-id":receipt.runId};
  await assert.rejects(bridge.execute("read-summary",{...flags,"verify-cmd":"anything"}), /INVALID_OPTION/);
  await assert.rejects(bridge.execute("audit-scope",flags), /READ_SUMMARY_FIRST/);
  fs.writeFileSync(path.join(cwd,"额外改动.txt"),"test");
  fs.writeFileSync(path.join(cwd,"test.txt"),"test");
  write(input);
  state.status="completed";
  const output = await bridge.read(receipt);
  assert.equal(output.scopeAudit,undefined);
  assert.equal(output.verificationReport,undefined);
  const audit = await bridge.execute("audit-scope",flags);
  assert.equal(audit.changedCount, 2);
  assert.deepEqual(audit.outOfScopeFiles, ["test.txt","额外改动.txt"]);
  const other = await bridge.dispatch("create-thread",confirm());
  await assert.rejects(bridge.execute("audit-scope",{"run-id":other.runId}), /GIT_AUDIT_NOT_REQUESTED/);
});

test("desktop drive and UNC paths compare consistently with project paths",()=>{
  const drivePath = path.win32.join("X:" + path.win32.sep, "demo");
  assert.equal(localPath(path.win32.toNamespacedPath(drivePath)),drivePath);
  assert.equal(localPath("\\\\?\\UNC\\server\\share"),"\\\\server\\share");
});

test("independent foreground result survives human follow-ups, file edits and closing the App",async(t)=>{
  const {api,bridge,state,confirm,write}=setup(t);
  const input=confirm("foreground");
  const task=await bridge.dispatch("create-thread",input);
  write(input); state.status="completed";
  const report=await bridge.read(task);
  write(input,{...result(),summary:"later description"});
  state.turnId=crypto.randomUUID();
  api.readAppTurn=async()=>assert.fail("a harvested result must not read another turn");
  assert.deepEqual(await bridge.read(task),report);
  assert.equal((await bridge.read(task,{},true)).turnStatus,"completed");
});

test("CLI input accepts Windows UTF-8 BOM and rejects bypass flags without launching a real task",async(t)=>{
  const {bridge,state,root}=setup(t);
  const info=await bridge.execute("prepare");
  const f=path.join(root,"参数.json");
  const input={confirmed:true,confirmationId:info.confirmationId,...info.recommended,
    mode:"background",cwd:root,prompt:"样例"};
  fs.writeFileSync(f,"\uFEFF"+JSON.stringify(input));
  const receipt=await bridge.execute("create-thread",{"arg-file":f});
  assert.equal(receipt.runId,info.confirmationId);
  assert.equal(state.calls.length,1);
  assert.equal((await bridge.execute("status",{"run-id":receipt.runId})).turnStatus,"inProgress");
  await assert.rejects(bridge.execute("create-thread",{"arg-file":f}),/ALREADY_USED/);
});

test("the displayed mode choices always contain the current recommended model and maximum effort",t=>{
  const {state,bridge}=setup(t);
  for (const [model,effort] of [["gpt-8.10-example","ultra"],["gpt-10","xhigh"]]) {
    const q=bridge.prepare();
    assert.equal(q.recommended.model,model);
    assert.equal(q.recommended.thinking,effort);
    assert.ok(q.options[0].startsWith("后台"));
    assert.ok(q.options[1].startsWith("前台"));
    assert.ok(q.options.slice(0,2).every((v)=>v.includes(model+" + "+effort)));
    assert.deepEqual(q.options.slice(2),["自选运行方式、模型和思考强度","取消"]);
    state.models=[{model:"gpt-10",efforts:["xhigh","low"]}];
  }
});

test("login lost after asking blocks the actual dispatch in both modes",async(t)=>{
  const {state,api,bridge,confirm}=setup(t);
  const inputs=[confirm("foreground"),confirm("background")];
  api.officialAccount=()=>{throw Error("OFFICIAL_CHATGPT_LOGIN_REQUIRED")};
  for(const input of inputs) {
    await assert.rejects(bridge.dispatch("create-thread",input),/OFFICIAL_CHATGPT_LOGIN_REQUIRED/);
  }
  assert.equal(state.calls.length,0);
});

test("an approval state cannot pass as completed or leak the previous result",async(t)=>{
  const {bridge,confirm,state,write}=setup(t);
  const input=confirm("foreground");
  const receipt=await bridge.dispatch("create-thread",input);
  write(input);
  state.status="completed";
  state.blocked=true;
  const r=await bridge.read(receipt);
  assert.equal(r.approvalBlocked,true);
  assert.equal(r.deliverySummary,undefined);
});

test("the worker pipe carries UTF-8 without prompt arguments, raw events or error logs", async t=>{
  const dir=scratch(t), runId=crypto.randomUUID();
  const input={runId,cwd:dir,state:"dispatching",mode:"background",model:"gpt-example",thinking:"high"};
  const account={binaryVersion:"example-1",exe:"desktop-mock",store:"file"};
  const prompt="中文输入 42 符号 & | >";
  fs.writeFileSync(path.join(dir,"contract.json"),JSON.stringify(input));
  const script=[
    'const fs=require("node:fs");',
    'const input=JSON.parse(fs.readFileSync(0,"utf8"));',
    'fs.writeFileSync("received",JSON.stringify(input));'
  ].join("\n");
  const receipt = await startBackground(account,input,dir,prompt,(exe,args,opts)=>{
    assert.equal(exe,process.execPath);
    assert.ok(!args.includes(prompt));
    assert.equal(opts.detached,true);
    assert.equal(opts.shell,false);
    assert.equal(opts.windowsHide,true);
    assert.deepEqual(opts.stdio,["pipe","ignore","ignore"]);
    const child = spawn(exe,["-e",script],{...opts,detached:false});
    return child;
  });
  const received = path.join(dir,"received");
  for(let i=0;i<150 && !fs.existsSync(received);i++) await new Promise((r)=>setTimeout(r,30));
  const envelope = JSON.parse(fs.readFileSync(received,"utf8"));
  assert.equal(envelope.prompt,prompt);
  assert.ok(receipt.pid);
  runWorker(dir,runId,envelope,()=>account,(exe,args,opts)=>{
    assert.equal(exe,account.exe);
    assert.equal(opts.input,prompt);
    assert.equal(opts.shell,false);
    assert.deepEqual(opts.stdio,["pipe","ignore","ignore"]);
    assert.equal(args[args.indexOf("--sandbox")+1],"read-only");
    assert.ok(!args.includes(prompt));
    fs.writeFileSync(path.join(dir,"result.json"), JSON.stringify(result()));
    return {status:0};
  });
  assert.equal(backgroundStatus(dir,receipt.pid).turnStatus,"completed");
  assert.throws(()=>runWorker(dir,runId,envelope,()=>assert.fail("second claim")), /EEXIST/);
  for(const name of ["prompt.md","events.jsonl","stderr.log"]) assert.ok(!fs.existsSync(path.join(dir,name)));
});

test("worker failure has no raw error output and cannot be reported as completed", t=>{
  const dir=scratch(t), runId=crypto.randomUUID();
  const contract={runId,mode:"background",state:"dispatched",cwd:dir,model:"gpt-example",thinking:"low"};
  fs.writeFileSync(path.join(dir,"contract.json"),JSON.stringify(contract));
  assert.equal(backgroundStatus(dir,null).turnStatus,"failed");
  runWorker(dir,runId,{prompt:"sample",binaryVersion:"v"},()=>({binaryVersion:"v",store:"file"}),
    ()=>({status:1,stderr:"NEVER_FORWARD"}));
  assert.deepEqual(backgroundStatus(dir,null),{turnStatus:"failed",error:"BACKGROUND_TURN_FAILED"});
  assert.doesNotMatch(fs.readFileSync(path.join(dir,"done.json"),"utf8"), /NEVER_FORWARD/);
});

test("the optional desktop adapter must match local project and requested permission",async t=>{
  const root=scratch(t);
  const row={id:crypto.randomUUID(),cwd:root,approval_mode:"on-request",
    sandbox_policy:JSON.stringify({type:"read-only"})};
  assert.equal(restrictedContext(row,root,false),true);
  assert.equal(restrictedContext(row,root,true),false);
  for (const override of [
    {approval_mode:"never"},{cwd:path.join(root,"elsewhere")},{sandbox_policy:"broken"},
    {sandbox_policy:JSON.stringify({type:"unknown"})},
    {sandbox_policy:JSON.stringify({type:"read-only",network_access:true})},
  ]) assert.equal(restrictedContext({...row,...override},root,false),false);
  const input={cwd:root,model:"gpt-example",thinking:"low"};
  await assert.rejects(foregroundTarget(input,()=>null,()=>assert.fail("contacted desktop")),
    /RESTRICTED_PROJECT_CONTEXT_REQUIRED/);
  const dest=await foregroundTarget(input,()=>row,async tool=>{
    assert.equal(tool,"list_projects");
    return {parsed:{projects:[{path:root,projectId:"sample"},{path:root,projectId:"other",hostId:"remote"}]}};
  });
  assert.equal(dest.target.projectId,"sample");
  await assert.rejects(startForeground(input,dest,"sample",()=>null,()=>assert.fail("sent after change")),
    /DESKTOP_CONTEXT_CHANGED/);
  const threadId=crypto.randomUUID(),turnId=crypto.randomUUID();
  const calls=[];
  const receipt=await startForeground(input,dest,"sample",(_cwd,_write,id)=>({...row,id}),async tool=>{
    calls.push(tool); return {parsed:{threadId,turnId}};
  });
  assert.deepEqual(calls,["create_thread","navigate_to_codex_page"]);
  assert.equal(receipt.desktopVerified,true);
  await assert.rejects(foregroundTarget({...input,threadId},()=>({...row,id:threadId}),null,
    async()=>({turnStatus:"inProgress"})), /NOT_IDLE/);
});

test("expired choices and unverified desktop receipts stop without redispatch",async t=>{
  const {root,bridge,state,api,confirm}=setup(t);
  const old=confirm();
  const file=path.join(root,"confirmations",old.confirmationId+".json");
  const data=JSON.parse(fs.readFileSync(file,"utf8"));
  fs.writeFileSync(file,JSON.stringify({...data,expiresAt:0}));
  await assert.rejects(bridge.dispatch("create-thread",old),/EXPIRED/);
  api.startForeground=async()=>({threadId:state.threadId, desktopVerified:false, opened:false});
  const receipt=await bridge.dispatch("create-thread",confirm("foreground"));
  assert.equal((await bridge.read(receipt)).turnStatus,"unconfirmed");
  assert.equal((await bridge.read(receipt)).doNotResend,true);
});

test("receipts cannot contain traversal or absolute project paths",()=>{
  for (const p of ["../outside","/other","private/../../secret","drive:file"]) {
    assert.equal(sanitizeDelivery({...result(),changed_files:[p]}).formatStatus,"summary_invalid");
  }
});


test("a catalog change below the recommendation still requires new consent", async t => {
  const {bridge, state, confirm} = setup(t);
  const input = confirm();
  state.models = state.models.map((spec, i) => i === 1 ? {...spec, efforts:["low"]} : spec);
  await assert.rejects(bridge.dispatch("create-thread", input), /CATALOG_CHANGED_RECONFIRM/);
  assert.equal(state.calls.length, 0);
});

test("a confirmation can expire during project lookup", async t => {
  const {bridge, api, state, confirm, cwd} = setup(t);
  const input = confirm("foreground");
  const expired = Date.now() + 16 * 60_000;
  api.foregroundTarget = async () => {
    t.mock.method(Date, "now", () => expired);
    return {cwd};
  };
  await assert.rejects(bridge.dispatch("create-thread", input), /CONFIRMATION_EXPIRED/);
  assert.equal(state.calls.length, 0);
});

test("local commands and alternate launch settings cannot enter normal requests", async t => {
  const {bridge, confirm, state} = setup(t);
  const input = confirm();
  for (const extra of [{verificationCommands:[]}, {projectId:"other"}, {environment:{}}, {target:{}}]) {
    await assert.rejects(bridge.dispatch("create-thread", {...input, ...extra}), /UNKNOWN_INPUT_FIELD/);
  }
  await assert.rejects(bridge.execute("create-thread", {json:"{}"}), /INVALID_OPTION/);
  assert.equal(state.calls.length, 0);
});
