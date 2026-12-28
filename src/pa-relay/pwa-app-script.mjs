/**
 * 构建 Equaxis Mobile PWA 客户端交互脚本（零外部依赖、支持 60fps 流式渲染、
 * 免手填配对、持久待发队列、早期 turn_bound 绑定、断线 seq 补齐与完整桌面协议）。
 * 注意：外层 `.mjs` 与生成脚本均避免空 catch 块，所有异常捕获均显式处理或带原因标注。
 */
export function buildPaPwaScript({ defaultRelayUrl = "" } = {}) {
  const safeDefaultUrl = JSON.stringify(String(defaultRelayUrl || ""));
  return `(()=>{
const CFG=window.__EQ_PA_CFG__||{},DR=String(CFG.defaultRelayUrl||${safeDefaultUrl}||""),$=i=>document.getElementById(i);
const esc=s=>String(s??"").replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
const np=p=>String(p||"").trim().replace(/[\\\\/]+$/,"").replace(/\\\\/g,"/").toLowerCase();
const bn=p=>{const s=String(p||"").trim().replace(/[\\\\/]+$/,"").split(/[\\\\/]/).filter(Boolean);return s[s.length-1]||String(p||"");};
const ft=ts=>{if(!ts)return "";const d=typeof ts==="number"?ts:Date.parse(ts);if(!Number.isFinite(d))return "";const f=Math.max(0,Date.now()-d);if(f<6e4)return "刚刚";if(f<36e5)return Math.floor(f/6e4)+"m";if(f<864e5)return Math.floor(f/36e5)+"h";const dt=new Date(d);return (dt.getMonth()+1)+"/"+dt.getDate();};
const fd=ms=>!ms||ms<0?"":ms<1e3?Math.round(ms)+"ms":(ms/1e3).toFixed(1)+"s";
const pj=(s,fb)=>{try{return JSON.parse(s);}catch{return fb;}};
const lsG=(k,fb="")=>{try{return localStorage.getItem(k)||fb;}catch{return fb;}};
const lsS=(k,v)=>{try{v?localStorage.setItem(k,v):localStorage.removeItem(k);return true;}catch{return false;}};
const B=(c,a,t)=>'<button type="button" class="'+c+'" '+a+">"+t+"</button>";
const G=(c,t)=>'<span class="bd '+c+'">'+t+"</span>";
const ico=(p,s=14,c="")=>'<svg class="ico'+(c?" "+c:"")+'" viewBox="0 0 24 24" width="'+s+'" height="'+s+'" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'+p+"</svg>";
const icoZap=(s=12)=>ico('<path d="M13 2 3 14h9l-1 8 10-12h-9l1-8z"/>',s);
const icoCopy=(s=12)=>ico('<rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>',s);
const icoCheck=(s=12)=>ico('<path d="M20 6 9 17l-5-5"/>',s);
const icoChev=(op,s=13)=>ico('<path d="m9 18 6-6-6-6"/>',s,"chev"+(op?" op":""));
const icoTool=(s=13)=>ico('<path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"/>',s,"tb-ic");
const icoSpark=(s=13)=>ico('<path d="m12 3-1.9 5.8a2 2 0 0 1-1.3 1.3L3 12l5.8 1.9a2 2 0 0 1 1.3 1.3L12 21l1.9-5.8a2 2 0 0 1 1.3-1.3L21 12l-5.8-1.9a2 2 0 0 1-1.3-1.3Z"/>',s,"fb-ic");
const icoMic=(s=16)=>ico('<path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3z"/><path d="M19 10v2a7 7 0 0 1-14 0v-2"/><line x1="12" y1="19" x2="12" y2="22"/>',s);
const icoMicStop=(s=16)=>ico('<circle cx="12" cy="12" r="9"/><rect x="9" y="9" width="6" height="6" rx="1"/>',s);

let tok=lsG("eq.pa.token"),relayOv=lsG("eq.pa.relay");
let devId=lsG("eq.pa.devId");
if(!devId){devId="pwa_"+Date.now().toString(36)+"_"+Math.random().toString(36).slice(2,8);lsS("eq.pa.devId",devId);}
let initPairId="";
if(location.hash){
  const hm=location.hash.slice(1);
  const hp=new URLSearchParams(hm.includes("=")?hm:"");
  const rParam=hp.get("relay");if(rParam){relayOv=rParam.trim();lsS("eq.pa.relay",relayOv);}
  const tParam=hp.get("token");if(tParam){tok=tParam.trim();lsS("eq.pa.token",tok);}
  const pParam=hp.get("pair")||hp.get("pairId");if(pParam&&!tok){initPairId=pParam.trim();}
  if(tParam||pParam||rParam){history.replaceState(null,"",location.pathname+location.search);}
}

const TH_ORDER=["obsidian","celadon","atelier"];
const TH_META={obsidian:"#151818",celadon:"#EBF1F4",atelier:"#F0EEE6"};
const normTheme=t=>t==="dark"?"obsidian":t==="light"?"celadon":TH_ORDER.includes(t)?t:"obsidian";
let theme=normTheme(lsG("eq.pa.theme","obsidian"));
function applyTheme(t){
  theme=normTheme(t);
  document.documentElement.dataset.theme=theme;lsS("eq.pa.theme",theme);
  const mc=document.querySelector('meta[name="theme-color"]');if(mc)mc.content=TH_META[theme]||"#151818";
  const ic=$("themeIcon");
  if(ic)ic.innerHTML=theme==="obsidian"
    ?'<circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M4.93 4.93l1.41 1.41m11.32 11.32l1.41 1.41M2 12h2m16 0h2M4.93 19.07l1.41-1.41m11.32-11.32l1.41-1.41"/>'
    :'<path d="M21 12.79A9 9 0 1 1 11.21 3a7 7 0 0 0 9.79 9.79z"/>';
  document.querySelectorAll("[data-theme-opt]").forEach(el=>{
    el.classList.toggle("act",el.getAttribute("data-theme-opt")===theme);
  });
}
applyTheme(theme);

let ws=null,connGen=0,retryMs=500,conn="idle",seq=0,follow=true,ttmr=null,stmr=null,reconnTmr=null,pingTmr=null,missedPongs=0,drOpen=false,sbCollapsed=lsG("eq.pa.sbCollapsed")==="1",navGen=0,composing=false,draftTmr=null;
const isDesktop=()=>window.matchMedia("(min-width:1024px)").matches;
const isWideDiff=()=>window.matchMedia("(min-width:1280px)").matches;
function syncShell(){
  const appEl=$("appRoot")||document.querySelector(".app");
  const ok=Boolean(tok),desk=isDesktop(),wide=isWideDiff();
  if(appEl){
    appEl.classList.toggle("is-auth",!ok);
    appEl.classList.toggle("sidebar-collapsed",Boolean(ok&&sbCollapsed));
    appEl.classList.toggle("diff-open",Boolean(ok&&diff.open));
  }
  $("sidebarDrawer")?.classList.toggle("open",Boolean(ok&&!desk&&drOpen));
  $("diffDrawer")?.classList.toggle("open",Boolean(ok&&diff.open));
  $("backdrop")?.classList.toggle("open",Boolean(ok&&((!desk&&drOpen)||(diff.open&&!wide))));
  $("btnDrawer")?.setAttribute("aria-expanded",String(desk?!sbCollapsed:drOpen));
}
let rtcPref=lsG("eq.pa.rtc","on")!=="off",rtc=null;
const RTC_READONLY=new Set(["get_status","list_sessions","get_session_history","get_models","get_diff","get_diff_file","resume_session","dispatch_status","prewarm"]);
let fleet={nodes:[],offlineQueue:[]},nid=lsG("eq.pa.node"),manualOfflineNid="",mode="default";
let mByN=pj(lsG("eq.pa.models","{}"),{}),pByN=pj(lsG("eq.pa.projs","{}"),{}),drafts={};
let outbox=[];
let aSid="",aFile="",aCwd="",dTurns=[];
const ths={},preBuf={},diskS={},models={},pCmds={},synced={},liveA={},resA={},busyA={},askD={},folds={};
let devState={devices:[],pendingPairs:[],ticket:null,loading:false},pairState=null,pairPollTmr=null;
let cSeq=0,cMap={},diff={open:false,loading:false,nid:"",cwd:"",branch:"",status:"",files:[],sf:"",patches:{},err:""};

const idHash=s=>{let h=2166136261>>>0;for(let i=0;i<s.length;i++){h^=s.charCodeAt(i);h=Math.imul(h,16777619)>>>0;}return h.toString(16).padStart(8,"0");};
const idScope=()=>tok?idHash(baseUrl()+"|"+tok):"";
const outboxStorageKey=()=>tok?"eq.pa.outbox:"+idScope():"eq.pa.outbox";
const draftsStorageKey=()=>tok?"eq.pa.drafts:"+idScope():"eq.pa.drafts";
function loadIdentityStorage(){
  if(!tok){drafts={};outbox=[];dTurns=[];return;}
  const dKey=draftsStorageKey(),oKey=outboxStorageKey();
  const rawDrafts=lsG(dKey)||lsG("eq.pa.drafts","{}");
  drafts=pj(rawDrafts,{});if(!drafts||typeof drafts!=="object")drafts={};
  const rawOutbox=lsG(oKey)||lsG("eq.pa.outbox","[]");
  outbox=pj(rawOutbox,[]);if(!Array.isArray(outbox))outbox=[];
  outbox=outbox.filter(x=>x&&x.cmdId&&Date.now()-(x.createdAt||0)<864e5);
  if(lsG("eq.pa.outbox")){lsS(oKey,JSON.stringify(outbox));lsS("eq.pa.outbox","");}
  if(lsG("eq.pa.drafts")){lsS(dKey,JSON.stringify(drafts));lsS("eq.pa.drafts","");}
  dTurns=[];
  for(const ob of outbox){
    if(!ob.sessionId&&ob.prompt)dTurns.push({cmdId:ob.cmdId,nid:ob.nodeId,cwd:ob.cwd||"",userMsg:{id:ob.userMsgId||("u_"+ob.cmdId),role:"user",text:ob.prompt,timestamp:ob.createdAt||Date.now(),cmdId:ob.cmdId},navGen:0,stage:ob.stage||"sending",error:ob.error||"",pl:ob.payload});
  }
}
function clearIdentityState(){
  closeRtc(true);
  connGen+=1;navGen+=1;
  for(const k of Object.keys(pCmds)){clearTimeout(pCmds[k]?.tmr);delete pCmds[k];}
  for(const bag of [ths,preBuf,diskS,models,synced,liveA,resA,busyA,askD,folds,cMap]){
    for(const k of Object.keys(bag))delete bag[k];
  }
  dTurns=[];outbox=[];drafts={};
  fleet={nodes:[],offlineQueue:[]};
  nid="";manualOfflineNid="";aSid="";aFile="";aCwd="";
  devState={devices:[],pendingPairs:[],ticket:null,loading:false};
  diff={open:false,loading:false,nid:"",cwd:"",branch:"",status:"",files:[],sf:"",patches:{},err:""};
  lsS("eq.pa.node","");
}
function saveOutbox(){if(!tok)return false;return lsS(outboxStorageKey(),JSON.stringify(outbox));}
function putC(t){const k="k"+(++cSeq);cMap[k]=t;const ks=Object.keys(cMap);if(ks.length>450)delete cMap[ks[0]];return k;}
function toast(m,ms=2400){const e=$("toast");if(!e)return;e.textContent=m;e.classList.remove("hidden");clearTimeout(ttmr);ttmr=setTimeout(()=>e.classList.add("hidden"),ms);}
function markCopied(btn){
  if(!btn)return;
  if(!btn._origHtml)btn._origHtml=btn.innerHTML;
  clearTimeout(btn._cpTmr);
  btn.classList.add("is-copied");
  btn.innerHTML=icoCheck(12)+"<span>已复制</span>";
  btn._cpTmr=setTimeout(()=>{btn.classList.remove("is-copied");if(btn._origHtml)btn.innerHTML=btn._origHtml;},1600);
}
function copyTx(t,btn){
  const ok=()=>{toast("已复制");markCopied(btn);};
  if(navigator.clipboard?.writeText)navigator.clipboard.writeText(t).then(ok).catch(()=>fbCopy(t,btn));
  else fbCopy(t,btn);
}
function fbCopy(t,btn){const a=document.createElement("textarea");a.value=t;a.style.cssText="position:fixed;opacity:0;left:-9999px";document.body.appendChild(a);a.select();try{document.execCommand("copy");toast("已复制");markCopied(btn);}catch{toast("复制失败");}document.body.removeChild(a);}
const baseUrl=()=>(relayOv||DR||location.origin).replace(/\\/+$/,"");
const wsUrl=()=>{const u=new URL(baseUrl());u.protocol=u.protocol==="https:"?"wss:":"ws:";u.pathname=u.pathname.replace(/\\/+$/,"")+"/ws/client";u.searchParams.set("token",tok);if(devId)u.searchParams.set("deviceId",devId);return u.toString();};
const curN=()=>fleet.nodes.find(n=>n.nodeId===nid)||fleet.nodes[0]||null;
const curCwd=()=>$("projectSelect")?.value||curN()?.projects?.[0]?.path||"";
const eqMark=(s,k)=>'<svg viewBox="0 0 100 100" width="'+s+'" height="'+s+'" fill="none" aria-hidden="true"'+(k?' class="eq-mark-thinking"':"")+'>'+($("topLogo")?.innerHTML||"")+"</svg>";
const dStat=(a,r)=>{const na=Number(a),nr=Number(r),sa=Number.isFinite(na)&&na>0?Math.trunc(na):0,sr=Number.isFinite(nr)&&nr>0?Math.trunc(nr):0;return (sa||sr)?'<span class="mono">'+(sa?'<span style="color:var(--diff-add-text)">+'+sa+"</span> ":"")+(sr?'<span style="color:var(--diff-del-text)">-'+sr+"</span>":"")+"</span>":"";};
const stageLabel=st=>st==="received"?"电脑已接收":st==="preparing_runtime"?"正在准备运行时...":st==="queued"?"已入离线队列":st==="bound"?"运行中":st==="failed"?"发送失败":"正在发送...";

function draftKey(){return (nid||"_")+":"+np(curCwd())+":"+(aSid||"__new__");}
function flushDraft(){
  const ta=$("promptBox");if(!ta||!tok)return;
  const k=draftKey(),v=ta.value;
  if(v.trim())drafts[k]=v;else delete drafts[k];
  lsS(draftsStorageKey(),JSON.stringify(drafts));
}
function restoreDraft(){
  const ta=$("promptBox");if(!ta)return;
  const v=drafts[draftKey()]||"";
  ta.value=v;ta.style.height="auto";if(v)ta.style.height=Math.min(136,ta.scrollHeight)+"px";
}

const sendRawCmd=(cmdId,action,payload,meta,timeoutMs=25000,targetNodeId="")=>{
  const id=targetNodeId||nid||curN()?.nodeId||"";if(!id)return "";
  const canRtc=Boolean(rtc&&rtc.open&&rtc.dc?.readyState==="open"&&rtc.nid===id&&RTC_READONLY.has(action));
  if(!canRtc&&(!ws||ws.readyState!==1))return "";
  const rec={action,nid:id,meta:meta||{},ts:Date.now(),tmr:null};
  if(timeoutMs>0){
    rec.tmr=setTimeout(()=>{
      const p=pCmds[cmdId];if(!p)return;
      delete pCmds[cmdId];
      if(action==="dispatch_task"||action==="send_prompt"){
        onDispatchError(id,cmdId,p.meta,"等待回执超时，请点击核对或重试");
      }
    },timeoutMs);
  }
  pCmds[cmdId]=rec;
  const ks=Object.keys(pCmds);if(ks.length>80)for(const k of ks)if(Date.now()-pCmds[k].ts>6e4){clearTimeout(pCmds[k].tmr);delete pCmds[k];}
  const frame={type:"client_cmd",cmdId,nodeId:id,action,payload:payload||{}};
  if(canRtc){
    try{rtc.dc.send(JSON.stringify(frame));return cmdId;}
    catch(err){/* catch-ok: 直连发送异常立即回退 WSS */void err;closeRtc(false);if(!ws||ws.readyState!==1)return "";}
  }
  ws.send(JSON.stringify(frame));
  return cmdId;
};
function sendCmd(action,payload,meta){
  const cmdId="c_"+Date.now().toString(36)+"_"+(++seq).toString(36);
  return sendRawCmd(cmdId,action,payload,meta,action==="dispatch_task"||action==="send_prompt"?25000:0);
}
function clearBusyAppIfIdle(id){
  if(!id)return;
  const still=Object.values(pCmds).some(p=>p.action==="resolve_approval"&&p.meta?.approvalId===id);
  if(!still)delete busyA[id];
}
function sendApp(n,s,id,decision,rv){
  if(!ws||ws.readyState!==1){toast("WebSocket 未就绪，请重连后重试");return;}
  const cmdId="app_"+Date.now().toString(36)+"_"+(++seq).toString(36);
  busyA[id]=true;rApps();
  const tmr=setTimeout(()=>{
    const p=pCmds[cmdId];if(!p)return;
    delete pCmds[cmdId];clearBusyAppIfIdle(id);toast("审批响应超时，请重试");rApps();
  },25000);
  pCmds[cmdId]={action:"resolve_approval",nid:n,meta:{approvalId:id},ts:Date.now(),tmr};
  try{
    ws.send(JSON.stringify({type:"approve_action",cmdId,nodeId:n,sessionId:s,approvalId:id,decision,...(rv!==undefined?{responseValue:rv}:{})}));
  }catch(err){
    /* catch-ok: 审批发送异常时立即解除锁定并提示重试 */void err;
    clearTimeout(tmr);delete pCmds[cmdId];clearBusyAppIfIdle(id);toast("审批发送失败，请重试");rApps();
  }
}
function eTh(n,s){
  const k=n+":"+s;
  if(!ths[k])ths[k]={sessionId:s,sessionFile:"",cwd:"",messages:[],total:0,loadedStart:0,hasMore:false,loadingHistory:false,loadedOnce:false,isRunning:false,modelLabel:"",streamId:"",lastSeq:0};
  return ths[k];
}
const aTh=()=>nid&&aSid?ths[nid+":"+aSid]||null:null;
function isRun(){
  if(aTh()?.isRunning||dTurns.some(t=>t.nid===nid&&t.stage!=="failed"))return true;
  const c=curN();if(aSid&&c?.sessions?.some(s=>s.sessionId===aSid&&s.isRunning))return true;
  return !aSid&&Boolean(c?.runningCount>0);
}
function fVal(v){if(v==null)return "";if(typeof v==="string")return v;if(Array.isArray(v?.content))return v.content.map(c=>c?.text||c?.thinking||"").filter(Boolean).join("\\n");try{return JSON.stringify(v,null,2);}catch{return String(v);}}
function sArg(a){if(!a)return "";if(typeof a==="string")return a.slice(0,120);if(typeof a==="object"){const s=a.command||a.path||a.file_path||a.query||a.pattern||a.url||"";if(s)return String(s).slice(0,120);try{return JSON.stringify(a).slice(0,120);}catch{return "";}}return String(a).slice(0,120);}

function rInl(es){
  const ic=[];
  let s=es.replace(/\\\`([^\\\`\\n]+)\\\`/g,(_,c)=>{ic.push(c);return "\\x01I"+(ic.length-1)+"\\x01";});
  s=s.replace(/\\[([^\\]]+)\\]\\(([^)\\s]+)\\)/g,(_,l,u)=>{const r=u.replace(/&amp;/g,"&");return /^(https?:|mailto:|\\/|#)/i.test(r)?'<a href="'+esc(r)+'" target="_blank" rel="noopener noreferrer">'+l+"</a>":l+" ("+u+")";});
  s=s.replace(/\\*\\*([^*]+)\\*\\*/g,"<strong>$1</strong>").replace(/~~([^~]+)~~/g,"<del>$1</del>").replace(/(^|[^\\w*])\\*([^\\n*]+)\\*(?!\\w)/g,"$1<em>$2</em>");
  return s.replace(/\\x01I(\\d+)\\x01/g,(_,i)=>'<code class="ic">'+ic[Number(i)]+"</code>");
}
function splitTbl(ln){
  let s=ln.trim();
  if(s.startsWith("|"))s=s.slice(1);
  if(s.endsWith("|")&&!s.endsWith("\\\\|"))s=s.slice(0,-1);
  const out=[];let cur="",inC=false;
  for(let i=0;i<s.length;i++){
    const ch=s[i];
    if(ch==="\\\`"){inC=!inC;cur+=ch;}
    else if(ch==="|"&&!inC&&s[i-1]!=="\\\\"){out.push(cur.trim());cur="";}
    else cur+=ch;
  }
  out.push(cur.trim());
  return out;
}
function isTblSep(ln){
  if(!ln.includes("|"))return false;
  const cells=splitTbl(ln);
  return cells.length>=1&&cells.every(c=>/^:?-{2,}:?$/.test(c))&&(cells.length>=2||ln.trim().startsWith("|"));
}
function rMd(raw){
  if(!raw)return "";
  const bl=[];
  let src=String(raw).replace(/\\x01/g,"").replace(/\\\`\\\`\\\`([^\\n\\\`]*)\\r?\\n([\\s\\S]*?)\\\`\\\`\\\`/g,(_,l,c)=>{bl.push({l:(l||"text").trim(),c:c.replace(/\\r?\\n$/,"")});return "\\n\\x01B"+(bl.length-1)+"\\x01\\n";});
  src=src.replace(/\\\`\\\`\\\`([^\\n\\\`]*)\\r?\\n([\\s\\S]*)$/g,(_,l,c)=>{bl.push({l:(l||"text").trim(),c});return "\\n\\x01B"+(bl.length-1)+"\\x01\\n";});
  const lns=esc(src).split(/\\r?\\n/);let o="",lt="",p=[];
  const fl=()=>{if(p.length){o+="<p>"+p.map(rInl).join("<br/>")+"</p>";p=[];}},cl=()=>{if(lt){o+="</"+(lt==="ult"?"ul":lt)+">";lt="";}};
  for(let i=0;i<lns.length;i++){
    const ln=lns[i],cb=/^\\s*\\x01B(\\d+)\\x01\\s*$/.exec(ln);
    if(cb){fl();cl();const b=bl[Number(cb[1])];o+='<div class="cw"><div class="chd"><span class="c-lang">'+esc(b.l)+"</span>"+B("cb",'data-copy-idx="'+putC(b.c)+'" aria-label="复制代码"',icoCopy(12)+"<span>复制</span>")+"</div><pre><code>"+esc(b.c)+"</code></pre></div>";continue;}
    if(!ln.trim()){fl();cl();continue;}
    const h=/^(#{1,4})\\s+(.+)$/.exec(ln);if(h){fl();cl();o+="<h"+h[1].length+">"+rInl(h[2])+"</h"+h[1].length+">";continue;}
    if(/^(-{3,}|\\*{3,})$/.test(ln.trim())){fl();cl();o+="<hr/>";continue;}
    if(ln.trimStart().startsWith("&gt;")){fl();cl();const q=[ln.trimStart().replace(/^&gt;\\s?/,"")];while(i+1<lns.length&&lns[i+1].trimStart().startsWith("&gt;")){i++;q.push(lns[i].trimStart().replace(/^&gt;\\s?/,""));}o+="<blockquote>"+q.map(rInl).join("<br/>")+"</blockquote>";continue;}
    if(i+1<lns.length&&ln.includes("|")&&isTblSep(lns[i+1])){
      fl();cl();
      const hd=splitTbl(ln),al=splitTbl(lns[i+1]).map(c=>c.startsWith(":")&&c.endsWith(":")?"center":c.endsWith(":")?"right":c.startsWith(":")?"left":"");
      i+=2;
      let th="<thead><tr>"+hd.map((c,idx)=>"<th"+(al[idx]?' style="text-align:'+al[idx]+'"':"")+">"+rInl(c)+"</th>").join("")+"</tr></thead>";
      let tb="";
      while(i<lns.length&&lns[i].trim()&&lns[i].includes("|")&&!/^\\s*\\x01B\\d+\\x01\\s*$/.test(lns[i])&&!/^(#{1,4})\\s+/.test(lns[i])&&!lns[i].trimStart().startsWith("&gt;")){
        const row=splitTbl(lns[i]);
        tb+="<tr>"+hd.map((_,idx)=>"<td"+(al[idx]?' style="text-align:'+al[idx]+'"':"")+">"+rInl(row[idx]??"")+"</td>").join("")+"</tr>";
        i++;
      }
      i--;
      o+='<div class="md-tw"><table>'+th+"<tbody>"+tb+"</tbody></table></div>";
      continue;
    }
    const ul=/^\\s*[-*+]\\s+(.+)$/.exec(ln);
    if(ul){
      fl();
      const tk=/^\\[( |x|X)\\](?:\\s+(.*))?$/.exec(ul[1]);
      if(tk){
        if(lt!=="ult"){cl();lt="ult";o+='<ul class="md-tl">';}
        const done=tk[1].toLowerCase()==="x";
        o+='<li class="md-ti'+(done?" is-done":"")+'" data-checked="'+done+'"><span class="md-chk'+(done?" is-done":"")+'" aria-hidden="true">'+(done?icoCheck(11):"")+'</span><span class="md-tt">'+rInl(tk[2]||"")+"</span></li>";
      }else{
        if(lt!=="ul"){cl();lt="ul";o+="<ul>";}
        o+="<li>"+rInl(ul[1])+"</li>";
      }
      continue;
    }
    const ol=/^\\s*\\d+\\.\\s+(.+)$/.exec(ln);if(ol){fl();if(lt!=="ol"){cl();lt="ol";o+="<ol>";}o+="<li>"+rInl(ol[1])+"</li>";continue;}
    cl();p.push(ln);
  }
  fl();cl();return o;
}

function nMsg(m){
  const tools=Array.isArray(m.tools)?m.tools.map((t,i)=>({
    id:String(t.id||("ht_"+i)),name:String(t.name||t.toolName||"tool"),argsSummary:String(t.argsSummary||sArg(t.args)||""),
    status:String(t.status||"done"),output:typeof t.output==="string"?t.output:fVal(t.result),
    durationMs:t.durationMs,diffAdded:t.diffAdded,diffRemoved:t.diffRemoved,filePath:t.filePath,truncated:Boolean(t.truncated),askUser:t.askUser
  })):[];
  return {id:String(m.id||("hm_"+Math.random().toString(36).slice(2,8))),role:m.role==="user"||m.role==="system"?m.role:"assistant",text:String(m.text||""),thinking:m.thinking?String(m.thinking):"",tools,timestamp:m.timestamp||Date.now(),modelLabel:m.modelLabel?String(m.modelLabel):"",streaming:false,aborted:Boolean(m.aborted),planPending:Boolean(m.planPending)};
}

function rTool(t){
  const st=t.status||"done",op=folds["t:"+t.id]!==undefined?folds["t:"+t.id]:(st==="error");
  const stL=st==="running"?"运行中":st==="error"?"失败":st==="aborted"?"已中止":"完成",stC=st==="running"?"acc":st==="error"?"dn":st==="aborted"?"warn":"ok";
  const out=op&&(t.output||t.argsSummary)?'<pre class="to">'+(t.argsSummary?"$ "+esc(t.argsSummary)+"\\n":"")+esc(t.output||"(无输出)")+(t.truncated?"\\n... [已截断]":"")+"</pre>":"";
  const ask=t.askUser?.question?'<div class="kd"><b class="kd-q">问: '+esc(t.askUser.question)+'</b><span class="kd-a">答: '+(t.askUser.cancelled?"已取消":esc(t.askUser.answer||"已确认"))+"</span></div>":"";
  return '<div class="tc is-'+esc(st)+(op?" is-open":"")+'">'+B("tb",'data-toggle-tool="'+esc(t.id)+'" aria-expanded="'+op+'"','<span class="tb-l fx f1"><span class="dot '+(st==="running"?"ok pulse":st==="error"?"err":st==="aborted"?"warn":"")+'"></span>'+icoTool(13)+'<span class="tn">'+esc(t.name)+'</span><span class="ta mono sub trunc">'+esc(t.argsSummary||t.filePath||"")+'</span></span><span class="tb-r fx xs">'+dStat(t.diffAdded,t.diffRemoved)+(t.durationMs?'<span class="mono sub">'+esc(fd(t.durationMs))+"</span>":"")+G(stC,stL)+icoChev(op,13)+"</span>")+out+"</div>"+ask;
}

function rMsg(m){
  if(m.role==="user"){
    const ob=m.cmdId?outbox.find(x=>x.cmdId===m.cmdId):null;
    const stH=ob?'<div class="ob-st">'+G(ob.stage==="failed"?"dn":ob.stage==="received"||ob.stage==="bound"?"ok":"warn",stageLabel(ob.stage))+(ob.stage==="failed"||ob.stage==="sending"?B("btn sm",'data-check-cmd="'+esc(ob.cmdId)+'"',"核对状态"):"")+"</div>":"";
    return '<div class="mu-w col" data-mid="'+esc(m.id)+'"><div class="mu">'+esc(m.text)+"</div>"+stH+"</div>";
  }
  if(m.role==="system"){
    if(m.retryCmdId){
      return '<div class="eb" data-mid="'+esc(m.id)+'"><span class="eb-tx">'+esc(m.text)+'</span><div class="fx">'+B("btn sm",'data-check-cmd="'+esc(m.retryCmdId)+'"',"核对")+B("btn pri sm",'data-retry-cmd="'+esc(m.retryCmdId)+'"',"重试")+"</div></div>";
    }
    return '<div class="ms'+(m.isError?" err":"")+'" data-mid="'+esc(m.id)+'">'+esc(m.text)+"</div>";
  }
  const hasK=Boolean(m.thinking?.trim()),kSt=Boolean(m.streaming&&m._kS),kOp=folds["k:"+m.id]!==undefined?folds["k:"+m.id]:kSt;
  let kHtml="";
  if(hasK){
    const pv=m.thinking.replace(/\\s+/g," ").trim().slice(0,56);
    kHtml='<div class="kf'+(kOp?" is-open":"")+(kSt?" is-streaming":"")+'">'+B("fb",'data-toggle-think="'+esc(m.id)+'" aria-expanded="'+kOp+'"','<span class="fb-l fx f1">'+(kSt?'<span class="dot ok pulse"></span>':icoSpark(13))+'<span class="fb-t">'+(kSt?"正在思考":"思考过程")+'</span>'+(!kOp&&pv?'<span class="fb-pv trunc">'+esc(pv)+"</span>":"")+'</span><span class="fb-r fx xs"><span class="mono xs">'+m.thinking.length+" 字</span>"+icoChev(kOp,13)+"</span>")+(kOp?'<div class="kb">'+esc(m.thinking)+"</div>":"")+"</div>";
  }
  const tHtml=(m.tools||[]).map(rTool).join("");
  let body="",cId="";
  if(m.text?.trim()){cId=putC(m.text);body='<div class="md">'+rMd(m.text)+"</div>";}
  else if(m.streaming&&!hasK&&!m.tools?.length)body='<div class="ma-wait sub"><span class="dot ok pulse"></span><span>正在生成响应...</span></div>';
  const note=m.aborted?G("warn","已中止"):m.planPending?G("acc","计划待确认"):"";
  return '<div class="ma'+(m.streaming?" is-streaming":"")+'" data-mid="'+esc(m.id)+'"><div class="fxb ma-hd"><div class="mab">'+eqMark(18,Boolean(m.streaming))+'<span class="ma-who">Equaxis</span>'+(m.modelLabel?G("mono",esc(m.modelLabel)):"")+note+'</div><div class="fx sub ma-meta">'+(cId?B("mc",'data-copy-idx="'+cId+'" aria-label="复制回复"',icoCopy(12)+"<span>复制</span>"):"")+'<span class="ma-ts">'+esc(ft(m.timestamp))+"</span></div></div>"+kHtml+tHtml+body+"</div>";
}

function patchMsg(m){
  const el=document.querySelector('[data-mid="'+CSS.escape(m.id)+'"]');
  if(!el){rThread();return;}
  const tmp=document.createElement("div");tmp.innerHTML=rMsg(m);
  if(tmp.firstElementChild)el.replaceWith(tmp.firstElementChild);
  if(follow)scrollBot();
}
function scrollBot(){const s=$("threadScroll");if(!s)return;s.scrollTop=s.scrollHeight;$("jumpBottomBtn")?.classList.add("hidden");}

function getApps(node){
  if(!node?.online)return [];
  const snap=(node.pendingApprovals||[]).filter(a=>!resA[a.id]||Date.now()-resA[a.id]>3e3);
  const map=new Map(snap.map(a=>[a.id,a])),live=liveA[node.nodeId]||{};
  for(const id of Object.keys(live))if(!map.has(id))map.set(id,live[id]);
  return [...map.values()];
}
function parseOpt(raw){
  const s=String(raw||""),nl=s.indexOf("\\n"),h=nl===-1?s.trim():s.slice(0,nl).trim(),d=nl===-1?"":s.slice(nl+1).trim();
  const re=/\\s*(?:\\(\\s*recommended\\s*\\)|[（(]\\s*推荐\\s*[）)])\\s*$/i,rec=re.test(h);
  return {label:(rec?h.replace(re,"").trim():h)||h,desc:d,rec};
}

function pickActiveNode(){
  const nodes=fleet.nodes||[];if(!nodes.length)return;
  const cur=nodes.find(n=>n.nodeId===nid);
  if(!cur){
    const firstOn=nodes.find(n=>n.online&&n.runningCount>0)||nodes.find(n=>n.online)||nodes[0];
    if(firstOn){nid=firstOn.nodeId;lsS("eq.pa.node",nid);}
    return;
  }
  if(!cur.online&&cur.nodeId!==manualOfflineNid){
    const bestOn=nodes.find(n=>n.online&&n.runningCount>0)||nodes.find(n=>n.online);
    if(bestOn&&bestOn.nodeId!==cur.nodeId){
      nid=bestOn.nodeId;aSid="";aFile="";aCwd="";navGen++;
      lsS("eq.pa.node",nid);
      toast("上次节点已离线，已自动切至在线节点 "+(bestOn.name||bestOn.nodeId));
    }
  }
}

function rAuth(){
  if($("topNodeName"))$("topNodeName").textContent="Equaxis PA";
  $("drawerBadgeDot")?.classList.add("hidden");
  $("diffBadge")?.classList.add("hidden");
  $("btnDiff")?.classList.remove("hdif");
  $("topLogo")?.classList.remove("eq-mark-thinking");
  $("relayOriginHint").textContent="当前中继: "+baseUrl();
  const pending=Boolean(pairState);
  $("pairPendingCard").classList.toggle("hidden",!pending);
  $("pairCodeSection").classList.toggle("hidden",pending);
  if(pending){
    $("pairVerifyCode").textContent=pairState.verifyCode||"----";
    $("pairPendingSub").textContent=pairState.statusText||"等待电脑确认配对请求...";
  }
}

function rDevices(){
  const cnt=(devState.devices?.length||0)+(devState.pendingPairs?.length||0);
  $("devCount").textContent=String(cnt);
  const tBox=$("drawerPairTicket");
  if(devState.ticket){
    tBox.classList.remove("hidden");
    tBox.innerHTML='<div class="sub">在另一台手机/电脑输入以下 6 位配对码</div><div class="pcode">'+esc(devState.ticket.pairCode)+'</div><div class="sub">5 分钟有效，可随时关闭</div>';
  }else{tBox.classList.add("hidden");tBox.innerHTML="";}
  $("pendingPairsBox").innerHTML=(devState.pendingPairs||[]).map(p=>'<div class="dv-i"><div class="f1"><div class="sm-b trunc">'+esc(p.deviceName||p.deviceId)+" · "+G("acc","核对码 "+esc(p.verifyCode))+'</div><div class="sub" style="font-size:10.5px">'+esc(p.role)+" · "+esc(p.platform||"")+'</div></div><div class="fx">'+B("btn ok sm",'data-approve-pair="'+esc(p.pairId)+'"',"批准")+B("btn dn sm",'data-reject-pair="'+esc(p.pairId)+'"',"拒绝")+"</div></div>").join("");
  $("deviceList").innerHTML=(devState.devices||[]).length?(devState.devices||[]).map(d=>'<div class="dv-i"><div class="f1"><div class="fx"><span class="dot '+(d.online?"ok":"")+'"></span><span class="sm-b trunc">'+esc(d.name||d.deviceId)+"</span>"+(d.deviceId===devId?G("acc","当前"):"")+G("",esc(d.role))+'</div><div class="sub mono" style="font-size:10.5px">'+esc(d.deviceId)+"</div></div>"+(d.revokedAt?G("dn","已撤销"):B("btn dn sm",'data-revoke-dev="'+esc(d.deviceId)+'"',"撤销"))+"</div>").join(""):'<div class="sub">'+(devState.loading?"正在读取授权设备...":"暂无单设备记录或旧版全局 Token 模式")+"</div>";
}

function rTransport(){
  const tp=$("transportPill");
  if(tp){
    const direct=Boolean(rtc&&rtc.open&&rtc.nid===nid);
    tp.textContent=direct?"直连":"中继";
    tp.classList.toggle("is-direct",direct);
  }
  const tb=$("btnToggleRtc");
  if(tb)tb.textContent="WebRTC 直连加速："+(rtcPref?"已开启":"已关闭");
}

function closeRtc(sendBye=false){
  if(!rtc){rTransport();return;}
  const old=rtc;rtc=null;clearTimeout(old.tmr);
  if(sendBye&&ws?.readyState===1&&old.targetId){
    try{ws.send(JSON.stringify({type:"rtc_signal",connGen:old.gen,targetDeviceId:old.targetId,targetNodeId:old.nid,signalType:"bye",payload:null,expiresAt:Date.now()+10000}));}
    catch(err){/* catch-ok: 发送 bye 失败不影响本地清理 */void err;}
  }
  try{old.dc?.close();}catch(err){/* catch-ok: 关闭过期 DC 忽略 */void err;}
  try{old.pc?.close();}catch(err){/* catch-ok: 关闭过期 PC 忽略 */void err;}
  rTransport();
}

function handleInboundFrame(f){
  if(!f||typeof f!=="object")return;
  if(f.type==="pong")return;
  if(f.type==="dispatch_ack"){onDispatchAck(f);return;}
  if(f.type==="turn_bound"){onTurnBound(f);return;}
  if(f.type==="node_events"){for(const ev of f.events||[])onNodeEv(f.nodeId,ev);return;}
  if(f.type==="cmd_result")onCmdRes(f);
}

async function maybeStartRtc(){
  const c=curN();
  if(!rtcPref||typeof RTCPeerConnection==="undefined"||conn!=="open"||!ws||ws.readyState!==1||!c?.online||!(c.capabilities||[]).includes("rtc_signal_v1")){
    if(rtc&&(!rtcPref||!c?.online||rtc.nid!==c?.nodeId))closeRtc(false);
    return;
  }
  if(rtc&&rtc.nid===c.nodeId)return;
  closeRtc(true);
  const gen="rtc_"+Date.now().toString(36)+"_"+(++seq).toString(36);
  const targetId=c.deviceId||c.nodeId;
  const pc=new RTCPeerConnection({iceServers:[{urls:"stun:stun.l.google.com:19302"}]});
  const dc=pc.createDataChannel("equaxis-pa-v1");
  const slot={pc,dc,open:false,nid:c.nodeId,targetId,gen,tmr:null};
  rtc=slot;
  slot.tmr=setTimeout(()=>{if(rtc===slot&&!slot.open)closeRtc(true);},2500);
  dc.onopen=()=>{
    if(rtc!==slot)return;
    clearTimeout(slot.tmr);slot.open=true;
    try{dc.send(JSON.stringify({type:"rtc_state",state:"open"}));}catch(err){/* catch-ok: DC 状态同步失败回退 WSS */void err;}
    rTransport();
  };
  dc.onclose=()=>{if(rtc===slot)closeRtc(false);};
  dc.onerror=()=>{if(rtc===slot)closeRtc(false);};
  dc.onmessage=e=>{if(rtc!==slot)return;let d=null;try{d=JSON.parse(e.data);}catch{return;}handleInboundFrame(d);};
  pc.onicecandidate=e=>{
    if(!e.candidate||rtc!==slot||ws?.readyState!==1)return;
    ws.send(JSON.stringify({type:"rtc_signal",connGen:gen,targetDeviceId:targetId,targetNodeId:c.nodeId,signalType:"candidate",payload:e.candidate.toJSON(),expiresAt:Date.now()+25000}));
  };
  try{
    const offer=await pc.createOffer();
    await pc.setLocalDescription(offer);
    if(rtc===slot&&ws?.readyState===1){
      ws.send(JSON.stringify({type:"rtc_signal",connGen:gen,targetDeviceId:targetId,targetNodeId:c.nodeId,signalType:"offer",payload:offer,expiresAt:Date.now()+25000}));
    }
  }catch(err){/* catch-ok: WebRTC offer 创建失败静默回退 WSS */void err;if(rtc===slot)closeRtc(false);}
}

function onRtcSignal(f){
  if(!rtc||f.connGen!==rtc.gen)return;
  if(f.signalType==="bye"){closeRtc(false);return;}
  if(f.signalType==="answer"&&f.payload){
    rtc.pc.setRemoteDescription(new RTCSessionDescription(f.payload)).catch(()=>{/* catch-ok: 失效 SDP 回退 WSS */closeRtc(false);});
    return;
  }
  if(f.signalType==="candidate"&&f.payload){
    rtc.pc.addIceCandidate(new RTCIceCandidate(f.payload)).catch(()=>{/* catch-ok: 忽略单个失效候选 */});
  }
}

function rTop(){
  const cur=curN(),dot=$("connDot"),txt=$("connText");
  dot.className=conn==="open"?"dot ok":conn==="connecting"?"dot warn":"dot";
  txt.textContent=conn==="open"?"在线":conn==="connecting"?"连接中":"离线重连";
  $("topNodeName").textContent=cur?(cur.name||cur.nodeId):"Equaxis PA";
  rTransport();
  $("topLogo").classList.toggle("eq-mark-thinking",isRun());
  const cwd=curCwd();$("projLabel").textContent=cwd?bn(cwd):"默认目录";
  const tot=fleet.nodes.reduce((s,n)=>s+(n.online?getApps(n).length:0),0);
  $("drawerBadgeDot").classList.toggle("hidden",tot===0);
  const dc=diff.files?.length||0,db=$("diffBadge");db.textContent=String(dc);db.classList.toggle("hidden",dc===0);$("btnDiff").classList.toggle("hdif",dc>0);
}

function rApps(){
  const z=$("approvalZone"),items=[];
  for(const n of fleet.nodes)for(const a of getApps(n))items.push({n,a});
  z.classList.toggle("hidden",!items.length);if(!items.length){z.innerHTML="";return;}
  z.innerHTML='<div class="az-in">'+items.map(({n,a})=>{
    const dis=busyA[a.id]?"disabled":"",at='data-n="'+esc(n.nodeId)+'" data-s="'+esc(a.sessionId)+'" data-id="'+esc(a.id)+'"';
    if(a.interactionKind==="ask_user"||a.toolName==="ask_user"){
      const opts=(a.options||[]).map(parseOpt),q=a.reason?.trim()||a.summary||"请确认下一步操作",dr=askD[a.id]||"";
      const oH=opts.length?'<div class="kc-opts col">'+opts.map((o,i)=>B("ko"+(o.rec?" rec":""),dis+' data-ask-opt="'+i+'" '+at,'<span class="kn">'+(i+1)+'</span><span class="ko-b f1"><span class="ko-t sm-b">'+esc(o.label)+(o.rec?G("acc","推荐"):"")+"</span>"+(o.desc?'<span class="ko-d sub">'+esc(o.desc)+"</span>":"")+"</span>")).join("")+"</div>":"";
      const cH=a.dialogMethod==="confirm"&&!opts.length?'<div class="kc-form fx fw">'+B("btn pri sm",dis+' data-app="approve" '+at,"确认")+B("btn dn sm",dis+' data-app="deny" '+at,"取消")+"</div>":"";
      const iH=a.dialogMethod==="confirm"&&!opts.length?"":'<div class="kc-form fx"><input class="inp kc-inp" data-ask-input="'+esc(a.id)+'" value="'+esc(dr)+'" placeholder="'+esc(a.placeholder||"输入自定义回复...")+'" />'+B("btn pri sm",dis+' data-ask-send="'+esc(a.id)+'" data-n="'+esc(n.nodeId)+'" data-s="'+esc(a.sessionId)+'"',"提交")+"</div>";
      return '<div class="kc"><div class="kc-hd fxb"><div class="fx">'+G("acc","智能体提问")+'<span class="sub">'+esc(n.name||n.nodeId)+"</span></div>"+B("btn sm",dis+' data-app="deny" '+at,"跳过")+'</div><div class="kc-q sm-b">'+esc(q)+"</div>"+oH+cH+iH+"</div>";
    }
    const r=String(a.risk||"medium").toLowerCase(),rc=r==="low"?"ok":r==="medium"?"warn":"dn",blk=r==="blocked";
    const sBtn=a.rememberForSession!==false&&!a.isEscalation&&!blk?B("btn acc sm",dis+' data-app="approve_session" '+at,"本会话放行"):"";
    return '<div class="ac"><div class="ac-hd fx fw">'+G("warn","审批请求")+'<strong class="sm-b">'+esc(n.name||n.nodeId)+"</strong>"+G("mono",esc(a.toolName))+G(rc,esc(r.toUpperCase()))+"</div>"+(a.summary?'<div class="asum">'+esc(a.summary)+"</div>":"")+(a.reason&&a.reason!==a.summary?'<div class="ac-rsn sub">'+esc(a.reason)+"</div>":"")+'<div class="ac-act fx fw">'+B("btn ok sm",(dis||blk?"disabled":"")+' data-app="approve" '+at,"允许一次")+sBtn+B("btn dn sm",dis+' data-app="deny" '+at,"拒绝")+"</div></div>";
  }).join("")+"</div>";
}

function mergeS(cur){
  if(!cur)return [];
  const list=[],byId=new Map(),byF=new Map();
  for(const s of diskS[cur.nodeId]?.sessions||[]){
    const o={...s,isRunning:false,pendingApprovalCount:0};list.push(o);
    if(o.sessionId)byId.set(o.sessionId,o);if(o.sessionFile)byF.set(np(o.sessionFile),o);
  }
  for(const r of cur.sessions||[]){
    const hit=byId.get(r.sessionId)||(r.sessionFile?byF.get(np(r.sessionFile)):null);
    if(hit)Object.assign(hit,{isRunning:Boolean(r.isRunning),status:r.status,pendingApprovalCount:r.pendingApprovalCount||0,modelLabel:r.modelLabel||hit.modelLabel,permissionMode:r.permissionMode||hit.permissionMode,startedAt:r.startedAt||hit.startedAt});
    else{const o={sessionId:r.sessionId,sessionFile:r.sessionFile||"",cwd:r.cwd||"",title:r.sessionId,preview:"",updatedAt:r.startedAt,isRunning:Boolean(r.isRunning),status:r.status,pendingApprovalCount:r.pendingApprovalCount||0,modelLabel:r.modelLabel||"",permissionMode:r.permissionMode||""};list.unshift(o);byId.set(o.sessionId,o);}
  }
  return list.sort((a,b)=>(b.isRunning?1:0)-(a.isRunning?1:0)||(Date.parse(b.updatedAt||b.startedAt||0)||0)-(Date.parse(a.updatedAt||a.startedAt||0)||0));
}

function rSide(){
  const nodes=fleet.nodes||[],onN=nodes.filter(n=>n.online).length;
  $("fleetCount").textContent=onN+"/"+nodes.length+" 在线";
  $("fleetList").innerHTML=nodes.length?nodes.map(n=>{
    const act=n.nodeId===nid?" act":"",off=n.online?"":" off",apps=getApps(n).length;
    return B("nr"+act+off,'data-nid="'+esc(n.nodeId)+'"','<span class="fx f1"><span class="dot '+(n.online?(apps?"warn":"ok"):"")+'"></span><span class="f1 nr-b"><span class="sm-b trunc">'+esc(n.name||n.nodeId)+'</span><span class="sub nr-sub">'+esc(n.platform||"")+(n.online?" · 在线":" · 离线")+'</span></span></span><span class="fx xs">'+(n.online&&n.warmPool?.ready?G("ok",icoZap(11)+"<span>热池</span>"):"")+(n.runningCount>0?G("acc","运行 "+n.runningCount):"")+(apps>0?G("dn","审批 "+apps):"")+"</span>");
  }).join(""):'<div class="sub">暂无接入设备，请在电脑「远控设置」开启</div>';

  const cur=curN(),projs=cur?.projects||[],sel=$("projectSelect"),prev=sel.value||pByN[cur?.nodeId||""]||"";
  sel.innerHTML=projs.length?projs.map(p=>'<option value="'+esc(p.path)+'">'+esc(p.name)+" — "+esc(p.path)+"</option>").join(""):'<option value="">默认目录</option>';
  if(prev&&projs.some(p=>p.path===prev))sel.value=prev;else if(projs[0])sel.value=projs[0].path;
  if(cur?.nodeId&&sel.value){pByN[cur.nodeId]=sel.value;lsS("eq.pa.projs",JSON.stringify(pByN));}

  const wp=cur?.warmPool||{},cwd=curCwd(),wm=Boolean(wp.ready&&(!wp.cwd||!cwd||np(wp.cwd)===np(cwd)));
  $("warmSummary").textContent=cur?.online?(wp.ready?(wm?"当前项目热池就绪（命中 "+(wp.hits||0)+" 次）":"其他目录已预热，切换可重热"):(wp.warming?"正在后台预热中...":"热池未预热（点击预热立即就绪）")):"当前节点离线";

  const merged=mergeS(cur),q=($("sessionSearch")?.value||"").trim().toLowerCase();
  const fil=q?merged.filter(s=>(s.title+" "+s.preview+" "+s.sessionId+" "+s.cwd).toLowerCase().includes(q)):merged;
  $("sessionStats").textContent=(diskS[cur?.nodeId||""]?.loading?"同步中 · ":"")+fil.length+" 个";
  $("sessionList").innerHTML=fil.length?fil.map(s=>{
    const isA=s.sessionId===aSid||(aFile&&s.sessionFile&&np(s.sessionFile)===np(aFile));
    const st=s.pendingApprovalCount>0?G("warn","待审批"):s.isRunning?G("ok",'<span class="dot ok pulse"></span>运行中'):"";
    return '<div class="si'+(isA?" act":"")+'">'+B("sm-n",'data-sid="'+esc(s.sessionId)+'" data-sfile="'+esc(s.sessionFile||"")+'" data-scwd="'+esc(s.cwd||"")+'"','<span class="sm-b trunc">'+esc(s.title||s.sessionId)+"</span>"+(s.preview?'<span class="sub trunc sm-pv">'+esc(s.preview)+"</span>":"")+'<span class="sm-m">'+st+"<span>"+esc(bn(s.cwd))+"</span><span>"+esc(ft(s.updatedAt||s.startedAt))+"</span>"+(s.modelLabel?G("mono",esc(s.modelLabel)):"")+"</span>")+(s.isRunning?B("btn dn sm si-stop",'data-stop="'+esc(s.sessionId)+'"',"停"):"")+"</div>";
  }).join(""):'<div class="sub sb-empty">'+(cur?.online?"暂无匹配会话，点击「新对话」开始":"节点离线，指令将加入离线队列")+"</div>";

  const oq=fleet.offlineQueue||[];
  $("offlineBox").classList.toggle("hidden",!oq.length);$("offlineCount").textContent=String(oq.length);
  $("offlineList").innerHTML=oq.map(it=>{
    const nd=fleet.nodes.find(n=>n.nodeId===it.nodeId);
    return '<div class="oq"><div class="f1 oq-b"><div class="sm-b">['+esc(nd?.name||it.nodeId)+"] "+(it.status==="delivering"?G("warn","投递中"):nd?.online?G("ok","已上线"):G("","离线等待"))+'</div><div class="sub trunc">'+esc(it.payload?.prompt||"")+'</div></div><div class="fx oq-act">'+(nd?.online?B("btn pri sm",'data-qrun="'+esc(it.id)+'" data-qnid="'+esc(it.nodeId)+'"',"执行"):"")+B("btn sm",'data-qdel="'+esc(it.id)+'" data-qnid="'+esc(it.nodeId)+'"',"删")+"</div></div>";
  }).join("");
  rDevices();
}

function rThread(){
  const th=aTh(),nodeDrafts=dTurns.filter(t=>t.nid===nid);
  const pend=[];
  if(!aSid){
    for(const dt of nodeDrafts){
      pend.push(dt.userMsg);
      if(dt.error){
        pend.push({id:"err_"+dt.cmdId,role:"system",text:"[派单失败] "+dt.error,isError:true,retryCmdId:dt.cmdId,timestamp:Date.now()});
      }else if(dt.stage==="preparing_runtime"||dt.stage==="received"||dt.stage==="queued"){
        pend.push({id:"st_"+dt.cmdId,role:"system",text:stageLabel(dt.stage),isError:false,timestamp:Date.now()});
      }
    }
  }
  const msgs=th?th.messages:pend,showW=!aSid&&!msgs.length&&!th?.loadingHistory;
  $("welcomeView").classList.toggle("hidden",!showW);$("loadOlderWrap").classList.toggle("hidden",!th?.hasMore);
  $("messagesList").innerHTML=th?.loadingHistory&&!msgs.length?'<div class="sub" style="text-align:center;padding:24px 0">正在加载会话记录...</div>':msgs.map(rMsg).join("");
  if(showW){
    const cur=curN(),wp=cur?.warmPool||{},cwd=curCwd(),wOk=Boolean(cur?.online&&wp.ready&&(!wp.cwd||!cwd||np(wp.cwd)===np(cwd)));
    $("welcomeLogo")?.firstElementChild?.classList.toggle("eq-mark-thinking",Boolean(wp.warming||isRun()));
    $("welcomeTitle").textContent=cur?(cur.name||cur.nodeId)+" · "+(cwd?bn(cwd):"Equaxis"):"Equaxis 移动工作台";
    $("welcomeStatus").textContent=cur?(cur.online?(wOk?"节点在线 · 热池就绪":"节点在线 · 随时派单"):"节点离线 · 新指令将进入离线队列"):"等待接入 Equaxis 设备...";
    $("btnOpenSessions").classList.toggle("hidden",mergeS(cur).length===0);
  }
  if(follow)scrollBot();
}

function rComp(){
  const run=isRun();
  $("compCard").classList.toggle("zen",mode==="zen");$("planBanner").classList.toggle("hidden",mode!=="plan");
  $("modeSelect").value=mode;$("btnAbort").classList.toggle("hidden",!run);
  const md=models[nid]||{models:[]},ms=Array.isArray(md.models)?md.models:[],cf=ms.filter(m=>m.configured),sl=cf.length?cf:ms;
  const sel=$("modelSelect"),ck=mByN[nid]||(md.defaultProvider&&md.defaultModel?md.defaultProvider+"::"+md.defaultModel:"");
  sel.innerHTML='<option value="">默认模型</option>'+sl.map(m=>'<option value="'+esc(m.provider+"::"+m.id)+'">'+esc((m.name||m.id)+" · "+m.provider)+"</option>").join("");
  if(ck&&[...sel.options].some(o=>o.value===ck))sel.value=ck;
  const cur=curN(),wp=cur?.warmPool||{},cwd=curCwd(),wm=Boolean(cur?.online&&wp.ready&&(!wp.cwd||!cwd||np(wp.cwd)===np(cwd)));
  const p=$("warmPill");p.className="wp"+(wm?" ok":wp.warming?" warn":"");
  const wl=!cur?.online?"离线队列":wm?"热池就绪":wp.warming?"预热中":"预热";
  p.innerHTML=(cur?.online?icoZap(12):"")+"<span>"+wl+"</span>";
  $("promptBox").placeholder=run?"输入纠偏指令（发送将 steer 当前运行）...":"向当前节点派发任务或提问...";
}

function rDiff(){
  $("diffDrawer").classList.toggle("open",diff.open);if(!diff.open)return;
  $("diffBranch").textContent=diff.branch?("分支: "+diff.branch):(bn(diff.cwd)||"工作区变更");
  const fs=diff.files||[],aS=fs.reduce((s,f)=>s+(Number(f.added)||0),0),dS=fs.reduce((s,f)=>s+(Number(f.removed)||0),0);
  $("diffStats").innerHTML=fs.length?fs.length+" 个变更文件 "+dStat(aS,dS):(diff.loading?"加载中...":"工作区干净");
  if(diff.err){$("diffFiles").innerHTML='<div class="sub" style="color:var(--status-danger);padding:6px">'+esc(diff.err)+"</div>";$("diffPatch").innerHTML="";return;}
  $("diffFiles").innerHTML=diff.loading&&!fs.length?'<div class="sub" style="padding:8px">正在拉取 Git Diff...</div>':fs.length?fs.map(f=>{
    const st=String(f.status||"M").trim(),sc=st.includes("D")?"dn":st.includes("A")||st==="??"?"ok":"warn";
    return B("dr"+(f.path===diff.sf?" act":""),'data-dfile="'+esc(f.path)+'"','<div class="fx f1">'+G(sc+" mono",esc(st))+'<span class="mono trunc" style="font-size:12px">'+esc(f.path)+'</span></div><span class="xs">'+dStat(f.added,f.removed)+"</span>");
  }).join(""):'<div class="sub" style="padding:8px">当前分支暂无未提交更改</div>';
  const sf=diff.sf,po=sf?diff.patches[sf]:null;
  if(!sf||!po){$("diffPatch").innerHTML='<div class="sub" style="padding:14px">'+(sf?"正在读取补丁 "+esc(sf)+"...":"点击上方文件查看代码变更")+"</div>";return;}
  if(po.loading){$("diffPatch").innerHTML='<div class="sub" style="padding:14px">加载补丁中...</div>';return;}
  if(po.err){$("diffPatch").innerHTML='<div class="sub" style="color:var(--status-danger);padding:14px">'+esc(po.err)+"</div>";return;}
  const lns=String(po.patch||"").split(/\\r?\\n/),w=po.truncated?'<div class="sub" style="padding:6px 12px;background:var(--status-warn-soft);color:var(--status-warn)">补丁过大，已按 384 KiB 预算截断</div>':"";
  $("diffPatch").innerHTML=w+(po.patch?lns.map(l=>'<div class="dl '+(l.startsWith("+")&&!l.startsWith("+++")?"dl-add":l.startsWith("-")&&!l.startsWith("---")?"dl-del":l.startsWith("@@")?"dl-hunk":"dl-ctx")+'">'+esc(l||" ")+"</div>").join(""):'<div class="sub" style="padding:14px">（无文本差异或为未跟踪新文件）</div>');
}

function rAll(){
  const ok=Boolean(tok);
  $("authView").classList.toggle("hidden",ok);$("mainView").classList.toggle("hidden",!ok);
  $("composer").classList.toggle("hidden",!ok);$("btnLogout").classList.toggle("hidden",!ok);
  syncShell();
  if(!ok){rAuth();return;}
  pickActiveNode();
  if(nid)lsS("eq.pa.node",nid);
  rTop();rSide();rApps();rThread();rComp();rDiff();
}

function syncNode(id){
  if(!id)return;
  const cwd=curCwd(),q=($("sessionSearch")?.value||"").trim();
  diskS[id]={...(diskS[id]||{sessions:[]}),loading:true};
  sendCmd("list_sessions",{...(cwd?{cwd}:{}),limit:30,...(q?{query:q}:{})});
  sendCmd("get_models",{...(cwd?{cwd}:{})});
  if(aSid&&aSid!=="__node__"&&id===nid){
    const th=eTh(id,aSid);
    if(th.streamId&&th.lastSeq>0){
      sendCmd("resume_session",{sessionId:aSid,streamId:th.streamId,lastSeq:th.lastSeq},{sessionId:aSid});
    }
  }
}

function updateOutboxStage(cmdId,patch){
  const ob=outbox.find(x=>x.cmdId===cmdId);
  if(ob){Object.assign(ob,patch);saveOutbox();}
  return ob;
}

function onDispatchError(nodeId,cmdId,meta,errMsg){
  updateOutboxStage(cmdId,{stage:"failed",error:errMsg});
  const dt=dTurns.find(x=>x.cmdId===cmdId);
  if(dt){
    dt.stage="failed";dt.error=errMsg;
  }else{
    const sid=meta?.prevSid||meta?.sessionId||(nodeId===nid&&aSid?aSid:"");
    if(sid){
      const th=eTh(nodeId,sid);
      if(!th.messages.some(m=>m.retryCmdId===cmdId)){
        th.messages.push({id:"err_"+cmdId,role:"system",text:"[派单失败] "+errMsg,isError:true,retryCmdId:cmdId,timestamp:Date.now()});
      }
    }
  }
  toast("派单失败: "+errMsg,3200);
  rAll();
}

function onDispatchAck(f){
  const cmdId=String(f.cmdId||""),stage=String(f.stage||"received");
  if(!cmdId)return;
  if(pCmds[cmdId]?.tmr){clearTimeout(pCmds[cmdId].tmr);pCmds[cmdId].tmr=null;}
  updateOutboxStage(cmdId,{stage,error:""});
  const dt=dTurns.find(x=>x.cmdId===cmdId);
  if(dt&&dt.stage!=="bound"){dt.stage=stage;dt.error="";}
  if(stage==="preparing_runtime"||stage==="received"||stage==="queued"){
    rThread();rComp();
  }
}

function onTurnBound(f){
  const cmdId=String(f.cmdId||""),sid=String(f.sessionId||""),nodeId=String(f.nodeId||nid||""),turnId=String(f.turnId||"");
  if(!sid||!nodeId)return;
  if(cmdId&&pCmds[cmdId]?.tmr){clearTimeout(pCmds[cmdId].tmr);pCmds[cmdId].tmr=null;}
  const ob=cmdId?updateOutboxStage(cmdId,{sessionId:sid,turnId,stage:"bound",error:""}):null;
  const idx=cmdId?dTurns.findIndex(x=>x.cmdId===cmdId):-1;
  const dt=idx>=0?dTurns.splice(idx,1)[0]:null;
  const th=eTh(nodeId,sid);
  if(f.sessionFile)th.sessionFile=f.sessionFile;
  if(f.cwd)th.cwd=f.cwd;
  const uMsg=dt?.userMsg||pCmds[cmdId]?.meta?.userMsg;
  if(uMsg&&!th.messages.some(m=>m.id===uMsg.id)){
    const insertIdx=th.messages.findIndex(m=>m.role==="assistant"&&m.timestamp>=uMsg.timestamp-2e3);
    if(insertIdx>=0)th.messages.splice(insertIdx,0,uMsg);else th.messages.push(uMsg);
  }
  if(turnId&&preBuf[turnId]){
    const queued=preBuf[turnId];delete preBuf[turnId];
    for(const ev of queued)onNodeEv(nodeId,{...ev,sessionId:sid});
  }
  const stayOnDraft=dt?dt.navGen===navGen:(!aSid&&nodeId===nid&&ob);
  if(stayOnDraft&&nodeId===nid){
    aSid=sid;aFile=f.sessionFile||th.sessionFile||"";aCwd=f.cwd||th.cwd||curCwd();
    flushDraft();
  }
  if(cmdId&&pCmds[cmdId])pCmds[cmdId].meta.boundShown=true;
  rAll();
}

function onNodeEv(n,ev){
  if(!ev||typeof ev!=="object")return;
  if(!ev.sessionId&&ev.turnId){
    const k=String(ev.turnId);if(!preBuf[k])preBuf[k]=[];if(preBuf[k].length<200)preBuf[k].push(ev);
    return;
  }
  const sid=String(ev.sessionId||"")||(n===nid?aSid:"")||"__node__";
  const th=eTh(n,sid),act=n===nid&&sid===aSid,tp=ev.type;
  if(ev.streamId&&typeof ev.seq==="number"){
    const nextStreamId=String(ev.streamId);
    if(th.streamId===nextStreamId&&ev.seq<=th.lastSeq)return;
    if(th.streamId!==nextStreamId){th.streamId=nextStreamId;th.lastSeq=ev.seq;}
    else{th.lastSeq=Math.max(th.lastSeq||0,ev.seq);}
  }
  const getA=(mid,lbl)=>{
    let m=mid?th.messages.find(x=>x.id===mid):null;
    if(!m){const l=th.messages[th.messages.length-1];if(l?.role==="assistant"&&l.streaming)m=l;}
    if(!m){m={id:mid||("a_"+Date.now()+"_"+(++seq)),role:"assistant",text:"",thinking:"",tools:[],timestamp:Date.now(),streaming:true,modelLabel:lbl||th.modelLabel||""};th.messages.push(m);return {m,c:true};}
    if(lbl)m.modelLabel=lbl;return {m,c:false};
  };
  if(tp==="status"){th.isRunning=Boolean(ev.isRunning);if(!th.isRunning)for(const m of th.messages){if(m.streaming){m.streaming=false;m._kS=false;}for(const t of m.tools||[])if(t.status==="running")t.status="done";}if(act){rTop();rComp();rThread();}return;}
  if(tp==="message_start"){const {c}=getA(ev.messageId,ev.modelLabel);if(act){if(c)rThread();rTop();}return;}
  if(tp==="thinking_delta"||tp==="thinking"){const d=ev.delta??ev.thinking??ev.text??"";if(!d)return;const {m,c}=getA(ev.messageId);m.thinking=tp==="thinking_delta"||ev.delta?(m.thinking||"")+String(d):String(d);m._kS=true;if(act){if(c)rThread();else patchMsg(m);}return;}
  if(tp==="text_delta"){if(!ev.delta)return;const {m,c}=getA(ev.messageId);m._kS=false;m.text=(m.text||"")+String(ev.delta);if(act){if(c)rThread();else patchMsg(m);}return;}
  if(tp==="tool_start"||tp==="tool_execution_start"){
    const {m,c}=getA(ev.messageId);m._kS=false;
    const t=ev.tool&&typeof ev.tool==="object"?{...ev.tool,status:ev.tool.status||"running"}:{id:String(ev.toolCallId||ev.toolId||("t_"+Date.now()+"_"+(++seq))),name:String(ev.toolName||ev.name||"tool"),argsSummary:String(ev.argsSummary||sArg(ev.args)||""),status:"running",output:""};
    if(!m.tools)m.tools=[];const idx=m.tools.findIndex(x=>x.id===t.id);if(idx>=0)m.tools[idx]={...m.tools[idx],...t};else m.tools.push(t);
    if(act){if(c)rThread();else patchMsg(m);}return;
  }
  if(tp==="tool_update"||tp==="tool_execution_update"){
    const tid=String(ev.toolId||ev.toolCallId||"");
    for(let i=th.messages.length-1;i>=0;i--){const m=th.messages[i],t=(m.tools||[]).find(x=>x.id===tid);if(t){t.output=typeof ev.output==="string"?ev.output:fVal(ev.partialResult);if(act)patchMsg(m);return;}}return;
  }
  if(tp==="tool_end"||tp==="tool_execution_end"){
    const tid=String(ev.toolId||ev.toolCallId||""),st=ev.status||(ev.aborted?"aborted":ev.isError?"error":"done"),out=ev.output!==undefined?String(ev.output):ev.result!==undefined?fVal(ev.result):undefined;
    for(let i=th.messages.length-1;i>=0;i--){const m=th.messages[i],t=(m.tools||[]).find(x=>x.id===tid);if(t){t.status=st;if(out!==undefined)t.output=out;if(typeof ev.durationMs==="number")t.durationMs=ev.durationMs;if(ev.diffAdded!==undefined)t.diffAdded=ev.diffAdded;if(ev.diffRemoved!==undefined)t.diffRemoved=ev.diffRemoved;if(ev.askUser)t.askUser=ev.askUser;if(act)patchMsg(m);return;}}
    const {m}=getA(ev.messageId);if(!m.tools)m.tools=[];m.tools.push({id:tid||("t_"+Date.now()),name:String(ev.toolName||"tool"),argsSummary:"",status:st,output:out||""});if(act)rThread();return;
  }
  if(tp==="message_end"){const m=(ev.messageId&&th.messages.find(x=>x.id===ev.messageId))||[...th.messages].reverse().find(x=>x.role==="assistant"&&x.streaming);if(m){m.streaming=false;m._kS=false;if(ev.aborted)m.aborted=true;if(ev.planPending)m.planPending=true;if(act)patchMsg(m);}return;}
  if(tp==="agent_end"){if(ev.willRetry===true)return;th.isRunning=false;for(const m of th.messages){if(m.streaming){m.streaming=false;m._kS=false;}for(const t of m.tools||[])if(t.status==="running")t.status="done";}if(act){rThread();rTop();rComp();}return;}
  if(tp==="agent_settled"){th.isRunning=false;for(const m of th.messages){if(m.streaming){m.streaming=false;m._kS=false;}for(const t of m.tools||[])if(t.status==="running")t.status="done";}if(act){rThread();rTop();rComp();}return;}
  if(tp==="approval_requested"&&ev.approval){if(!liveA[n])liveA[n]={};const a={...ev.approval,sessionId:ev.approval.sessionId||sid,_ts:Date.now()};liveA[n][a.id]=a;rTop();rApps();return;}
  if(tp==="approval_resolved"&&ev.id){if(liveA[n])delete liveA[n][ev.id];delete busyA[ev.id];resA[ev.id]=Date.now();rTop();rApps();return;}
  if(tp==="system_notice"&&ev.message&&!String(ev.message).includes("Approval requested")&&!String(ev.message).includes("Sandbox escalation")){th.messages.push({id:"sys_"+Date.now()+"_"+(++seq),role:"system",text:String(ev.message),isError:ev.level==="error",timestamp:Date.now()});if(act)rThread();return;}
  if(tp==="error"&&ev.message){const tip=String(ev.message).includes("127.0.0.1:3425")?"\\n（提示：请确认本机模型路由已在 3425 端口运行）":"";th.messages.push({id:"err_"+Date.now()+"_"+(++seq),role:"system",text:"[错误] "+ev.message+tip,isError:true,timestamp:Date.now()});if(act)rThread();}
}

function onCmdRes(f){
  let req=f.cmdId?pCmds[f.cmdId]:null;
  let reqKey=f.cmdId||"";
  if(!req&&f.action==="resolve_approval"&&(!f.cmdId||String(f.cmdId).startsWith("app_"))){
    const fn=String(f.nodeId||"");
    for(const k of Object.keys(pCmds)){
      if(pCmds[k].action==="resolve_approval"&&(!fn||pCmds[k].nid===fn)){req=pCmds[k];reqKey=k;break;}
    }
  }
  if(reqKey&&pCmds[reqKey]){if(pCmds[reqKey].tmr)clearTimeout(pCmds[reqKey].tmr);delete pCmds[reqKey];}
  const d=f.data||{},nodeId=f.nodeId||req?.nid||nid,ac=f.action;
  if(f.cmdId&&!req&&ac!=="resolve_approval"&&!outbox.some(x=>x.cmdId===f.cmdId))return;
  if(ac==="resolve_approval"){
    const aid=String(req?.meta?.approvalId||d.approvalId||f.approvalId||"");
    if(aid)clearBusyAppIfIdle(aid);
    if(!f.ok)toast("审批处理失败: "+(f.error||"请重试"),3200);
    rApps();return;
  }
  if(ac==="list_sessions"){if(f.ok&&Array.isArray(d.sessions))diskS[nodeId]={sessions:d.sessions,total:Number(d.total??d.sessions.length),loading:false};else if(diskS[nodeId])diskS[nodeId].loading=false;if(nodeId===nid)rSide();return;}
  if(ac==="get_models"){if(f.ok&&Array.isArray(d.models)){models[nodeId]={models:d.models,defaultProvider:d.defaultProvider||"",defaultModel:d.defaultModel||""};if(nodeId===nid)rComp();}return;}
  if(ac==="resume_session"){
    const sid=String(d.sessionId||req?.meta?.sessionId||aSid||"");if(!sid)return;
    if(!f.ok||d.snapshotRequired){
      const th=eTh(nodeId,sid);
      sendCmd("get_session_history",{sessionId:sid,...(th.sessionFile?{sessionFile:th.sessionFile}:{}),limit:40},{sessionId:sid});
      return;
    }
    const evs=Array.isArray(d.events)?d.events:[];
    for(const ev of evs)onNodeEv(nodeId,{...ev,sessionId:sid});
    return;
  }
  if(ac==="dispatch_status"){
    const cid=String(d.cmdId||req?.meta?.checkCmdId||"");if(!cid)return;
    const st=String(d.status||"unknown");
    if(st==="completed"&&d.result?.sessionId){
      const rSid=String(d.result.sessionId);
      outbox=outbox.filter(x=>x.cmdId!==cid);saveOutbox();
      const idx=dTurns.findIndex(x=>x.cmdId===cid);
      const dt=idx>=0?dTurns.splice(idx,1)[0]:null;
      if(nodeId===nid&&dt?.userMsg){selSess(rSid,d.result.sessionFile||"",d.result.cwd||curCwd());return;}
      toast("核对结果：任务已完成");rAll();
    }else if(st==="failed"){
      onDispatchError(nodeId,cid,req?.meta,String(d.error||"对端执行失败"));
    }else if(st==="running"||st==="preparing_runtime"||st==="received"){
      updateOutboxStage(cid,{stage:st});toast("核对结果："+stageLabel(st));rAll();
    }else{
      toast("核对结果：节点暂无该指令记录，可点重试");
    }
    return;
  }
  if(ac==="get_session_history"){
    const sid=String(d.sessionId||req?.meta?.sessionId||aSid||"");if(!sid)return;
    const th=eTh(nodeId,sid);th.loadingHistory=false;th.loadedOnce=true;
    if(!f.ok){if(nodeId===nid&&sid===aSid){toast(f.error||"加载失败");rThread();}return;}
    if(d.sessionFile){th.sessionFile=d.sessionFile;if(sid===aSid)aFile=d.sessionFile;}
    if(d.cwd){th.cwd=d.cwd;if(sid===aSid)aCwd=d.cwd;}
    if(d.permissionMode&&sid===aSid)mode=d.permissionMode;
    if(d.model&&nodeId===nid){
      if(typeof d.model==="object"&&d.model.provider&&d.model.id)mByN[nodeId]=d.model.provider+"::"+d.model.id;
      else if(typeof d.model==="string"&&d.model.includes("/")){const i=d.model.indexOf("/");mByN[nodeId]=d.model.slice(0,i)+"::"+d.model.slice(i+1);}
    }
    const inc=(d.messages||[]).map(nMsg),tot=Number(d.total??d.totalMessages??inc.length),seen=new Set(inc.map(m=>m.id));
    if(req?.meta?.older){
      th.messages=[...inc.filter(m=>!th.messages.some(x=>x.id===m.id)),...th.messages];
      th.loadedStart=typeof d.startIndex==="number"?d.startIndex:typeof d.offset==="number"?d.offset:Math.max(0,(th.loadedStart||tot)-inc.length);
      th.hasMore=Boolean(d.hasMore??d.hasMoreBefore??(th.loadedStart>0));
      if(nodeId===nid&&sid===aSid){const sc=$("threadScroll"),ph=req.meta.prevH||0;rThread();sc.scrollTop=Math.max(0,sc.scrollHeight-ph);}
    }else{
      const tail=th.isRunning?th.messages.filter(m=>m.streaming&&!seen.has(m.id)):[];
      th.messages=[...inc,...tail];th.loadedStart=typeof d.startIndex==="number"?d.startIndex:typeof d.offset==="number"?d.offset:Math.max(0,tot-inc.length);
      th.hasMore=Boolean(d.hasMore??d.hasMoreBefore??(th.loadedStart>0));
      if(nodeId===nid&&sid===aSid){follow=true;rThread();rComp();rTop();}
    }
    return;
  }
  if(ac==="dispatch_task"||ac==="send_prompt"){
    if(f.ok&&f.queuedOffline){
      updateOutboxStage(f.cmdId,{stage:"queued"});
      const dt=dTurns.find(x=>x.cmdId===f.cmdId);if(dt)dt.stage="queued";
      toast("节点离线，已加入中继队列");rAll();return;
    }
    if(f.ok&&d.sessionId){
      const sid=String(d.sessionId),th=eTh(nodeId,sid),uMsg=req?.meta?.userMsg;
      const dIdx=dTurns.findIndex(x=>x.cmdId===f.cmdId);if(dIdx>=0)dTurns.splice(dIdx,1);
      outbox=outbox.filter(x=>x.cmdId!==f.cmdId);saveOutbox();
      if(d.sessionFile)th.sessionFile=d.sessionFile;if(d.cwd)th.cwd=d.cwd;
      if(uMsg&&!req?.meta?.prevSid&&!th.messages.some(m=>m.id===uMsg.id)){
        const idx=th.messages.findIndex(m=>m.role==="assistant"&&m.timestamp>=uMsg.timestamp-2e3);
        if(idx>=0)th.messages.splice(idx,0,uMsg);else th.messages.push(uMsg);
      }
      const sameView=req?.meta?.navGen===undefined||req.meta.navGen===navGen;
      if(nodeId===nid&&sameView&&(!aSid||aSid===sid||req?.meta?.prevSid===aSid)){
        aSid=sid;aFile=d.sessionFile||th.sessionFile||"";aCwd=d.cwd||th.cwd||curCwd();
        sendCmd("list_sessions",{...(aCwd?{cwd:aCwd}:{}),limit:30});
      }
      if(!req?.meta?.boundShown){
        toast(d.reused?"同会话续聊":d.warmHit?"热池命中":"已派发");
      }
      rAll();return;
    }
    if(!f.ok){onDispatchError(nodeId,String(f.cmdId||""),req?.meta,String(f.error||"未知错误"));return;}
    return;
  }
  if(ac==="set_mode"||ac==="set_model"){toast(f.ok?(ac==="set_mode"?"已切换权限模式":"已切换模型"):(f.error||"切换失败"));return;}
  if(ac==="prewarm"){toast(f.ok?(d.warmPool?.ready||d.reusedWarm?"热池就绪":"预热已完成"):(f.error||"预热失败"));return;}
  if(ac==="get_diff"){
    diff.loading=false;if(!f.ok){diff.err=f.error||"拉取失败";rDiff();return;}
    diff.err="";diff.branch=d.branch||"";diff.status=d.status||"";
    let fs=Array.isArray(d.files)?d.files:[];
    if(!fs.length&&d.status)fs=String(d.status).split(/\\r?\\n/).filter(Boolean).map(l=>({status:l.slice(0,2).trim()||"M",path:l.slice(3).trim(),added:0,removed:0}));
    diff.files=fs;diff.patches={};diff.sf=fs[0]?.path||"";rTop();rDiff();if(diff.sf)loadDiffF(diff.sf);return;
  }
  if(ac==="get_diff_file"){const fp=String(d.filePath||req?.meta?.filePath||"");if(!fp)return;diff.patches[fp]=f.ok?{patch:d.patch||"",truncated:Boolean(d.truncated)}:{patch:"",err:f.error||"读取失败"};rDiff();return;}
  if(!f.ok&&f.error)toast(f.error);
}
function loadDiffF(fp){if(!fp||diff.patches[fp])return;diff.patches[fp]={loading:true,patch:""};rDiff();sendCmd("get_diff_file",{cwd:diff.cwd||curCwd(),filePath:fp},{filePath:fp});}

async function apiReq(path,method="GET",body=null,withAuth=true,extraHeaders=null){
  const hd={"Content-Type":"application/json",...(extraHeaders||{})};
  if(withAuth&&tok)hd["Authorization"]="Bearer "+tok;
  const res=await fetch(baseUrl()+path,{method,headers:hd,...(body?{body:JSON.stringify(body)}:{})});
  const data=await res.json().catch(()=>({ok:false,error:"响应解析失败"}));
  if(!res.ok||data?.ok===false)throw new Error(data?.error||("HTTP "+res.status));
  return data;
}

function stopPairPoll(){clearInterval(pairPollTmr);pairPollTmr=null;}
async function startPairClaim({pairId,pairCode}){
  try{
    stopPairPoll();
    const dn=($("deviceNameInput")?.value||"").trim()||("手机网页 · "+(navigator.platform||"Web").slice(0,16));
    const res=await apiReq("/api/pair/claim","POST",{...(pairId?{pairId}:{}),...(pairCode?{pairCode}:{}),deviceId:devId,deviceName:dn,role:"client",platform:"web"},false);
    pairState={pairId:res.pairId,verifyCode:res.verifyCode,claimSecret:res.claimSecret||"",statusText:"请在已授权电脑确认接入..."};
    rAuth();
    pairPollTmr=setInterval(async()=>{
      if(!pairState||tok){stopPairPoll();return;}
      try{
        const stHeaders=pairState.claimSecret?{"X-Equaxis-Claim-Secret":pairState.claimSecret}:null;
        const st=await apiReq("/api/pair/status?pairId="+encodeURIComponent(pairState.pairId)+"&deviceId="+encodeURIComponent(devId),"GET",null,false,stHeaders);
        if(st.status==="approved"&&st.deviceToken){
          stopPairPoll();pairState=null;clearIdentityState();tok=st.deviceToken;lsS("eq.pa.token",tok);loadIdentityStorage();
          toast("配对成功，正在接入舰队");rAll();restoreDraft();connectWs();
        }else if(st.status==="rejected"||st.status==="expired"){
          stopPairPoll();pairState=null;toast(st.status==="rejected"?"电脑已拒绝本次配对":"配对票据已过期，请重试",3000);rAuth();
        }
      }catch(err){
        if(String(err.message||"").includes("pair_not_found")){stopPairPoll();pairState=null;toast("配对票据失效或不存在");rAuth();}
      }
    },1500);
  }catch(err){
    pairState=null;toast("配对请求失败: "+(err instanceof Error?err.message:String(err)),3200);rAuth();
  }
}

async function refreshDevices(){
  if(!tok)return;
  devState.loading=true;rDevices();
  try{
    const res=await apiReq("/api/devices","GET");
    devState.devices=Array.isArray(res.devices)?res.devices:[];
    devState.pendingPairs=Array.isArray(res.pendingPairs)?res.pendingPairs:[];
  }catch(err){
    toast("刷新设备列表失败: "+(err instanceof Error?err.message:String(err)));
  }finally{devState.loading=false;rDevices();}
}

function stopKeepalive(){clearInterval(pingTmr);pingTmr=null;missedPongs=0;}
function startKeepalive(myGen){
  stopKeepalive();
  pingTmr=setInterval(()=>{
    if(myGen!==connGen||!ws||ws.readyState!==1)return;
    if(document.visibilityState!=="visible")return;
    if(missedPongs>=2){
      stopKeepalive();
      try{ws.close(4000,"Keepalive timeout");}catch(err){/* catch-ok: 心跳超时主动重连 */void err;}
      return;
    }
    missedPongs+=1;
    try{ws.send(JSON.stringify({type:"ping",ts:Date.now()}));}catch(err){/* catch-ok: 发送 ping 异常等待关闭事件 */void err;}
  },15000);
}

function connectWs(){
  if(!tok)return;
  clearTimeout(reconnTmr);reconnTmr=null;stopKeepalive();
  connGen+=1;const myGen=connGen;
  const oldWs=ws;ws=null;
  if(oldWs){try{oldWs.close();}catch(err){/* catch-ok: 关闭旧连接触发重连 */void err;}}
  conn="connecting";rTop();
  const nextWs=new WebSocket(wsUrl());ws=nextWs;
  nextWs.onopen=()=>{
    if(myGen!==connGen)return;
    conn="open";retryMs=500;missedPongs=0;for(const k of Object.keys(synced))delete synced[k];
    startKeepalive(myGen);
    rTop();const c=curN();if(c?.online){synced[c.nodeId]=true;syncNode(c.nodeId);}
    for(const ob of outbox)if(ob.stage==="sending"&&ob.nodeId===nid)sendCmd("dispatch_status",{cmdId:ob.cmdId},{checkCmdId:ob.cmdId});
  };
  nextWs.onmessage=e=>{
    if(myGen!==connGen)return;
    missedPongs=0;
    let f=null;try{f=JSON.parse(e.data);}catch{return;}
    if(!f||typeof f!=="object")return;
    if(f.type==="pong")return;
    if(f.type==="fleet_state"){
      fleet={nodes:f.nodes||[],offlineQueue:f.offlineQueue||[]};
      for(const n of fleet.nodes){
        const lv=liveA[n.nodeId];if(lv){const ids=new Set((n.pendingApprovals||[]).map(x=>x.id));for(const id of Object.keys(lv))if(ids.has(id)||Date.now()-lv[id]._ts>6e3)delete lv[id];}
        for(const s of n.sessions||[]){const th=ths[n.nodeId+":"+s.sessionId];if(th){th.isRunning=Boolean(s.isRunning);if(!th.isRunning)for(const m of th.messages){if(m.streaming){m.streaming=false;m._kS=false;}for(const t of m.tools||[])if(t.status==="running")t.status="done";}}}
      }
      rAll();const c=curN();if(c?.online&&!synced[c.nodeId]){synced[c.nodeId]=true;syncNode(c.nodeId);}void maybeStartRtc();return;
    }
    if(f.type==="rtc_signal"){onRtcSignal(f);return;}
    if(f.type==="rtc_signal_error"){if(rtc&&f.connGen===rtc.gen)closeRtc(false);return;}
    if(f.type==="dispatch_ack"){onDispatchAck(f);return;}
    if(f.type==="turn_bound"){onTurnBound(f);return;}
    if(f.type==="pair_pending"&&f.request){devState.pendingPairs=[f.request,...(devState.pendingPairs||[]).filter(x=>x.pairId!==f.request.pairId)];rDevices();toast("收到新设备配对请求 · 核对码 "+f.request.verifyCode);return;}
    if(f.type==="node_events"){for(const ev of f.events||[])onNodeEv(f.nodeId,ev);return;}
    if(f.type==="cmd_result")onCmdRes(f);
  };
  nextWs.onclose=ev=>{
    if(myGen!==connGen)return;
    stopKeepalive();closeRtc(false);conn="closed";
    for(const k of Object.keys(pCmds)){if(pCmds[k].action==="resolve_approval"){clearTimeout(pCmds[k].tmr);delete pCmds[k];}}
    for(const k of Object.keys(busyA))delete busyA[k];
    rTop();rApps();
    if(ev&&ev.code===1008){
      tok="";lsS("eq.pa.token","");clearIdentityState();toast("当前设备授权已失效或被撤销，请重新配对",3500);rAll();return;
    }
    const jitter=Math.round(retryMs*(0.75+Math.random()*0.5));
    retryMs=Math.min(10000,Math.round(retryMs*1.6));
    reconnTmr=setTimeout(()=>{if(tok&&myGen===connGen)connectWs();},jitter);
  };
}

function setDr(o){drOpen=o;if(o&&!isWideDiff())diff.open=false;syncShell();}
function toggleSidebar(){
  if(isDesktop()){
    sbCollapsed=!sbCollapsed;lsS("eq.pa.sbCollapsed",sbCollapsed?"1":"");syncShell();
    if(!sbCollapsed)refreshDevices();
  }else{
    setDr(!drOpen);
    if(drOpen)refreshDevices();
  }
}
function openDiff(){if(!isDesktop())drOpen=false;diff={...diff,open:true,loading:true,nid,cwd:curCwd(),err:""};rDiff();syncShell();sendCmd("get_diff",{cwd:diff.cwd});}
function closeAll(){drOpen=false;diff.open=false;syncShell();}
function closeOverlays(){if(!isDesktop())drOpen=false;if(!isWideDiff())diff.open=false;syncShell();}
function newChat(){flushDraft();navGen++;aSid="";aFile="";aCwd=curCwd();follow=true;closeOverlays();rAll();restoreDraft();$("promptBox")?.focus();}
function selSess(sid,sf,cwd){
  flushDraft();navGen++;aSid=sid;aFile=sf||"";aCwd=cwd||curCwd();follow=true;
  if(cwd&&$("projectSelect")&&[...$("projectSelect").options].some(o=>o.value===cwd))$("projectSelect").value=cwd;
  const th=eTh(nid,sid);if(sf)th.sessionFile=sf;if(cwd)th.cwd=cwd;th.loadingHistory=true;
  closeOverlays();rAll();restoreDraft();sendCmd("get_session_history",{sessionId:sid,...(sf?{sessionFile:sf}:{}),limit:40},{sessionId:sid});
}
function submitComp(){
  const ta=$("promptBox"),tx=ta.value.trim();if(!tx||!nid)return;
  const cwd=curCwd(),rs=aSid&&aSid!=="__node__"?aSid:"",cmdId="c_"+Date.now().toString(36)+"_"+(++seq).toString(36);
  const uMsg={id:"u_"+cmdId,role:"user",text:tx,timestamp:Date.now(),cmdId};
  const pl={prompt:tx,cwd,permissionMode:mode};
  if(rs)pl.sessionId=rs;if(aFile)pl.sessionFile=aFile;
  const mk=$("modelSelect")?.value||"";if(mk.includes("::")){const [p,...r]=mk.split("::");pl.model={provider:p,modelId:r.join("::")};}
  if(isRun())pl.streamingBehavior="steer";

  if(outbox.length>=200){toast("本地待发队列已达上限，请先联网同步或清理后再发送",3000);return;}
  outbox.push({cmdId,nodeId:nid,cwd,sessionId:rs,sessionFile:aFile,prompt:tx,payload:pl,userMsgId:uMsg.id,stage:"sending",error:"",createdAt:Date.now()});
  const savedOk=saveOutbox();
  if(!savedOk&&(!ws||ws.readyState!==1)){toast("本地待发队列写入失败且未联网，已保留输入框内容",3000);outbox.pop();return;}

  delete drafts[draftKey()];if(tok)lsS(draftsStorageKey(),JSON.stringify(drafts));
  ta.value="";ta.style.height="auto";
  const myNav=navGen;
  if(rs)eTh(nid,rs).messages.push(uMsg);
  else dTurns.push({cmdId,nid,cwd,userMsg:uMsg,navGen:myNav,stage:"sending",error:"",pl});
  follow=true;rAll();
  const sentId=sendRawCmd(cmdId,"dispatch_task",pl,{userMsg:uMsg,prevSid:rs,cwd,navGen:myNav});
  if(!sentId)onDispatchError(nid,cmdId,{prevSid:rs,cwd,userMsg:uMsg},"WebSocket 未就绪，请恢复连接后点击重试");
}
function retryCmd(cmdId){
  const ob=outbox.find(x=>x.cmdId===cmdId);if(!ob)return;
  const pl=ob.payload||{prompt:ob.prompt,cwd:ob.cwd||curCwd(),permissionMode:mode,...(ob.sessionId?{sessionId:ob.sessionId}:{})};
  updateOutboxStage(cmdId,{stage:"sending",error:""});
  const dt=dTurns.find(x=>x.cmdId===cmdId);if(dt){dt.stage="sending";dt.error="";}
  else if(ob.sessionId){const th=eTh(ob.nodeId,ob.sessionId);th.messages=th.messages.filter(m=>m.retryCmdId!==cmdId);}
  rAll();
  const uMsg={id:ob.userMsgId||("u_"+cmdId),role:"user",text:ob.prompt,timestamp:ob.createdAt||Date.now(),cmdId};
  const sent=sendRawCmd(cmdId,"dispatch_task",pl,{userMsg:uMsg,prevSid:ob.sessionId||"",cwd:ob.cwd,navGen},25000,ob.nodeId);
  if(!sent)onDispatchError(ob.nodeId,cmdId,{prevSid:ob.sessionId||"",cwd:ob.cwd},"WebSocket 未就绪");
}

$("btnPairCode").onclick=()=>{
  const code=$("pairCodeInput").value.replace(/\\D+/g,"").slice(0,6);
  if(code.length!==6){toast("请输入 6 位数字配对码");return;}
  startPairClaim({pairCode:code});
};
$("pairCancelBtn").onclick=()=>{stopPairPoll();pairState=null;rAuth();};
$("btnConnect").onclick=()=>{
  const r=$("relayInput").value.trim();if(r){relayOv=r;lsS("eq.pa.relay",relayOv);}else{relayOv="";lsS("eq.pa.relay","");}
  let v=$("tokenInput").value.trim();if(!v){toast("请输入 PA Token");return;}
  if(v.includes("token=")){const m=v.match(/token=([^&\\s]+)/);if(m)v=decodeURIComponent(m[1]);}
  clearIdentityState();tok=v;lsS("eq.pa.token",tok);loadIdentityStorage();rAll();restoreDraft();connectWs();
};
$("btnLogout").onclick=()=>{tok="";lsS("eq.pa.token","");stopKeepalive();closeRtc(true);clearTimeout(reconnTmr);try{ws?.close();}catch(err){/* catch-ok: 注销断开 */void err;}clearIdentityState();closeAll();rAll();};
$("btnToggleRtc").onclick=()=>{rtcPref=!rtcPref;lsS("eq.pa.rtc",rtcPref?"on":"off");if(!rtcPref)closeRtc(true);else void maybeStartRtc();rTransport();toast(rtcPref?"已开启 WebRTC 直连加速":"已关闭 WebRTC，始终使用中继");};
$("btnTheme").onclick=()=>applyTheme(TH_ORDER[(TH_ORDER.indexOf(theme)+1)%TH_ORDER.length]);
$("btnDrawer").onclick=toggleSidebar;
$("brandBtn").onclick=()=>{if(!tok)return;if(isDesktop()){if(sbCollapsed){sbCollapsed=false;lsS("eq.pa.sbCollapsed","");syncShell();}refreshDevices();}else{setDr(true);refreshDevices();}};
$("projPill").onclick=()=>{if(!tok)return;if(isDesktop()){if(sbCollapsed){sbCollapsed=false;lsS("eq.pa.sbCollapsed","");syncShell();}}else{setDr(true);}setTimeout(()=>$("projectSelect")?.focus(),180);};
$("btnCloseSidebar").onclick=()=>{if(isDesktop()){sbCollapsed=true;lsS("eq.pa.sbCollapsed","1");syncShell();}else setDr(false);};
$("btnCloseDiff").onclick=()=>{diff.open=false;syncShell();};
$("backdrop").onclick=()=>{drOpen=false;if(!isWideDiff())diff.open=false;syncShell();};
$("btnDiff").onclick=()=>{if(diff.open){diff.open=false;syncShell();}else openDiff();};
$("btnRefreshDiff").onclick=openDiff;
$("btnNewChat").onclick=newChat;$("btnDrawerNewChat").onclick=newChat;
$("btnOpenSessions").onclick=()=>{if(isDesktop()){sbCollapsed=false;lsS("eq.pa.sbCollapsed","");syncShell();refreshDevices();}else{setDr(true);refreshDevices();}};
$("btnRefreshSessions").onclick=()=>syncNode(nid);
$("btnPrewarm").onclick=()=>sendCmd("prewarm",{cwd:curCwd()});$("warmPill").onclick=()=>sendCmd("prewarm",{cwd:curCwd()});
$("btnAbort").onclick=()=>{if(aSid){sendCmd("abort_session",{sessionId:aSid});toast("已发送中止指令");}};
$("btnExitPlan").onclick=()=>{mode="default";if(aSid)sendCmd("set_mode",{sessionId:aSid,permissionMode:"default"});rComp();};
$("jumpBottomBtn").onclick=()=>{follow=true;scrollBot();};
$("projectSelect").onchange=()=>{flushDraft();navGen++;const cwd=$("projectSelect").value;if(nid){pByN[nid]=cwd;lsS("eq.pa.projs",JSON.stringify(pByN));}aSid="";aFile="";aCwd=cwd;sendCmd("prewarm",{cwd});syncNode(nid);rAll();restoreDraft();};
$("sessionSearch").oninput=()=>{rSide();clearTimeout(stmr);stmr=setTimeout(()=>{const q=$("sessionSearch").value.trim(),cwd=curCwd();sendCmd("list_sessions",{...(cwd?{cwd}:{}),limit:30,...(q?{query:q}:{})});},260);};
$("modeSelect").onchange=()=>{mode=$("modeSelect").value||"default";if(aSid)sendCmd("set_mode",{sessionId:aSid,permissionMode:mode});rComp();};
$("modelSelect").onchange=()=>{const v=$("modelSelect").value||"";if(nid){mByN[nid]=v;lsS("eq.pa.models",JSON.stringify(mByN));}if(aSid&&v.includes("::")){const [p,...r]=v.split("::");sendCmd("set_model",{sessionId:aSid,provider:p,modelId:r.join("::")});}};
$("btnLoadOlder").onclick=()=>{const th=aTh();if(!th||!th.hasMore)return;sendCmd("get_session_history",{sessionId:th.sessionId,...(th.sessionFile?{sessionFile:th.sessionFile}:{}),limit:40,beforeIndex:th.loadedStart},{older:true,sessionId:th.sessionId,prevH:$("threadScroll").scrollHeight});};
$("threadScroll").onscroll=()=>{const s=$("threadScroll"),d=s.scrollHeight-s.scrollTop-s.clientHeight;follow=d<48;$("jumpBottomBtn").classList.toggle("hidden",follow||s.scrollHeight<=s.clientHeight+40);};
$("promptBox").addEventListener("compositionstart",()=>{composing=true;});
$("promptBox").addEventListener("compositionend",()=>{composing=false;clearTimeout(draftTmr);draftTmr=setTimeout(flushDraft,180);});
$("promptBox").oninput=e=>{const el=e.target;el.style.height="auto";el.style.height=Math.min(136,el.scrollHeight)+"px";clearTimeout(draftTmr);draftTmr=setTimeout(flushDraft,180);};
$("promptBox").onkeydown=e=>{if(e.key==="Enter"&&!e.shiftKey&&!composing&&!e.isComposing&&e.keyCode!==229&&!window.matchMedia("(pointer:coarse)").matches){e.preventDefault();submitComp();}};
$("composer").onsubmit=e=>{e.preventDefault();submitComp();};
$("btnGenPairCode").onclick=async()=>{try{const r=await apiReq("/api/pair/create","POST",{createdByDeviceId:devId});devState.ticket=r;rDevices();toast("已生成 6 位配对码: "+r.pairCode);}catch(err){toast("生成失败: "+(err instanceof Error?err.message:String(err)));}};
$("btnRefreshDevices").onclick=refreshDevices;
$("deviceMgmtDetails").addEventListener("toggle",()=>{if($("deviceMgmtDetails").open)refreshDevices();});

document.addEventListener("visibilitychange",()=>{
  if(document.visibilityState==="hidden"){flushDraft();return;}
  if(document.visibilityState==="visible"&&tok){
    if(!ws||ws.readyState!==1)connectWs();
    else{try{ws.send(JSON.stringify({type:"ping",ts:Date.now()}));}catch(err){/* catch-ok: 回前台探活失败交由重连 */void err;}if(aSid&&aSid!=="__node__")syncNode(nid);}
  }
});
document.addEventListener("input",e=>{const i=e.target.closest("[data-ask-input]");if(i)askD[i.dataset.askInput]=i.value;});
document.addEventListener("click",async e=>{
  const b=e.target.closest("button");if(!b)return;
  if(b.dataset.themeOpt){applyTheme(b.dataset.themeOpt);return;}
  if(b.dataset.stop){e.stopPropagation();sendCmd("abort_session",{sessionId:b.dataset.stop});return;}
  if(b.dataset.nid){
    const prevNid=nid;
    flushDraft();navGen++;nid=b.dataset.nid;const clickedNode=fleet.nodes.find(x=>x.nodeId===nid);
    manualOfflineNid=clickedNode&&!clickedNode.online?nid:"";
    aSid="";aFile="";lsS("eq.pa.node",nid);closeRtc(true);
    if(prevNid!==nid){diff={...diff,loading:false,branch:"",status:"",files:[],sf:"",patches:{},err:""};}
    rAll();restoreDraft();if(clickedNode?.online){syncNode(nid);void maybeStartRtc();if(diff.open&&prevNid!==nid)openDiff();}return;
  }
  if(b.dataset.sid!==undefined){selSess(b.dataset.sid,b.dataset.sfile,b.dataset.scwd);return;}
  if(b.dataset.retryCmd){retryCmd(b.dataset.retryCmd);return;}
  if(b.dataset.checkCmd){sendCmd("dispatch_status",{cmdId:b.dataset.checkCmd},{checkCmdId:b.dataset.checkCmd});return;}
  if(b.dataset.approvePair){try{await apiReq("/api/pair/approve","POST",{pairId:b.dataset.approvePair});toast("已批准接入");refreshDevices();}catch(err){toast("批准失败: "+(err instanceof Error?err.message:String(err)));}return;}
  if(b.dataset.rejectPair){try{await apiReq("/api/pair/reject","POST",{pairId:b.dataset.rejectPair});toast("已拒绝");refreshDevices();}catch(err){toast("操作失败: "+(err instanceof Error?err.message:String(err)));}return;}
  if(b.dataset.revokeDev){try{await apiReq("/api/devices/revoke","POST",{deviceId:b.dataset.revokeDev});toast("已吊销设备凭证");refreshDevices();}catch(err){toast("撤销失败: "+(err instanceof Error?err.message:String(err)));}return;}
  if(b.dataset.prompt){$("promptBox").value=b.dataset.prompt;$("promptBox").focus();$("promptBox").dispatchEvent(new Event("input"));return;}
  if(b.dataset.copyIdx!==undefined){const t=cMap[b.dataset.copyIdx];if(t!==undefined)copyTx(t,b);return;}
  if(b.dataset.toggleThink){folds["k:"+b.dataset.toggleThink]=b.getAttribute("aria-expanded")!=="true";rThread();return;}
  if(b.dataset.toggleTool){folds["t:"+b.dataset.toggleTool]=b.getAttribute("aria-expanded")!=="true";rThread();return;}
  if(b.dataset.dfile){diff.sf=b.dataset.dfile;rDiff();loadDiffF(b.dataset.dfile);return;}
  if(b.dataset.app){sendApp(b.dataset.n,b.dataset.s,b.dataset.id,b.dataset.app);return;}
  if(b.dataset.askOpt!==undefined){const n=fleet.nodes.find(x=>x.nodeId===b.dataset.n),a=getApps(n).find(x=>x.id===b.dataset.id);sendApp(b.dataset.n,b.dataset.s,b.dataset.id,"approve",String(a?.options?.[Number(b.dataset.askOpt)]||""));return;}
  if(b.dataset.askSend){const id=b.dataset.askSend,v=(askD[id]||"").trim();if(!v){toast("请输入回复内容");return;}delete askD[id];sendApp(b.dataset.n,b.dataset.s,id,"approve",v);return;}
  if(b.dataset.qrun){const qnid=b.dataset.qnid||fleet.offlineQueue.find(x=>x.id===b.dataset.qrun)?.nodeId||"";ws?.send(JSON.stringify({type:"flush_offline_item",id:b.dataset.qrun,...(qnid?{nodeId:qnid}:{})}));return;}
  if(b.dataset.qdel){const qnid=b.dataset.qnid||fleet.offlineQueue.find(x=>x.id===b.dataset.qdel)?.nodeId||"";ws?.send(JSON.stringify({type:"drop_offline_item",id:b.dataset.qdel,...(qnid?{nodeId:qnid}:{})}));return;}
});

window.addEventListener("resize",syncShell);
document.addEventListener("keydown",e=>{
  if(e.isComposing||composing||e.keyCode===229)return;
  if((e.ctrlKey||e.metaKey)&&!e.shiftKey&&!e.altKey&&e.key.toLowerCase()==="b"){
    if(!tok)return;
    e.preventDefault();toggleSidebar();return;
  }
  if(e.key==="Escape"){
    if(!isDesktop()&&drOpen){e.preventDefault();setDr(false);return;}
    if(diff.open){e.preventDefault();diff.open=false;syncShell();}
  }
});

const SR=window.SpeechRecognition||window.webkitSpeechRecognition;
if(SR){
  const m=$("btnMic");m.classList.remove("hidden");
  m.onclick=()=>{const r=new SR();r.lang="zh-CN";r.interimResults=false;m.classList.add("is-rec");m.innerHTML=icoMicStop(16);r.onresult=ev=>{$("promptBox").value+=ev.results?.[0]?.[0]?.transcript||"";$("promptBox").dispatchEvent(new Event("input"));};r.onend=()=>{m.classList.remove("is-rec");m.innerHTML=icoMic(16);};r.onerror=()=>{m.classList.remove("is-rec");m.innerHTML=icoMic(16);toast("语音识别不可用");};r.start();};
}

if("serviceWorker" in navigator){
  navigator.serviceWorker.register("/sw.js").catch(err=>{/* catch-ok: 本地测试或禁用 SW 环境静默跳过 */void err;});
}
if($("authLogo"))$("authLogo").innerHTML=eqMark(36);
if($("welcomeLogo"))$("welcomeLogo").innerHTML=eqMark(52);
if($("sbLogo"))$("sbLogo").innerHTML=eqMark(18);
if(relayOv&&$("relayInput"))$("relayInput").value=relayOv;
loadIdentityStorage();
rAll();restoreDraft();
if(tok)connectWs();
else if(initPairId)startPairClaim({pairId:initPairId});
})();`;
}
