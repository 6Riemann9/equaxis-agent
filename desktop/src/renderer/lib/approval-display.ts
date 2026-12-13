import type { ApprovalDecision, ToolApprovalRecord } from "@shared/protocol";
import {
  isSameCommandOrSummary,
  normalizeCommandText,
  parseApprovalNoticeText
} from "@shared/approval-notice";
import { createTranslator, type Locale } from "./i18n";

/** 判断审批条目是否为非安全授权类的 ask_user 交互提问 */
export function isAskUserApprovalItem(
  item?: { interactionKind?: string; toolName?: string } | null
): boolean {
  return Boolean(item && (item.interactionKind === "ask_user" || item.toolName === "ask_user"));
}

const ZH_INNER_REASON_MAP: ReadonlyArray<readonly [string, string]> = [
  ["command not in the safe allowlist", "不在安全命令白名单中"],
  ["allowlisted dev command", "白名单开发命令"],
  ["read-only or low-risk command", "只读或低风险命令"],
  ["read-only version probe", "只读版本探测"],
  ["recursive deletion", "递归删除操作"],
  ["destructive git operation", "破坏性 Git 操作"],
  ["disk modification", "磁盘修改操作"],
  ["system shutdown", "系统关机或重启"],
  ["process termination", "终止进程操作"],
  ["registry modification", "修改系统注册表"],
  ["execution policy modification", "修改脚本执行策略"],
  ["privilege escalation", "提权操作"],
  ["unsafe permissions", "不安全权限变更"],
  ["remote script execution", "远程脚本执行"],
  ["encoded shell command", "编码混淆 Shell 命令"],
  ["dynamic shell evaluation", "动态脚本求值执行"],
  ["dependency mutation", "依赖包安装或变更"],
  ["repository mutation", "仓库提交或远端变更"],
  ["repository index mutation", "仓库暂存区变更"],
  ["infrastructure command", "基础设施变更命令"],
  ["registry mutation", "注册表变更"],
  ["process launch", "启动外部进程"],
  ["shell file mutation", "Shell 文件写入变更"],
  ["file deletion", "文件删除操作"],
  ["external edit denied by policy", "策略禁止修改工作区外文件"],
  ["external write requires review", "修改工作区外文件需人工审批"],
  ["write outside workspace", "写入工作区外路径"],
  ["workspace file mutation", "工作区文件修改"],
  ["possible raw secret in tool arguments", "工具参数疑似包含明文凭据"],
  ["unregistered tool requires explicit policy", "未注册工具需要显式策略"],
  ["external network request", "外部网络请求"],
  ["interactive browser control", "交互式浏览器控制"],
  ["external protocol adapter process", "外部协议适配器进程"],
  ["durable file memory mutation", "持久化记忆写入"],
  ["approval required", "需要审批"],
  ["blocked by sandbox policy", "已被沙箱策略阻断"],
  ["requires explicit confirmation", "需要显式确认"],
  ["approved by user", "已由用户批准"],
  ["approved for this session", "已批准在本会话放行"],
  ["denied by user", "已由用户拒绝"],
  ["approve once, allow matching calls for this session, or switch to accept edits / auto mode.", "可仅批准这一次，或在本会话内允许同类操作。如需自动处理，可在权限设置中调整。"],
  ["approve once, allow this directory for this session, or add the path to reliability.approval.externaleditroots.", "可以仅批准一次，或仅在本会话内允许访问该目录。也可在 reliability.approval.externalEditRoots 中配置允许的路径。"],
  ["approve once, allow for this session, or change this connector policy in settings -> connectors.", "可批准一次、在本会话内允许，或在设置的连接器页面调整策略。"],
  ["approval timed out", "审批已超时"],
  ["approval cancelled", "审批已取消"]
];

const ZH_INNER_EXACT_LOOKUP = new Map<string, string>(ZH_INNER_REASON_MAP);

