import type { AgentToolResult, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { createExtensionRuntimeServices } from "../../src/extension-runtime-services.mjs";
import { createLazyService } from "../../src/lazy-lifecycle.mjs";

/**
 * Equaxis M33 受控本机整理与桌面感知惰性扩展：
 * - `file_organizer`：非 Git 目录可恢复事务整理（`plan` 预览 -> `apply` 写 `undo-log.jsonl` -> `undo` 校验 sha256/冲突报告）；
 * - `desktop_sense`：剪贴板读取与限定窗口截屏（默认一律 `ask` 强审批，严禁远程/无头继承 `zen`，绝不静默留盘）。
 */
export default function desktopSenseExtension(pi: ExtensionAPI): void {
  const services = createExtensionRuntimeServices({
    cwd: process.cwd(),
    extensionId: "desktop-sense",
    pi
  });

  const organizerService = createLazyService({
    name: "personal-file-organizer",
    owner: pi,
    load: async () => await import("../../src/personal/file-organizer.mjs")
  });

  const senseService = createLazyService({
    name: "personal-desktop-sense",
    owner: pi,
    load: async () => await import("../../src/personal/desktop-sense.mjs")
  });

  pi.registerTool({
    name: "file_organizer",
    label: "File Organizer",
    defaultActive: false,
    description:
      "Plan, apply, or undo recoverable local folder organization (writes sha256 undo-log.jsonl; undo never overwrites modified or newly colliding files).",
    parameters: Type.Object({
      action: Type.Union([Type.Literal("plan"), Type.Literal("apply"), Type.Literal("undo")]),
      rootDir: Type.Optional(Type.String({ maxLength: 512 })),
      strategy: Type.Optional(Type.Union([Type.Literal("by_category"), Type.Literal("by_date"), Type.Literal("custom")])),
      autoRenameConflicts: Type.Optional(Type.Boolean()),
      txId: Type.Optional(Type.String({ maxLength: 128 }))
    }),
    async execute(_toolCallId, params, signal, _onUpdate, ctx): Promise<AgentToolResult<Record<string, unknown>>> {
      signal?.throwIfAborted();
      const mod = await organizerService.ensure();
      let details: Record<string, unknown>;
      if (params.action === "plan") {
        details = mod.planFileOrganization(params.rootDir ?? process.cwd(), {
          strategy: params.strategy ?? "by_category",
          autoRenameConflicts: Boolean(params.autoRenameConflicts)
        });
      } else if (params.action === "apply") {
        const plan = mod.planFileOrganization(params.rootDir ?? process.cwd(), {
          strategy: params.strategy ?? "by_category",
          autoRenameConflicts: Boolean(params.autoRenameConflicts)
        });
        details = mod.applyFileOrganization(plan);
      } else {
        details = mod.undoFileOrganization({ txId: params.txId ?? "" });
      }
      services.trace.record(ctx ?? ({} as ExtensionContext), "personal_file_organizer", {
        action: params.action
      });
      return { content: [{ type: "text", text: JSON.stringify(details, null, 2) }], details };
    }
  });

  pi.registerTool({
    name: "desktop_sense",
    label: "Desktop Sense",
    defaultActive: false,
    description:
      "Opt-in local desktop sensing (clipboard_read or scoped window_screenshot). Always requires explicit approval, blocks remote/headless zen inheritance, redacts secrets, and never persists screenshots silently.",
    parameters: Type.Object({
      action: Type.Union([Type.Literal("clipboard_read"), Type.Literal("window_screenshot")]),
      explicitApproval: Type.Optional(Type.Boolean()),
      windowTitle: Type.Optional(Type.String({ maxLength: 160 })),
      bounds: Type.Optional(
        Type.Object({
          x: Type.Optional(Type.Number()),
          y: Type.Optional(Type.Number()),
          width: Type.Number({ minimum: 1 }),
          height: Type.Number({ minimum: 1 })
        })
      )
    }),
    async execute(_toolCallId, params, signal, _onUpdate, ctx): Promise<AgentToolResult<Record<string, unknown>>> {
      signal?.throwIfAborted();
      const mod = await senseService.ensure();
      const approved = Boolean(params.explicitApproval);
      const details =
        params.action === "clipboard_read"
          ? mod.readLocalClipboard({ explicitApproval: approved })
          : await mod.captureScopedWindowScreenshot({
              explicitApproval: approved,
              windowTitle: params.windowTitle,
              bounds: params.bounds
            });
      services.trace.record(ctx ?? ({} as ExtensionContext), "personal_desktop_sense", {
        action: params.action,
        ok: Boolean(details.ok)
      });
      return { content: [{ type: "text", text: JSON.stringify(details, null, 2) }], details };
    }
  });
}
