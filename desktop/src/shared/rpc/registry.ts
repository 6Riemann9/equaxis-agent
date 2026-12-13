import { BROWSER_RPC_METHODS, type BrowserRpcSchema } from "./domains/browser.js";
import { FS_RPC_METHODS, type FsRpcSchema } from "./domains/fs.js";
import { GIT_RPC_METHODS, type GitRpcSchema } from "./domains/git.js";
import { GOVERNANCE_RPC_METHODS, type GovernanceRpcSchema } from "./domains/governance.js";
import { MODELS_RPC_METHODS, type ModelsRpcSchema } from "./domains/models.js";
import { PA_RPC_METHODS, type PaRpcSchema } from "./domains/pa.js";
import { PREVIEW_RPC_METHODS, type PreviewRpcSchema } from "./domains/preview.js";
import { PROJECTS_RPC_METHODS, type ProjectsRpcSchema } from "./domains/projects.js";
import { PTY_RPC_METHODS, type PtyRpcSchema } from "./domains/pty.js";
import { SESSION_RPC_METHODS, type SessionRpcSchema } from "./domains/session.js";
import { SETTINGS_RPC_METHODS, type SettingsRpcSchema } from "./domains/settings.js";
import { SWARM_RPC_METHODS, type SwarmRpcSchema } from "./domains/swarm.js";
import { SYSTEM_RPC_METHODS, type SystemRpcSchema } from "./domains/system.js";
import { TASKS_RPC_METHODS, type TasksRpcSchema } from "./domains/tasks.js";

/**
 * 按领域划分的 Desktop RPC 方法注册表（单一事实来源 / Single Source of Truth）。
 * 新增、删除或重命名任意 RPC 方法，只需编辑对应领域文件，
 * Electron IPC、Preload、HTTP Bridge Client 与 DesktopRuntime 将自动同步并接受编译期校验。
 */
export const DESKTOP_RPC_DOMAINS = {
  system: SYSTEM_RPC_METHODS,
  fs: FS_RPC_METHODS,
  git: GIT_RPC_METHODS,
  pty: PTY_RPC_METHODS,
  session: SESSION_RPC_METHODS,
  governance: GOVERNANCE_RPC_METHODS,
  preview: PREVIEW_RPC_METHODS,
  settings: SETTINGS_RPC_METHODS,
  models: MODELS_RPC_METHODS,
  projects: PROJECTS_RPC_METHODS,
  browser: BROWSER_RPC_METHODS,
  tasks: TASKS_RPC_METHODS,
  swarm: SWARM_RPC_METHODS,
  pa: PA_RPC_METHODS
} as const;

/** Desktop RPC 领域名称联合类型 */
export type DesktopRpcDomain = keyof typeof DESKTOP_RPC_DOMAINS;

/** 全量 Desktop RPC 方法名扁平只读元组（按领域聚合） */
export const DESKTOP_RPC_METHODS = [
  ...DESKTOP_RPC_DOMAINS.system,
  ...DESKTOP_RPC_DOMAINS.fs,
  ...DESKTOP_RPC_DOMAINS.git,
  ...DESKTOP_RPC_DOMAINS.pty,
  ...DESKTOP_RPC_DOMAINS.session,
  ...DESKTOP_RPC_DOMAINS.governance,
  ...DESKTOP_RPC_DOMAINS.preview,
  ...DESKTOP_RPC_DOMAINS.settings,
  ...DESKTOP_RPC_DOMAINS.models,
  ...DESKTOP_RPC_DOMAINS.projects,
  ...DESKTOP_RPC_DOMAINS.browser,
  ...DESKTOP_RPC_DOMAINS.tasks,
  ...DESKTOP_RPC_DOMAINS.swarm,
  ...DESKTOP_RPC_DOMAINS.pa
] as const;

/** 单个 RPC 方法契约的标准形态 */
export interface DesktopRpcSpecShape {
  params?: unknown;
  result: unknown;
}

/** 聚合全部领域契约的强类型 RPC Schema 映射 */
export interface DesktopRpcSchema
  extends SystemRpcSchema,
    FsRpcSchema,
    GitRpcSchema,
    PtyRpcSchema,
    SessionRpcSchema,
    GovernanceRpcSchema,
    PreviewRpcSchema,
    SettingsRpcSchema,
    ModelsRpcSchema,
    ProjectsRpcSchema,
    BrowserRpcSchema,
    TasksRpcSchema,
    SwarmRpcSchema,
    PaRpcSchema {}

/** 受支持的所有 Desktop RPC 方法名称联合类型 */
export type DesktopRpcMethod = keyof DesktopRpcSchema;