function translateInnerReasonZh(rawInner: string): string {
  const trimmed = rawInner.trim();
  if (!trimmed) return "";
  const exact = ZH_INNER_EXACT_LOOKUP.get(trimmed.toLowerCase());
  if (exact) return exact;

  const protectedMatch = /^protected path matched:\s*(.+)$/i.exec(trimmed);
  if (protectedMatch) return `命中受保护路径：${protectedMatch[1].trim()}`;

  const shellWriteProtected =
    /^shell write targets protected path:\s*(.+?)\s*\(explicit write blocked\)$/i.exec(trimmed);
  if (shellWriteProtected) {
    return `Shell 写入命中受保护路径：${shellWriteProtected[1].trim()}（已阻止显式写入）`;
  }

  const inlineProtected =
    /^inline (\S+) references protected path \(([^)]+)\) in suspected read\/inspect operation; approval required$/i.exec(
      trimmed
    );
  if (inlineProtected) {
    return `内联 ${inlineProtected[1]} 脚本引用了受保护路径（${inlineProtected[2]}），需审批确认`;
  }

  const unregShell =
    /^unregistered shell tool "([^"]+)" requires explicit approval \(fail-closed\)$/i.exec(
      trimmed
    );
  if (unregShell) {
    return `未注册 Shell 工具「${unregShell[1]}」需要显式审批`;
  }

  const syntaxErr = /^malformed shell syntax \(([^)]+)\):\s*(.+)$/i.exec(trimmed);
  if (syntaxErr) {
    return `Shell 语法解析失败（${syntaxErr[1]}）：${syntaxErr[2]}`;
  }

  return trimmed;
}

/**
 * 将策略引擎与审批流程产生的英文审批原因映射为双语展示文案（保留英文底层字段不改）。
 */
export function localizeApprovalReason(
  rawReason: string | undefined,
  locale: Locale
): string {
  const trimmed = String(rawReason ?? "").trim();
  if (!trimmed) return "";
  if (locale !== "zh") return trimmed;

  const nonAllowlisted =
    /^Approval required for non-allowlisted ([a-z0-9_:-]+) in (Default|Accept Edits|Auto|Plan) mode:\s*(.+)$/i.exec(
      trimmed
    );
  if (nonAllowlisted) {
    return `${nonAllowlisted[2]} 模式下非白名单 ${nonAllowlisted[1]} 操作需审批：${translateInnerReasonZh(nonAllowlisted[3])}`;
  }

  const modeApproval =
    /^Approval required in (Default|Accept Edits|Auto|Plan) mode:\s*(.+)$/i.exec(trimmed);
  if (modeApproval) {
    return `${modeApproval[1]} 模式下需要审批：${translateInnerReasonZh(modeApproval[2])}`;
  }

  const autoHighRisk = /^High-risk boundary in (Auto) mode:\s*(.+)$/i.exec(trimmed);
  if (autoHighRisk) {
    return `${autoHighRisk[1]} 模式下触及高风险边界：${translateInnerReasonZh(autoHighRisk[2])}`;
  }

  const planBlocked =
    /^Plan Mode is strictly read-only:\s*"?([^"]+)"?\s*write\/mutation is blocked$/i.exec(
      trimmed
    );
  if (planBlocked) {
    return `Plan Mode 为严格只读模式：已阻断「${planBlocked[1]}」写入或变更操作`;
  }

  const planShellBlocked =
    /^Plan Mode read-only guard blocked non-read-only ([a-z0-9_:-]+) command(?:\s*\((.+)\))?$/i.exec(
      trimmed
    );
  if (planShellBlocked) {
    const detail = planShellBlocked[2]
      ? `：${translateInnerReasonZh(planShellBlocked[2])}`
      : "";
    return `Plan Mode 只读护栏已阻断非只读 ${planShellBlocked[1]} 命令${detail}`;
  }

  const dontAskRejected = /^Don't Ask mode rejected interactive-approval operation:\s*(.+)$/i.exec(
    trimmed
  );
  if (dontAskRejected) {
    return `Don't Ask 模式已自动拒绝需审批操作：${translateInnerReasonZh(dontAskRejected[1])}`;
  }

  const blockedMode = /^Blocked interactive approval in (\S+) mode$/i.exec(trimmed);
  if (blockedMode) {
    return `在 ${blockedMode[1]} 模式下已拦截交互审批`;
  }

  const blockedAcpMode = /^Blocked ACP permission request in (\S+) mode$/i.exec(trimmed);
  if (blockedAcpMode) {
    return `在 ${blockedAcpMode[1]} 模式下已拦截 ACP 权限请求`;
  }

  const connectorPolicy =
    /^Connector "([^"]+)" policy (blocked tool|requires approval|allowed tool)(?:\s*\(([^)]+)\))?(?::\s*(.+))?$/i.exec(
      trimmed
    );
  if (connectorPolicy) {
    const actionZh =
      connectorPolicy[2].toLowerCase() === "blocked tool"
        ? "已阻断该工具"
        : connectorPolicy[2].toLowerCase() === "allowed tool"
          ? "已放行该工具"
          : "要求人工审批";
    const rulePart = connectorPolicy[3] ? `（${connectorPolicy[3]}）` : "";
    const detailPart = connectorPolicy[4]
      ? `：${translateInnerReasonZh(connectorPolicy[4])}`
      : "";
    return `连接器「${connectorPolicy[1]}」策略${actionZh}${rulePart}${detailPart}`;
  }

  return translateInnerReasonZh(trimmed);
}

