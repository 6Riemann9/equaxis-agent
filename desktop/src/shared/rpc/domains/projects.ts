import type {
  ProjectConfigData,
  ProjectConfigPatch,
  RegisteredProjectItem
} from "../../protocol.js";

/** 项目注册表与项目级配置领域 RPC 方法列表 */
export const PROJECTS_RPC_METHODS = [
  "projectsList",
  "projectsAdd",
  "projectsUpdate",
  "projectsRemove",
  "projectConfigGet",
  "projectConfigUpdate"
] as const;

/** 项目管理领域 RPC 参数与返回类型契约 */
export interface ProjectsRpcSchema {
  projectsList: {
    params: void;
    result: RegisteredProjectItem[];
  };
  projectsAdd: {
    params?: {
      path?: string;
      name?: string;
      createIfMissing?: boolean;
    };
    result: {
      project: RegisteredProjectItem | null;
      projects: RegisteredProjectItem[];
      canceled?: boolean;
    };
  };
  projectsUpdate: {
    params: {
      projectPath: string;
      name?: string;
      pinned?: boolean;
    };
    result: RegisteredProjectItem[];
  };
  projectsRemove: {
    params: {
      projectPath?: string;
      projectPaths?: string[];
      pruneMissing?: boolean;
    };
    result: RegisteredProjectItem[];
  };
  projectConfigGet: {
    params: { projectPath: string };
    result: ProjectConfigData;
  };
  projectConfigUpdate: {
    params: {
      projectPath: string;
      patch: ProjectConfigPatch;
    };
    result: ProjectConfigData;
  };
}
