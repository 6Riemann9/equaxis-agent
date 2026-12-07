import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  analyzeTsxIconButtons,
  checkA11yIconButtons,
  DEFAULT_PENDING_PARALLEL_FILES
} from "../scripts/check-a11y-icon-buttons.mjs";

const repoRoot = path.resolve(import.meta.dirname, "..");
const scriptPath = path.join(repoRoot, "scripts", "check-a11y-icon-buttons.mjs");

test("analyzeTsxIconButtons 准确检出缺 aria-label 的纯图标按钮并放行合规按钮", () => {
  const sampleTsx = `
    import React from "react";
    import { X, Plus, RefreshCw } from "lucide-react";

    // 注释里的 <button><X /></button> 不应误报
    const fakeSnippet = "<button><Plus /></button>";

    export function Demo({ isZh, busy, icon }: { isZh: boolean; busy: boolean; icon: React.ReactNode }) {
      return (
        <div>
          {/* 违规 1：仅 Lucide 图标且只有 title */}
          <button type="button" title={isZh ? "关闭" : "Close"} onClick={() => {}}>
            <X className="h-4 w-4" />
          </button>

          {/* 违规 2：仅内联 SVG */}
          <button type="button" onClick={() => {}}>
            <svg viewBox="0 0 24 24"><path d="M0 0h24v24H0z" /></svg>
          </button>

          {/* 违规 3：条件图标且无文本 */}
          <button type="button" onClick={() => {}}>
            {busy ? <RefreshCw /> : <Plus />}
          </button>

          {/* 违规 4：图标属性变量 */}
          <button type="button">{icon}</button>

          {/* 违规 5：空 aria-label */}
          <button type="button" aria-label="" onClick={() => {}}>
            <X />
          </button>

          {/* 违规 6：aria-hidden 纯符号 */}
          <button type="button" onClick={() => {}}>
            <span aria-hidden="true">×</span>
          </button>

          {/* 合规 1：具有 aria-label */}
          <button type="button" aria-label={isZh ? "关闭弹窗" : "Close modal"} onClick={() => {}}>
            <X className="h-4 w-4" />
          </button>

          {/* 合规 2：具有 aria-labelledby */}
          <button type="button" aria-labelledby="custom-label" onClick={() => {}}>
            <Plus />
          </button>

          {/* 合规 3：包含可见文本标签 */}
          <button type="button" onClick={() => {}}>
            <Plus className="h-3.5 w-3.5" />
            <span>{isZh ? "新建项目" : "New Project"}</span>
          </button>

          {/* 合规 4：纯文本按钮 */}
          <button type="button" onClick={() => {}}>
            Save
          </button>

          {/* 合规 5：sr-only 无障碍文本 */}
          <button type="button" onClick={() => {}}>
            <span className="sr-only">Close dialog</span>
            <X aria-hidden="true" />
          </button>
        </div>
      );
    }
  `;

  const result = analyzeTsxIconButtons(sampleTsx, "demo.tsx");
  assert.equal(result.totalButtons, 11);
  assert.equal(result.violations.length, 6);
  assert.equal(result.violations[0].titleHint, 'isZh ? "关闭" : "Close"');
});

test("checkA11yIconButtons 在隔离目录中验证阻断、--allow-pending-files 与全清零", (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-a11y-gate-"));
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));

  const compDir = path.join(tempDir, "desktop", "src", "renderer", "components");
  fs.mkdirSync(compDir, { recursive: true });

  const badFile = path.join(compDir, "BadPanel.tsx");
  const goodFile = path.join(compDir, "GoodPanel.tsx");
  fs.writeFileSync(
    badFile,
    `export const Bad = () => <button type="button"><svg /></button>;\n`,
    "utf8"
  );
  fs.writeFileSync(
    goodFile,
    `export const Good = () => <button type="button" aria-label="Close"><svg /></button>;\n`,
    "utf8"
  );

  // 未豁免时必须阻断失败
  const strictReport = checkA11yIconButtons({ repoRoot: tempDir });
  assert.equal(strictReport.ok, false);
  assert.equal(strictReport.violationCount, 1);
  assert.equal(strictReport.violations[0].file, "desktop/src/renderer/components/BadPanel.tsx");

  // 指定 --allow-pending-files 后允许退出码 0，同时保留待收口计数
  const pendingOut = execFileSync(
    process.execPath,
    [
      scriptPath,
      "--root",
      tempDir,
      "--json",
      "--allow-pending-files",
      "desktop/src/renderer/components/BadPanel.tsx"
    ],
    { cwd: repoRoot, encoding: "utf8" }
  );
  const pendingParsed = JSON.parse(pendingOut);
  assert.equal(pendingParsed.ok, true);
  assert.equal(pendingParsed.strictOk, false);
  assert.equal(pendingParsed.pendingViolationCount, 1);

  // 补齐 aria-label 后全仓严格通过
  fs.writeFileSync(
    badFile,
    `export const Bad = () => <button type="button" aria-label="Menu"><svg /></button>;\n`,
    "utf8"
  );
  const cleanOut = execFileSync(
    process.execPath,
    [scriptPath, "--root", tempDir, "--json"],
    { cwd: repoRoot, encoding: "utf8" }
  );
  const cleanParsed = JSON.parse(cleanOut);
  assert.equal(cleanParsed.ok, true);
  assert.equal(cleanParsed.strictOk, true);
  assert.equal(cleanParsed.violationCount, 0);
});

test("仓库内非并行独占冲突区组件已清零纯图标按钮 aria-label 缺失", () => {
  const report = checkA11yIconButtons({
    repoRoot,
    allowPendingFiles: DEFAULT_PENDING_PARALLEL_FILES
  });
  assert.equal(
    report.ok,
    true,
    `非豁免文件仍存在缺少 aria-label 的纯图标按钮：\n${report.violations
      .map((v) => `${v.file}:${v.line} ${v.snippet}`)
      .join("\n")}`
  );
});
