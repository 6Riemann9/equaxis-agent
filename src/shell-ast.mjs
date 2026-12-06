/**
 * 零原生依赖的 Bash / PowerShell 递归下降 AST 解析器与语义策略提取引擎（薄导出壳）。
 *
 * 子模块职责划分：
 * - `src/shell-ast/constants.mjs`：方言关键字常量与 PowerShell 反混淆辅助
 * - `src/shell-ast/substitutions.mjs`：命令替换、进程替换与 HereDoc 扫描
 * - `src/shell-ast/lexer.mjs`：词素、引号、参数展开与注释词法分析
 * - `src/shell-ast/parser.mjs`：递归下降语法树构造与主命令行提取
 * - `src/shell-ast/write-targets.mjs`：命令写目标与变量展开追踪
 * - `src/shell-ast/powershell-eval.mjs`：PowerShell 动态求值与编码载荷解码
 * - `src/shell-ast/bash-eval.mjs`：统一 AST 语义分析与嵌套脚本递归提取
 * - `src/shell-ast/signatures.mjs`：会话级审批规则命令签名提取
 */

export {
  deobfuscatePowerShellText,
  isPowerShellEncodedFlag,
  normalizeCommandBasename
} from "./shell-ast/constants.mjs";
export {
  extractLeadingCommandFromAst,
  parseShellAst
} from "./shell-ast/parser.mjs";
export { analyzeShellAst } from "./shell-ast/bash-eval.mjs";
export { extractCommandApprovalSignature } from "./shell-ast/signatures.mjs";