/** 格式化工具或审批条的风险等级标签 */
export function formatApprovalRiskText(
  risk: string | undefined,
  locale: Locale
): string {
  const t = createTranslator(locale);
  const normalized = String(risk ?? "high").toLowerCase();
  switch (normalized) {
    case "blocked":
      return t("ccs.approvals.blocked");
    case "low":
      return t("ccs.approvals.low");
    case "medium":
      return t("ccs.approvals.medium");
    default:
      return t("ccs.approvals.high");
  }
}

/** 格式化挂靠在工具卡片上的审批决议状态标签 */
export function formatApprovalStatusText(
  status: ToolApprovalRecord["status"],
  decision: ApprovalDecision | undefined,
  locale: Locale
): string {
  const t = createTranslator(locale);
  if (status === "approved") {
    return decision === "approve_session"
      ? t("ccs.approvals.approvedSession")
      : t("ccs.approvals.approved");
  }
  if (status === "denied") return t("ccs.approvals.denied");
  if (status === "timeout") return t("ccs.approvals.timeout");
  if (status === "cancelled") return t("ccs.approvals.cancelled");
  return t("ccs.approvals.pending");
}

/** 判断审批块是否仍需展示独立命令摘要（若与工具参数摘要或原因重复则隐藏以去重） */
export function shouldShowApprovalSummary(
  approvalSummary?: string,
  toolArgsSummary?: string,
  localizedReason?: string
): boolean {
  const cleanSummary = normalizeCommandText(approvalSummary);
  if (!cleanSummary) return false;
  if (toolArgsSummary && isSameCommandOrSummary(cleanSummary, toolArgsSummary)) {
    return false;
  }
  if (localizedReason && isSameCommandOrSummary(cleanSummary, localizedReason)) {
    return false;
  }
  return true;
}

/** 剥离系统文本块内相邻重复的命令行，避免同一命令被渲染两行 */
function deduplicateAdjacentCommandLines(lines: readonly string[]): string[] {
  const out: string[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) {
      if (out.length > 0 && out[out.length - 1] !== "") out.push("");
      continue;
    }
    const prevNonEmpty = [...out].reverse().find((item) => item.trim().length > 0);
    if (prevNonEmpty && isSameCommandOrSummary(trimmed, prevNonEmpty)) {
      continue;
    }
    out.push(line);
  }
  while (out.length > 0 && out[out.length - 1] === "") out.pop();
  return out;
}

