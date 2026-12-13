import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual, promisify } from "node:util";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { createInterface } from "node:readline";
import { resolvePiEphemeralCliConfig } from "./project-model-guard.js";
import type { TaskBenchIssue, TaskBenchRow } from "../shared/protocol/task-bench.js";

const exec = promisify(execFile);
export type BenchCase = { args: unknown[]; expected: unknown };
export type BenchTask = {
  prompt: string; starter: string; reference: string;
  examples: BenchCase[]; target: BenchCase[]; regressions: BenchCase[];
};
export class BenchError extends Error {
  constructor(public issue: TaskBenchIssue) { super(issue); }
}

export async function localImage(signal: AbortSignal): Promise<string> {
  try {
    const { stdout } = await exec("docker", ["image", "inspect", "--format", "{{.Id}}", "python:3.12-slim"],
      { windowsHide: true, timeout: 12000, signal });
    if (/^sha256:[a-f0-9]{64}$/.test(stdout.trim())) return stdout.trim();
  } catch { throw new BenchError("image"); }
  throw new BenchError("image");
}

// Expected outputs always stay in the host. Each candidate receives only its own
// source and inputs, with no mounted workspace, model keys or reference solution.
const python = [
  "import sys,json,contextlib,io",
  "data=json.load(sys.stdin)",
  "with contextlib.redirect_stdout(io.StringIO()):",
  " ns={}",
  " exec(compile(data['source'],'solution.py','exec'),ns)",
  " answers=[]",
  " for a in data['inputs']:",
  "  try:",
  "   v=ns['solve'](*a)",
  "   answers.append({'ok':True,'value':json.loads(json.dumps(v,allow_nan=False))})",
  "  except BaseException:",
  "   answers.append({'ok':False})",
  "print(json.dumps(answers,allow_nan=False))"
].join("\n");

export async function gradePython(image: string, source: string, cases: BenchCase[], signal: AbortSignal) {
  signal.throwIfAborted();
  const name = "equaxis-grade-" + randomUUID();
  const child = spawn("docker", [
    "run","--rm","-i","--name",name,"--pull=never","--network=none","--read-only","--cap-drop=ALL",
    "--security-opt=no-new-privileges","--user=65534:65534","--memory=128m","--cpus=1","--pids-limit=16",
    "--entrypoint=python",image,"-I","-S","-B","-c",python
  ], { windowsHide:true, shell:false, stdio:["pipe","pipe","ignore"] });
  let stdout = "", interrupted = false;
  const stop = () => { interrupted = true; child.kill(); };
  const timer = setTimeout(stop, 20000);
  signal.addEventListener("abort",stop,{once:true});
  try {
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (part:string) => {
      if (stdout.length + part.length > 256000) stop();
      else stdout += part;
    });
    child.stdin.on("error", () => { /* closing early on a runner or image failure */ });
    const result = new Promise<number | null>((resolve,reject)=>{
      child.once("error",()=>reject(new BenchError("docker")));
      child.once("close",resolve);
    });
    child.stdin.end(JSON.stringify({source,inputs:cases.map(c=>c.args)}));
    const code = await result;
    if (!interrupted && (code === null || code === 125 || code === 126 || code === 127)) throw new BenchError("docker");
    if (code !== 0 || interrupted) return cases.map(()=>false);
    const out: unknown = JSON.parse(stdout);
    if (Array.isArray(out) && out.length === cases.length) {
      return cases.map((c,i)=>out[i]?.ok===true && isDeepStrictEqual(c.expected,out[i].value));
    }
    return cases.map(()=>false);
  } catch (error) {
    if (error instanceof SyntaxError) return cases.map(()=>false);
    throw error;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort",stop);
    if (interrupted) {
      await exec("docker",["rm","-f",name],{windowsHide:true,timeout:8000}).catch(()=>undefined);
    }
  }
}

const count = (n: unknown) => typeof n === "number" && Number.isSafeInteger(n) && n >= 0 ? n : 0;

/** Pi's CLI also accepts fuzzy matches and synthesizes unregistered model IDs.
 * Require a physical model in the current process's authenticated registry and
 * the very same selection in its session before handing it any task content. */
export function isExactBenchModel(target: Pick<TaskBenchRow,"provider"|"model">, model: unknown) {
  if (!model || typeof model !== "object") return false;
  const candidate = model as Record<string,unknown>;
  return candidate.provider === target.provider && candidate.id === target.model &&
    typeof candidate.api === "string" && candidate.api.length > 0 && candidate.api !== "pi-virtual";
}

