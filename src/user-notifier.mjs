import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { resolveEquaxisHomeDir, resolveProjectRuntimeDir } from "#protocol/equaxis-paths";
import { normalizeDeliveryMode } from "#protocol/personal-space";
import { redactSecretText, containsSecretInValue } from "#protocol/secrets";
import { withFileLease } from "#protocol/file-lease";
import { loadEquaxisConfigLayers } from "./equaxis-config.mjs";
import { createNotifier } from "./companion-notify.mjs";
import { sendFeishuWebhookNotification } from "./personal/feishu-notify.mjs";

const hash = text=>createHash("sha256").update(text).digest("hex");
const read=(file,fallback)=>fs.existsSync(file)?JSON.parse(fs.readFileSync(file,"utf8")):fallback;
function quiet(window,now) {
  if (!window || window.enabled===false) return false;
  const time = text => /^\d\d:\d\d$/.test(text)?Number(text.replace(":","")):NaN;
  const start=time(window.start),end=time(window.end),current=now.getHours()*100+now.getMinutes();
  return start<end ? current>=start && current<end : start>end && (current>=start || current<end);
}

export async function notifyUser({projectRoot,home=resolveEquaxisHomeDir(),now=new Date(),localOnly=false,dispatch,ui,fetchImpl=fetch,allowLoopback=false},input) {
  if (Object.keys(input).some(k=>!["title","body","urgency","category","dedupKey","deliveryMode","deepLink"].includes(k)) ||
      !input.title?.trim() || !input.body?.trim()) throw new Error("Only notification text and routing labels are accepted");
  const deliveryMode = normalizeDeliveryMode(input.deliveryMode, "interrupt_now");
  const settings=read(path.join(home,"desktop-settings.json"),{}).notifications??{};
  // Project channel overrides are never taken from the tool payload or an untrusted checkout.
  const layers=loadEquaxisConfigLayers(projectRoot,{homeDir:path.dirname(home),globalConfigPath:path.join(home,"config.json")});
  const configured=layers.projectTrusted ? layers.effective.desktop?.env : layers.global?.desktop?.env;
  const env={...process.env};
  for(const key of ["COMPANION_WEBHOOK_URL","COMPANION_NTFY_URL","COMPANION_TELEGRAM_TOKEN","COMPANION_TELEGRAM_CHAT_ID","COMPANION_FEISHU_WEBHOOK_URL","COMPANION_FEISHU_WEBHOOK_SECRET"]) {
    if(configured?.[key])env[key]=configured[key];
  }
  const projectQuiet={start:configured?.EQUAXIS_QUIET_START,end:configured?.EQUAXIS_QUIET_END};
  const dir=resolveProjectRuntimeDir(projectRoot,{defaultSubdir:"notifications",homeDir:path.dirname(home)});
  const file=path.join(dir,"notify-rate.json");
  const at=now.getTime(),critical=input.urgency==="critical";
  const title=redactSecretText(input.title,{mode:"full"}).slice(0,150);
  const body=redactSecretText(input.body,{mode:"full"}).slice(0,1800);
  const key=hash(input.dedupKey||title+"\n"+body);
  const blocked=await withFileLease(file+".lock",()=>{
    const data=read(file,{events:[],head:"genesis"});
    const active=data.events.filter(e=>e.at>at-600000);
    const suppressed=containsSecretInValue(input)?"secret":
      !critical && (quiet(settings.quietHours,now)||quiet(projectQuiet,now))?"quiet_hours":
      active.some(e=>e.key===key && e.at>at-120000)?"deduplicated":
      active.length >= (critical?10:5)?"rate_limit":null;
    if (!suppressed) active.push({at,key});
    const entry={at,key,suppressed,previous:data.head,payload:hash(title+"\n"+body)};
    const head=hash(JSON.stringify(entry));
    fs.appendFileSync(path.join(dir,"notification-audit.jsonl"),JSON.stringify({...entry,hash:head})+"\n",{mode:0o600});
    const tmp=file+"."+randomUUID();
    fs.writeFileSync(tmp,JSON.stringify({events:active,head}),{flag:"wx",mode:0o600});
    try{fs.renameSync(tmp,file);}finally{fs.rmSync(tmp,{force:true});}
    return suppressed;
  });
  if(blocked)return {ok:false,suppressed:blocked};
  if (deliveryMode === "silent_log" || deliveryMode === "digest_later") {
    fs.appendFileSync(path.join(dir,"feed.jsonl"),JSON.stringify({at,title,body,deliveryMode})+"\n",{mode:0o600});
    return {ok:true,route:deliveryMode};
  }
  if(!localOnly && dispatch) {await dispatch({title,body});return {ok:true,route:"desktop"};}
  fs.appendFileSync(path.join(dir,"feed.jsonl"),JSON.stringify({at,title,body})+"\n",{mode:0o600});
  if (!localOnly && settings.enabled!==false) {
    const channels=settings.channels??{};
    for(const [key,value] of Object.entries({COMPANION_WEBHOOK_URL:channels.webhookUrl,COMPANION_NTFY_URL:channels.ntfyUrl,
      COMPANION_TELEGRAM_TOKEN:channels.telegramBotToken,COMPANION_TELEGRAM_CHAT_ID:channels.telegramChatId,
      COMPANION_FEISHU_WEBHOOK_URL:channels.feishuWebhookUrl,COMPANION_FEISHU_WEBHOOK_SECRET:channels.feishuWebhookSecret})) if(value)env[key]=value;
    const feishuRes = env.COMPANION_FEISHU_WEBHOOK_URL
      ? await sendFeishuWebhookNotification(
          { webhookUrl: env.COMPANION_FEISHU_WEBHOOK_URL, secret: env.COMPANION_FEISHU_WEBHOOK_SECRET ?? "", allowLoopback, fetchImpl },
          { title, body, urgency: input.urgency, category: input.category, deepLink: input.deepLink }
        )
      : null;
    const send=createNotifier({env,fetchImpl,allowLoopback,execImpl:settings.nativeBanner?
      (cmd,args,callback)=>execFile(cmd,args,{windowsHide:true},callback):null,
      auditFile:path.join(dir,"notification-delivery.jsonl")});
    const delivered=await send({kind:"user_notification",text:body,teammate:{name:title},skipFeed:true});
    if (feishuRes?.ok || delivered.ntfy || delivered.webhook || delivered.desktop || delivered.telegram) {
      return {ok:true,route:feishuRes?.ok?"feishu":"configured"};
    }
  }
  ui?.notify?.(title+"\n"+body,critical?"warning":"info");
  return {ok:true,route:"feed"};
}