/**
 * 将对话流中保留的系统级审批提示（如未挂靠到具体工具卡片时）格式化为双语 i18n 文案并消除重复命令行。
 */
export function formatApprovalSystemNoticeText(
  rawText: string,
  locale: Locale
): string {
  const text = String(rawText ?? "").trim();
  if (!text) return rawText;

  const t = createTranslator(locale);
  if (text.includes("[MODEL_AUTH_REJECTED]")) return t("sx.live.trouble");
  if (text.includes("[MODEL_AUTH_MISSING]")) return t("sx.live.missing");
  const parsed = parseApprovalNoticeText(text);
  if (!parsed) {
    // 仅对包含多行审批前缀的聚合文本做命令行去重，避免误改普通输出/日志消息
    if (/(?:Low|Medium|High)-risk:|Approval requested|Sandbox escalation requested/i.test(text)) {
      const lines = deduplicateAdjacentCommandLines(text.split(/\r?\n/));
      return lines
        .map((line) => {
          const singleParsed = parseApprovalNoticeText(line);
          return singleParsed ? formatApprovalSystemNoticeText(line, locale) : line;
        })
        .join("\n");
    }
    return rawText;
  }

  if (parsed.kind === "risk_notice") {
    const riskText = formatApprovalRiskText(parsed.risk, locale);
    const reasonText = parsed.reason ? localizeApprovalReason(parsed.reason, locale) : "";
    const sep = locale === "zh" ? "：" : ": ";
    const header = reasonText ? `${riskText}${sep}${reasonText}` : riskText;
    if (!parsed.summary || isSameCommandOrSummary(parsed.summary, reasonText)) {
      return header;
    }
    const summaryLines = deduplicateAdjacentCommandLines(parsed.summary.split(/\r?\n/));
    const filteredSummary = summaryLines
      .map((line) => {
        const lineParsed = parseApprovalNoticeText(line);
        if (lineParsed?.kind === "approval_requested" && lineParsed.summary) {
          const prevNonEmpty = summaryLines.find((item) => item.trim() && item !== line);
          if (prevNonEmpty && isSameCommandOrSummary(lineParsed.summary, prevNonEmpty)) {
            return "";
          }
          return formatApprovalSystemNoticeText(line, locale);
        }
        return line;
      })
      .filter((line, idx, arr) => line.trim().length > 0 || (idx > 0 && arr[idx - 1].trim().length > 0))
      .join("\n")
      .trim();
    return filteredSummary ? `${header}\n${filteredSummary}` : header;
  }

  if (parsed.kind === "approval_requested") {
    const label = parsed.toolName
      ? t("ccs.approvals.requestedFor", { tool: parsed.toolName })
      : t("ccs.approvals.requested");
    const sep = locale === "zh" ? "：" : ": ";
    return parsed.summary ? `${label}${sep}${parsed.summary}` : label;
  }

  if (parsed.kind === "escalation_requested") {
    return parsed.summary
      ? t("ccs.approvals.escalationPrompt", { summary: parsed.summary })
      : t("ccs.approvals.escalationRequested");
  }

  if (parsed.kind === "blocked_mode") {
    return t("ccs.approvals.blockedInMode", {
      mode: parsed.mode ?? "default",
      summary: parsed.summary ?? ""
    });
  }

  if (parsed.kind === "blocked_acp_mode") {
    return t("ccs.approvals.blockedAcpInMode", {
      mode: parsed.mode ?? "default",
      summary: parsed.summary ?? ""
    });
  }

  if (parsed.kind === "harness_blocked") {
    return t("ccs.approvals.harnessBlocked", {
      tool: parsed.toolName ?? "tool",
      reason: localizeApprovalReason(parsed.reason, locale)
    });
  }

  return rawText;
}
