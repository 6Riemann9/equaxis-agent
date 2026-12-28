import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { withFileLeaseSync } from "#protocol/file-lease";
import { assertPathInsideBase, assertSafePathSegments } from "#protocol/path-safety";
import { CompanionCredentialsStore } from "./companion-store/credentials.mjs";
import {
  DEFAULT_COMPANION_DIR,
  MAX_ATTEMPTS,
  MIN_ROUTINE_INTERVAL_MS,
  TASK_STATUSES,
  assertValidTaskId,
  atomicWriteJson,
  cleanStaleWorkerPidFile,
  fileStamp,
  hasLiveCompanionWorker,
  nowIso,
  readJson,
  sanitizeBudget,
  sanitizeMessage,
  sanitizeRoutine,
  sanitizeTask,
  sanitizeTeammate
} from "./companion-store/records.mjs";
import {
  buildBudgetSummary,
  buildCollaborationTopologySnapshot,
  evaluateBudgetCheck
} from "./companion-store/topology.mjs";

export { DEFAULT_COMPANION_DIR, MAX_ATTEMPTS, MIN_ROUTINE_INTERVAL_MS, TASK_STATUSES };

/**
 * Companion store: persistent AI teammates + a crash-safe FIFO task queue.
 */
export class CompanionStore {
  #stamps = {};
  #credentialsStore;

  constructor(rootDir) {
    this.rootDir = path.resolve(rootDir);
    this.teammatesFile = path.join(this.rootDir, "teammates.json");
    this.queueFile = path.join(this.rootDir, "queue.json");
    this.messagesFile = path.join(this.rootDir, "messages.json");
    this.routinesFile = path.join(this.rootDir, "routines.json");
    this.budgetFile = path.join(this.rootDir, "budget.json");
    this.feedFile = path.join(this.rootDir, "feed.jsonl");
    this.lockFile = path.join(this.rootDir, ".store.lock");
    this.teammates = null;
    this.queue = null;
    this.messages = null;
    this.routines = null;
    this.budget = { teamBudgetUsd: null, updatedAt: null };
    this.recoveredOnOpen = [];
    this.#credentialsStore = new CompanionCredentialsStore(this.rootDir);
  }

  static open(rootDir, options = {}) {
    const store = new CompanionStore(rootDir);
    store.load(options);
    return store;
  }

