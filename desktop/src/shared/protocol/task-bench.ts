/** Structured status only. No grading payload or model output crosses the return channel. */
export type TaskBenchTarget = { provider: string; model: string };
export type TaskBenchStage = "queued" | "reference" | "solving" | "grading" | "passed" | "failed" | "infra" | "cancelled";
export type TaskBenchIssue = "image" | "docker" | "baseline" | "reference" | "model" | "mismatch" | "answer";
export type TaskBenchCall = {
  attempt: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  tokens: number;
  costUsd: number | null;
};
export type TaskBenchRow = TaskBenchTarget & {
  task: number;
  version: string;
  cohort: "regression" | "unseen";
  stage: TaskBenchStage;
  issue?: TaskBenchIssue;
  reference: boolean;
  target: number | null;
  regressions: number | null;
  examples: number | null;
  exampleCount: number;
  targetCount: number;
  regressionCount: number;
  calls: TaskBenchCall[];
  attempt: number;
};
export type TaskBenchSnapshot = {
  id: string;
  image?: string;
  running: boolean;
  concurrency: number;
  rows: TaskBenchRow[];
  tokens: number;
  costUsd: number | null;
};
export type TaskBenchRequest = { cwd: string } & (
  | { action: "status" }
  | { action: "stop" | "retry"; id: string }
  | { action: "start"; suite: "built-in" | "import"; json?: string; targets: TaskBenchTarget[]; concurrency: number }
);
