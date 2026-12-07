/**
 * 伪终端（PTY）创建与流式事件协议类型。
 */

export interface PtySpawnResult {
  id: string;
  shell: string;
  cwd: string;
  cols: number;
  rows: number;
}

export interface PtyDataEvent {
  id: string;
  dataBase64: string;
}

export interface PtyExitEvent {
  id: string;
  code: number | null;
}