/** An isolated Pi invocation with no repository, session, general tools or grading data. */
export async function solvePython(
  repoRoot:string, home:string | undefined, row:TaskBenchRow, prompt:string, signal:AbortSignal
) {
  const target = {provider:row.provider,model:row.model};
  const cfg = await resolvePiEphemeralCliConfig({
    repoRoot,piAgentHomeDir:home,...target
  });
  signal.throwIfAborted();
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(),"equaxis-solving-"));
  try {
    const cli = path.join(repoRoot,"node_modules","@earendil-works","pi-coding-agent","dist","cli.js");
    const child=spawn(process.execPath,[
      cli,"--no-session","--no-extensions",...cfg.providerExtensionArgs,"--no-mcp","--no-tools",
      "--no-skills","--no-prompt-templates","--no-themes","--no-context-files","--no-approve",
      "--provider",target.provider,"--model",target.model,"--thinking",cfg.thinkingLevel,"--mode","rpc"
    ],{windowsHide:true,shell:false,cwd,env:{...process.env,...cfg.envOverrides},stdio:["pipe","pipe","ignore"]});
    const stop = () => { child.kill(); };
    signal.addEventListener("abort",stop,{once:true});
    // Bound startup only. Once a model is verified the user's run has no new time or token limit.
    const preflightTimeout = setTimeout(stop,30000);
    try {
      const result = new Promise<number | null>((resolve,reject)=>{
        child.once("error",()=>reject(new BenchError("model")));
        child.once("close",resolve);
      });
      child.stdin.on("error",stop);
      const lines = createInterface({input:child.stdout,crlfDelay:Infinity});
      let answer = "", issue:TaskBenchIssue | undefined;
      let state: "get_available_models" | "get_state" | "prompt" | "running" | "done" = "get_available_models";
      const requestId = randomUUID();
      const send = (type:"get_available_models"|"get_state"|"prompt") => {
        if (signal.aborted || child.killed || child.stdin.destroyed) return;
        state = type;
        child.stdin.write(JSON.stringify({id:requestId,type,...(type==="prompt"?{message:prompt}:{})})+"\n");
      };
      const finish = (error?:TaskBenchIssue) => {
        if (state === "done") return;
        state = "done";
        if (error) issue = error;
        child.stdin.end();
      };
      lines.on("line",line=>{
        let event;
        try { event = JSON.parse(line); } catch {
          // catch-ok: CLI diagnostics are not RPC responses and may include private paths.
          return;
        }
        if (event?.type==="response" && event.id===requestId && event.command===state) {
          if (event.success!==true) return finish("model");
          if (state==="get_available_models") {
            const models:unknown = event.data?.models;
            if (!Array.isArray(models) || !models.some(m=>isExactBenchModel(target,m))) return finish("mismatch");
            return send("get_state");
          }
          if (state==="get_state") {
            if (!isExactBenchModel(target,event.data?.model)) return finish("mismatch");
            clearTimeout(preflightTimeout);
            return send("prompt");
          }
          if (state==="prompt") {
            // A handled RPC command never starts a run or emits agent_settled.
            if (event.data?.disposition==="handled") return finish("model");
            state="running";
          }
          return;
        }
        if (state!=="running" && state!=="prompt") return;
        if (event?.type==="agent_settled") return finish(event.aborted ? "model" : undefined);
        const msg = event?.message;
        if (event?.type !== "message_end" || msg?.role !== "assistant") return;
        const u = msg.usage;
        if (u) {
          const input=count(u.input), output=count(u.output), cacheRead=count(u.cacheRead), cacheWrite=count(u.cacheWrite);
          row.calls.push({attempt:row.attempt,input,output,cacheRead,cacheWrite,
            tokens:count(u.totalTokens)||input+output+cacheRead+cacheWrite,
            costUsd:typeof u.cost?.total==="number" && Number.isFinite(u.cost.total) && u.cost.total>=0 ? u.cost.total:null});
        }
        if (msg.provider !== target.provider || msg.model !== target.model) issue="mismatch";
        if (msg.stopReason === "error" || msg.stopReason === "aborted") issue="model";
        if (Array.isArray(msg.content)) {
          answer=msg.content.filter((c:{type:string})=>c?.type==="text")
            .map((c:{text:string})=>c.text).join("").trim();
        }
      });
      send("get_available_models");
      if (await result !== 0 || issue) throw new BenchError(issue??"model");
      if (!answer || answer.length>32000) throw new BenchError("answer");
      return answer.replace(/^```(?:python|py)?\s*\n/i,"").replace(/\n```\s*$/,"");
    } finally { clearTimeout(preflightTimeout); signal.removeEventListener("abort",stop); }
  } finally { fs.rmSync(cwd,{recursive:true,force:true,maxRetries:2}); }
}
