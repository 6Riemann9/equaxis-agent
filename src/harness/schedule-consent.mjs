import {createHash} from "node:crypto";
// Bound to the actual approved request. Never rely on model-supplied flags or a durable session rule.
const grants = new Map();
const signature = (ctx,id,input) => createHash("sha256").update(JSON.stringify([
  ctx.cwd, ctx.sessionManager?.getSessionId?.(), id, Object.entries(input).sort(([a],[b])=>a.localeCompare(b))
])).digest("hex");
export function grantScheduleChange(ctx,id,input) {
  for (const [key,end] of grants) if (end<Date.now()) grants.delete(key);
  grants.set(signature(ctx,id,input),Date.now()+60000);
}
export function consumeScheduleChange(ctx,id,input) {
  const key=signature(ctx,id,input),end=grants.get(key);
  grants.delete(key);
  return Boolean(end && end>=Date.now());
}