  #readAllState() {
    const teammatesState = readJson(this.teammatesFile, { teammates: [] });
    const queueState = readJson(this.queueFile, { tasks: [] });
    const messagesState = readJson(this.messagesFile, { messages: [] });
    const routinesState = readJson(this.routinesFile, { routines: [] });
    const budgetState = readJson(this.budgetFile, { teamBudgetUsd: null, updatedAt: null });
    this.teammates = (teammatesState.teammates ?? []).map((t) => sanitizeTeammate(t));
    this.queue = (queueState.tasks ?? []).map((t) => sanitizeTask(t));
    this.messages = (messagesState.messages ?? []).map((m) => sanitizeMessage(m));
    this.routines = (routinesState.routines ?? []).map((r) => sanitizeRoutine(r, null));
    this.budget = sanitizeBudget(budgetState);
    this.#markStamps();
  }

  #withMutationLock(fn) {
    return withFileLeaseSync(this.lockFile, () => {
      this.sync({ force: true });
      return fn();
    });
  }

  load({ recoverRunning = true } = {}) {
    this.recoveredOnOpen = [];
    if (!recoverRunning || hasLiveCompanionWorker(this.rootDir)) {
      this.#readAllState();
      return this.recoveredOnOpen;
    }

    // 仅在不存在存活 Worker 时执行崩溃恢复，并在跨进程文件租约下操作，防止多客户端并发撕裂队列。
    return withFileLeaseSync(this.lockFile, () => {
      this.#readAllState();
      if (hasLiveCompanionWorker(this.rootDir)) {
        return this.recoveredOnOpen;
      }
      cleanStaleWorkerPidFile(this.rootDir);

      for (const task of this.queue) {
        if (task.status === "running") {
          task.attempts += 1;
          task.startedAt = null;
          if (task.attempts >= MAX_ATTEMPTS) {
            task.status = "failed";
            task.finishedAt = nowIso();
            task.error = `worker crashed after ${task.attempts} attempts (recovery on load)`;
          } else {
            task.status = "pending";
            task.error = `worker crash recovered; attempt ${task.attempts}/${MAX_ATTEMPTS}`;
          }
          this.recoveredOnOpen.push(task.id);
        } else if (task.status === "cancelling") {
          task.status = "cancelled";
          task.finishedAt = nowIso();
          task.error = "cancelled (worker crashed while cancelling)";
          this.recoveredOnOpen.push(task.id);
        }
      }
      if (this.recoveredOnOpen.length) this.flushQueue();
      return this.recoveredOnOpen;
    });
  }

  flushTeammates() {
    atomicWriteJson(this.teammatesFile, { teammates: this.teammates });
    this.#stamps.teammates = fileStamp(this.teammatesFile);
  }

  flushQueue() {
    atomicWriteJson(this.queueFile, { tasks: this.queue });
    this.#stamps.queue = fileStamp(this.queueFile);
  }

  flush() {
    this.flushTeammates();
    this.flushQueue();
  }

  flushMessages() {
    atomicWriteJson(this.messagesFile, { messages: this.messages });
    this.#stamps.messages = fileStamp(this.messagesFile);
  }

  flushRoutines() {
    atomicWriteJson(this.routinesFile, { routines: this.routines });
    this.#stamps.routines = fileStamp(this.routinesFile);
  }

  flushBudget() {
    atomicWriteJson(this.budgetFile, this.budget);
    this.#stamps.budget = fileStamp(this.budgetFile);
  }

  sync({ force = false } = {}) {
    const files = [
      ["teammates", this.teammatesFile, () => {
        const state = readJson(this.teammatesFile, { teammates: [] });
        this.teammates = (state.teammates ?? []).map((entry) => sanitizeTeammate(entry));
      }],
      ["queue", this.queueFile, () => {
        const state = readJson(this.queueFile, { tasks: [] });
        this.queue = (state.tasks ?? []).map((entry) => sanitizeTask(entry));
      }],
      ["messages", this.messagesFile, () => {
        const state = readJson(this.messagesFile, { messages: [] });
        this.messages = (state.messages ?? []).map((entry) => sanitizeMessage(entry));
      }],
      ["routines", this.routinesFile, () => {
        const state = readJson(this.routinesFile, { routines: [] });
        this.routines = (state.routines ?? []).map((entry) => sanitizeRoutine(entry, null));
      }],
      ["budget", this.budgetFile, () => {
        const state = readJson(this.budgetFile, { teamBudgetUsd: null, updatedAt: null });
        this.budget = sanitizeBudget(state);
      }]
    ];
    for (const [key, file, reload] of files) {
      const stamp = fileStamp(file);
      if (!force && this.#stamps[key] === stamp) continue;
      this.#stamps[key] = stamp;
      try {
        reload();
      } catch {
        this.#stamps[key] = undefined;
      }
    }
    return this;
  }

  #markStamps() {
    for (const [key, file] of [
      ["teammates", this.teammatesFile],
      ["queue", this.queueFile],
      ["messages", this.messagesFile],
      ["routines", this.routinesFile],
      ["budget", this.budgetFile]
    ]) {
      this.#stamps[key] = fileStamp(file);
    }
  }

  appendFeed(entry) {
    fs.mkdirSync(this.rootDir, { recursive: true });
    fs.appendFileSync(this.feedFile, `${JSON.stringify(entry)}\n`, "utf8");
  }

  readFeed(limit = 50) {
    try {
      const lines = fs.readFileSync(this.feedFile, "utf8").split("\n").filter(Boolean);
      return lines.slice(-limit).map((line) => {
        try {
          return JSON.parse(line);
        } catch {
          return { kind: "corrupt_line", raw: line.slice(0, 200) };
        }
      });
    } catch {
      return [];
    }
  }

  createTeammate(input) {
    return this.#withMutationLock(() => {
      const existing = this.teammates.find((t) => t.name === input.name);
      if (existing) throw new Error(`teammate "${input.name}" already exists`);
      const teammate = sanitizeTeammate(input);
      this.teammates.push(teammate);
      this.flushTeammates();
      return teammate;
    });
  }

  updateTeammate(name, patch) {
    return this.#withMutationLock(() => {
      const idx = this.teammates.findIndex((t) => t.name === name);
      if (idx === -1) throw new Error(`teammate "${name}" not found`);
      const merged = sanitizeTeammate({ ...this.teammates[idx], ...patch }, this.teammates[idx]);
      this.teammates[idx] = merged;
      this.flushTeammates();
      return merged;
    });
  }

  deleteTeammate(name) {
    return this.#withMutationLock(() => {
      const idx = this.teammates.findIndex((t) => t.name === name);
      if (idx === -1) throw new Error(`teammate "${name}" not found`);
      const [removed] = this.teammates.splice(idx, 1);
      this.queue = this.queue.filter((t) => t.teammateId !== removed.id || t.status === "running");
      const prevRoutinesCount = this.routines.length;
      this.routines = this.routines.filter((r) => r.teammate !== removed.name);
      if (this.routines.length !== prevRoutinesCount) {
        this.flushRoutines();
      }
      this.flush();
      return removed;
    });
  }

  getTeammate(name) {
    this.sync();
    return this.teammates.find((t) => t.name === name) ?? null;
  }

  ensureTeammateSession(name) {
    return this.#withMutationLock(() => {
      const teammate = this.teammates.find((t) => t.name === name) ?? null;
      if (!teammate) throw new Error(`teammate "${name}" not found`);
      if (!teammate.sessionId) {
        teammate.sessionId = randomUUID();
        teammate.updatedAt = nowIso();
        this.flushTeammates();
      }
      return teammate.sessionId;
    });
  }

  resetTeammateSession(name) {
    return this.#withMutationLock(() => {
      const teammate = this.teammates.find((t) => t.name === name) ?? null;
      if (!teammate) throw new Error(`teammate "${name}" not found`);
      const previous = teammate.sessionId;
      teammate.sessionId = null;
      teammate.updatedAt = nowIso();
      this.flushTeammates();
      return previous;
    });
  }

  listTeammates() {
    this.sync();
    return [...this.teammates].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  teammateDirectory(teammate, projectRoot) {
    const raw = String(teammate?.workspace ?? teammate?.name ?? "").trim();
    if (!raw) throw new Error("teammate workspace is required");
    const workspacesRoot = path.join(this.rootDir, "workspaces");
    if (path.isAbsolute(raw)) {
      const checked = assertPathInsideBase(raw, workspacesRoot, {
        allowAbsolute: true,
        rejectTraversal: true,
        rejectUnc: true
      });
      return /^[A-Za-z]:/.test(this.rootDir) || !this.rootDir.startsWith("/") ? checked.absPath : raw;
    }
    const segs = assertSafePathSegments(raw, {
      allowAbsolute: false,
      rejectTraversal: true,
      rejectUnc: true
    });
    const relJoined = segs.join("/");
    assertPathInsideBase(relJoined, workspacesRoot, {
      allowAbsolute: false,
      rejectTraversal: true,
      rejectUnc: true
    });
    return segs.length ? path.join(workspacesRoot, ...segs) : workspacesRoot;
  }

  teammateHome(teammate, _projectRoot) {
    return path.join(this.rootDir, "home", teammate.name);
  }

  webhookCredentialFile() {
    return path.join(this.rootDir, "webhook-token");
  }

  issueWebhookCredential() {
    const file = this.webhookCredentialFile();
    fs.mkdirSync(this.rootDir, { recursive: true });
    const fd = fs.openSync(file, "wx", 0o600);
    try {
      fs.writeSync(fd, `${randomUUID()}${randomUUID()}`.replace(/-/g, ""));
    } finally {
      fs.closeSync(fd);
    }
  }

  taskLogFile(taskId) {
    return path.join(this.rootDir, "logs", `${assertValidTaskId(taskId)}.log`);
  }

  readTaskLog(taskId, { lines = 100, maxBytes = 256 * 1024 } = {}) {
    const file = this.taskLogFile(taskId);
    let text;
    try {
      const stat = fs.statSync(file);
      const start = Math.max(0, stat.size - maxBytes);
      const fd = fs.openSync(file, "r");
      try {
        const buffer = Buffer.alloc(stat.size - start);
        fs.readSync(fd, buffer, 0, buffer.length, start);
        text = buffer.toString("utf8");
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      return { exists: false, lines: [], truncated: false };
    }
    const all = text.split("\n");
    const tail = all.slice(-Math.max(1, lines));
    return { exists: true, lines: tail, truncated: all.length > tail.length };
  }

  credentialFile() {
    return this.#credentialsStore.credentialFile();
  }

  issueTeammateCredential(teammateName, opts) {
    const teammate = this.getTeammate(teammateName);
    if (!teammate) throw new Error(`teammate "${teammateName}" not found`);
    return this.#credentialsStore.issueTeammateCredential(teammate, opts);
  }

  rotateCredential(idOrPrefix, opts) {
    return this.#credentialsStore.rotateCredential(idOrPrefix, (name) => this.getTeammate(name), opts);
  }

  expiringCredentials(opts) {
    return this.#credentialsStore.expiringCredentials(opts);
  }

  listCredentials() {
    return this.#credentialsStore.listCredentials();
  }

  revokeCredential(idOrPrefix) {
    return this.#credentialsStore.revokeCredential(idOrPrefix);
  }

  resolveCredential(presentedValue) {
    return this.#credentialsStore.resolveCredential(presentedValue, (name) => this.getTeammate(name));
  }

  enqueue(teammateName, instruction, options = {}) {
    return this.#withMutationLock(() => {
      const teammate = this.teammates.find((t) => t.name === teammateName) ?? null;
      if (!teammate) throw new Error(`teammate "${teammateName}" not found`);
      const task = sanitizeTask({
        teammateId: teammate.id,
        instruction,
        runSource: options.runSource ?? "user",
        priority: options.priority,
        handoff: options.handoff,
        delegationDepth: options.delegationDepth,
        parentTaskId: options.parentTaskId ?? options.handoff?.fromTaskId ?? null,
        delegatedFrom: options.delegatedFrom ?? options.handoff?.from ?? null
      });
      this.queue.push(task);
      this.flushQueue();
      return task;
    });
  }

  next() {
    return this.#withMutationLock(() => {
      const pending = this.queue.filter((t) => t.status === "pending");
      if (!pending.length) return null;
      pending.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.priority - b.priority);
      const task = pending[0];
      task.status = "running";
      task.startedAt = nowIso();
      task.attempts += 1;
      task.error = null;
      this.flushQueue();
      return task;
    });
  }

  recordArtifacts(taskId, artifacts) {
    if (!artifacts) return null;
    return this.#withMutationLock(() => {
      const task = this.queue.find((t) => t.id === taskId) ?? null;
      if (!task) return null;
      task.artifacts = artifacts;
      this.flushQueue();
      return task;
    });
  }

  recordUsage(taskId, usage) {
    if (!usage) return null;
    return this.#withMutationLock(() => {
      const task = this.queue.find((t) => t.id === taskId) ?? null;
      if (!task) return null;
      const safeTokens = Math.max(0, Number(usage.totalTokens) || 0);
      const safeCost = Math.max(0, Number(usage.costUsd) || 0);
      task.usage = { ...usage, totalTokens: safeTokens, costUsd: Number(safeCost.toFixed(6)) };
      const teammate = this.teammates.find((t) => t.id === task.teammateId);
      if (teammate) {
        teammate.stats.totalTokens = (teammate.stats.totalTokens ?? 0) + safeTokens;
        teammate.stats.totalCostUsd = Number(((teammate.stats.totalCostUsd ?? 0) + safeCost).toFixed(6));
      }
      this.flush();
      return task;
    });
  }

  complete(taskId, result) {
    return this.#withMutationLock(() => {
      const task = this.queue.find((t) => t.id === taskId);
      if (!task) throw new Error(`task ${taskId} not found`);
      task.status = "done";
      task.finishedAt = nowIso();
      task.result = typeof result === "string" ? result : JSON.stringify(result ?? null);
      this.bumpTeammateStats(task.teammateId, "completed", { skipSync: true });
      this.flush();
      return task;
    });
  }

  fail(taskId, error) {
    return this.#withMutationLock(() => {
      const task = this.queue.find((t) => t.id === taskId);
      if (!task) throw new Error(`task ${taskId} not found`);
      task.status = "failed";
      task.finishedAt = nowIso();
      task.error = String(error?.message ?? error ?? "unknown error").slice(0, 2000);
      this.bumpTeammateStats(task.teammateId, "failed", { skipSync: true });
      this.flush();
      return task;
    });
  }

  cancel(taskId, reason = "cancelled by user") {
    return this.#withMutationLock(() => {
      const task = this.queue.find((t) => t.id === taskId);
      if (!task) throw new Error(`task ${taskId} not found`);
      if (task.status === "done" || task.status === "failed") return task;
      if (task.status === "running") {
        task.status = "cancelling";
        task.cancelRequestedAt = nowIso();
        this.flushQueue();
        return task;
      }
      task.status = "cancelled";
      task.finishedAt = nowIso();
      task.error = reason;
      this.flushQueue();
      return task;
    });
  }

  finishCancellation(taskId, reason = "cancelled while running") {
    return this.#withMutationLock(() => {
      const task = this.queue.find((t) => t.id === taskId);
      if (!task) throw new Error(`task ${taskId} not found`);
      if (task.status === "done" || task.status === "failed") return task;
      task.status = "cancelled";
      task.finishedAt = nowIso();
      task.error = reason;
      this.flushQueue();
      return task;
    });
  }

  requireTask(taskId) {
    this.sync();
    const task = this.queue.find((t) => t.id === taskId);
    if (!task) throw new Error(`task ${taskId} not found`);
    return task;
  }

  getTask(taskId) {
    this.sync();
    return this.queue.find((t) => t.id === taskId) ?? null;
  }

  listTasks(filter = {}) {
    this.sync();
    return this.queue
      .filter((t) => (filter.teammateId ? t.teammateId === filter.teammateId : true))
      .filter((t) => (filter.status ? t.status === filter.status : true))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  bumpTeammateStats(teammateId, kind, { skipSync = false } = {}) {
    if (!skipSync) this.sync();
    const teammate = this.teammates.find((t) => t.id === teammateId);
    if (!teammate) return;
    if (kind === "completed") teammate.stats.completed += 1;
    else teammate.stats.failed += 1;
    teammate.updatedAt = nowIso();
  }

  sendMessage({ from = "human", to, text }) {
    return this.#withMutationLock(() => {
      if (!this.teammates.some((t) => t.name === to)) throw new Error(`teammate "${to}" not found`);
      const message = sanitizeMessage({ from, to, text });
      this.messages.push(message);
      this.flushMessages();
      return message;
    });
  }

  unreadMessages(teammateName) {
    this.sync();
    return this.messages.filter((m) => m.to === teammateName && m.readAt === null);
  }

  drainInbox(teammateName) {
    return this.#withMutationLock(() => {
      const unread = this.messages.filter((m) => m.to === teammateName && m.readAt === null);
      if (!unread.length) return [];
      const at = nowIso();
      for (const message of unread) message.readAt = at;
      this.flushMessages();
      return unread;
    });
  }

  addRoutine({ teammate, instruction, everyMs }) {
    return this.#withMutationLock(() => {
      const routine = sanitizeRoutine({ teammate, instruction, everyMs }, this.teammates);
      this.routines.push(routine);
      this.flushRoutines();
      return routine;
    });
  }

  listRoutines() {
    this.sync();
    return [...this.routines].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  removeRoutine(routineId) {
    return this.#withMutationLock(() => {
      const needle = String(routineId ?? "").trim();
      if (!needle) throw new Error("routine id is required");
      let idx = this.routines.findIndex((r) => r.id === needle);
      if (idx === -1) {
        const matches = this.routines
          .map((r, i) => ({ r, i }))
          .filter(({ r }) => r.id.startsWith(needle));
        if (matches.length === 0) throw new Error(`routine "${routineId}" not found`);
        if (matches.length > 1) throw new Error(`ambiguous routine prefix "${routineId}" (${matches.length} matches)`);
        idx = matches[0].i;
      }
      const [removed] = this.routines.splice(idx, 1);
      this.flushRoutines();
      return removed;
    });
  }

  dueRoutines(now = Date.now()) {
    this.sync();
    return this.routines.filter((r) => {
      if (!r.enabled) return false;
      if (!r.lastRunAt) return true;
      return now - Date.parse(r.lastRunAt) >= r.everyMs;
    });
  }

  markRoutineRun(routineId, taskId, at = nowIso()) {
    return this.#withMutationLock(() => {
      const routine = this.routines.find((r) => r.id === routineId);
      if (!routine) return null;
      routine.lastRunAt = at;
      routine.lastTaskId = taskId;
      this.flushRoutines();
      return routine;
    });
  }

  getBudgetConfig() {
    this.sync();
    return buildBudgetSummary(this.teammates, this.budget);
  }

  setBudgetConfig(patch = {}) {
    return this.#withMutationLock(() => {
      let changedBudget = false;
      let changedTeammates = false;

      if (Object.prototype.hasOwnProperty.call(patch, "teamBudgetUsd")) {
        this.budget = sanitizeBudget({
          teamBudgetUsd: patch.teamBudgetUsd,
          updatedAt: nowIso()
        });
        changedBudget = true;
      }

      const teammateUpdates = [];
      if (typeof patch.teammate === "string" && patch.teammate.trim()) {
        teammateUpdates.push([patch.teammate.trim(), patch.budgetUsd ?? null]);
      }
      if (patch.teammates && typeof patch.teammates === "object" && !Array.isArray(patch.teammates)) {
        for (const [name, limit] of Object.entries(patch.teammates)) {
          teammateUpdates.push([name, limit]);
        }
      }
      for (const [name, limit] of teammateUpdates) {
        const idx = this.teammates.findIndex((entry) => entry.name === name);
        if (idx === -1) throw new Error(`teammate "${name}" not found`);
        this.teammates[idx] = sanitizeTeammate({ ...this.teammates[idx], budgetUsd: limit }, this.teammates[idx]);
        changedTeammates = true;
      }

      if (changedBudget) this.flushBudget();
      if (changedTeammates) this.flushTeammates();
      return buildBudgetSummary(this.teammates, this.budget);
    });
  }

  checkBudget(teammateOrName) {
    this.sync();
    return evaluateBudgetCheck(this.teammates, this.budget, teammateOrName);
  }

  buildCollaborationTopology() {
    this.sync();
    return buildCollaborationTopologySnapshot({
      teammates: this.teammates,
      queue: this.queue,
      messages: this.messages,
      budget: this.budget
    });
  }
}