/** 提取指定 RPC 方法的参数类型 */
export type DesktopRpcParams<M extends DesktopRpcMethod> = DesktopRpcSchema[M]["params"];

/** 提取指定 RPC 方法的返回值类型 */
export type DesktopRpcResult<M extends DesktopRpcMethod> = DesktopRpcSchema[M]["result"];

/** 根据单个 RPC 契约自动派生异步调用签名（区分无参、可选参数与必选参数） */
export type DesktopRpcMethodFn<Spec extends DesktopRpcSpecShape> =
  [Spec["params"]] extends [void]
    ? () => Promise<Spec["result"]>
    : undefined extends Spec["params"]
      ? (params?: Exclude<Spec["params"], undefined>) => Promise<Spec["result"]>
      : (params: Spec["params"]) => Promise<Spec["result"]>;

/** 由 DesktopRpcSchema 自动派生的全量异步 RPC 方法接口 */
export type DesktopRpcApi = {
  [M in DesktopRpcMethod]: DesktopRpcMethodFn<DesktopRpcSchema[M]>;
};

// --- 编译期单源一致性守卫：确保运行时元组与 Schema 键集合双向 1:1 匹配且无重复 ---
type AssertTrue<T extends true> = T;
type ExactMethodSet<
  Methods extends readonly string[],
  Schema extends Record<Methods[number], DesktopRpcSpecShape>
> = Exclude<keyof Schema, Methods[number]> extends never
  ? Exclude<Methods[number], keyof Schema> extends never
    ? true
    : never
  : never;
type HasDuplicateMethods<
  T extends readonly string[],
  Seen extends string = never
> = T extends readonly [infer Head extends string, ...infer Tail extends readonly string[]]
  ? Head extends Seen
    ? true
    : HasDuplicateMethods<Tail, Seen | Head>
  : false;

type _AssertSystemContract = AssertTrue<ExactMethodSet<typeof SYSTEM_RPC_METHODS, SystemRpcSchema>>;
type _AssertFsContract = AssertTrue<ExactMethodSet<typeof FS_RPC_METHODS, FsRpcSchema>>;
type _AssertGitContract = AssertTrue<ExactMethodSet<typeof GIT_RPC_METHODS, GitRpcSchema>>;
type _AssertPtyContract = AssertTrue<ExactMethodSet<typeof PTY_RPC_METHODS, PtyRpcSchema>>;
type _AssertSessionContract = AssertTrue<ExactMethodSet<typeof SESSION_RPC_METHODS, SessionRpcSchema>>;
type _AssertGovernanceContract = AssertTrue<ExactMethodSet<typeof GOVERNANCE_RPC_METHODS, GovernanceRpcSchema>>;
type _AssertPreviewContract = AssertTrue<ExactMethodSet<typeof PREVIEW_RPC_METHODS, PreviewRpcSchema>>;
type _AssertSettingsContract = AssertTrue<ExactMethodSet<typeof SETTINGS_RPC_METHODS, SettingsRpcSchema>>;
type _AssertModelsContract = AssertTrue<ExactMethodSet<typeof MODELS_RPC_METHODS, ModelsRpcSchema>>;
type _AssertProjectsContract = AssertTrue<ExactMethodSet<typeof PROJECTS_RPC_METHODS, ProjectsRpcSchema>>;
type _AssertBrowserContract = AssertTrue<ExactMethodSet<typeof BROWSER_RPC_METHODS, BrowserRpcSchema>>;
type _AssertTasksContract = AssertTrue<ExactMethodSet<typeof TASKS_RPC_METHODS, TasksRpcSchema>>;
type _AssertSwarmContract = AssertTrue<ExactMethodSet<typeof SWARM_RPC_METHODS, SwarmRpcSchema>>;
type _AssertPaContract = AssertTrue<ExactMethodSet<typeof PA_RPC_METHODS, PaRpcSchema>>;
type _AssertGlobalContract = AssertTrue<ExactMethodSet<typeof DESKTOP_RPC_METHODS, DesktopRpcSchema>>;
type _AssertUniqueMethods = AssertTrue<
  HasDuplicateMethods<typeof DESKTOP_RPC_METHODS> extends false ? true : false
>;

const DESKTOP_RPC_METHOD_SET: ReadonlySet<string> = new Set<string>(DESKTOP_RPC_METHODS);

/** 运行期校验给定名称是否为已注册的合法 Desktop RPC 方法（防原型链属性误匹配） */
export function isDesktopRpcMethod(method: unknown): method is DesktopRpcMethod {
  return typeof method === "string" && DESKTOP_RPC_METHOD_SET.has(method);
}
