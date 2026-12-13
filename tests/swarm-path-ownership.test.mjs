import test from "node:test";
import assert from "node:assert/strict";
import { normalizeOwnedPath, detectOwnedPathOverlaps, auditChangedPathsOwnership } from "../src/swarm/path-ownership.mjs";
import { expandWorkerSpecs } from "../src/swarm/roster-store.mjs";
test("ownership paths normalize, fail closed and distinguish extension globs",()=>{
  for (const p of ["../evil","C:/abs","\\\\host\\a","/abs","a/../b","a\0"]) assert.throws(()=>normalizeOwnedPath(p));
  const overlap=(a,b)=>detectOwnedPathOverlaps([{name:"A",ownedPaths:[a]},{name:"B",ownedPaths:[b]}],{caseInsensitive:true}).length;
  for (const [a,b] of [[".\\SRC\\foo.ts","src/foo.ts"],["src/","src/x"],["src/**/*.ts","src/x.ts"],["src/*","src/"],["src/**","src/lib/*.js"]]) assert.equal(overlap(a,b),1,a);
  assert.equal(overlap("src/**/*.ts","src/**/*.rs"),0);
  assert.equal(overlap("src/","src2/x"),0);
  const specs=expandWorkerSpecs({name:"w",brief:"work",tasks:[{task:"one",ownedPaths:["src/"]},"two"]});
  assert.deepEqual(specs[0].ownedPaths,["src/"]);
  const audit=auditChangedPathsOwnership({workerName:"A",ownedPaths:["src/"],changedFiles:["src/a","doc/x","out"],peerOwnedPathsMap:{B:["doc/"]}});
  assert.deepEqual(audit.outOfBoundsFiles,["doc/x","out"]);
  assert.deepEqual(audit.peerConflictFiles,["doc/x"]);
  assert.equal(auditChangedPathsOwnership({changedFiles:["a"]}).declared,false);
});
