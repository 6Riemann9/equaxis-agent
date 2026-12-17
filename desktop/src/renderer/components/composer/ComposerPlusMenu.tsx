import React, { useEffect, useRef, useState } from "react";
import {
  Blocks,
  ChevronRight,
  Folder,
  FolderOpen,
  Paperclip,
  Plug,
  Plus
} from "lucide-react";
import type {
  ConnectorPolicyMap,
  McpConfigData,
  ToolPolicyDecision
} from "@shared/protocol";
import { formatShortcutForDisplay } from "@shared/shortcuts";
import { getDesktopClient } from "../../lib/client";
import { selectByLocale, useT } from "../../lib/i18n";
import { useMenuNavigation } from "../../lib/useMenuNavigation";
import { isImeComposingKeyEvent } from "../../lib/useImeSafeEnter";
import { useDesktopStore } from "../../store/useDesktopStore";

const BUILTIN_CONNECTOR_ITEMS = [
  { id: "builtin:web-search", labelZh: "网页搜索", labelEn: "Web search", defaultAllowed: true },
  { id: "builtin:web-fetch", labelZh: "网页抓取", labelEn: "Web fetch", defaultAllowed: true },
  { id: "builtin:shell", labelZh: "Shell 命令", labelEn: "Shell / Bash", defaultAllowed: true },
  { id: "memory-mcp", labelZh: "记忆与知识图谱", labelEn: "Memory & Wiki", defaultAllowed: true },
  { id: "browser", labelZh: "托管 / CDP 浏览器", labelEn: "Managed Browser", defaultAllowed: true },
  { id: "web-crawler", labelZh: "SSRF 防护爬虫", labelEn: "Web crawler", defaultAllowed: true }
] as const;

export interface ComposerPlusButtonProps {
  isOpen: boolean;
  onToggle: () => void;
}

/** 左侧 [+] 触发按钮（置于输入卡片内部，避免裁切关联弹层） */
export const ComposerPlusButton: React.FC<ComposerPlusButtonProps> = ({ isOpen, onToggle }) => {
  const locale = useDesktopStore((s) => s.locale);
  const t = useT(locale);
  return (
    <button
      type="button"
      data-testid="composer-plus-btn"
      onClick={onToggle}
      aria-label={t("a11y.composerPlusMenu")}
      title={t("a11y.composerPlusMenu")}
      aria-expanded={isOpen}
      aria-haspopup="dialog"
      className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-lg transition-colors ${
        isOpen
          ? "bg-[var(--bg-active)] text-[var(--text-primary)]"
          : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
      }`}
    >
      <Plus className="h-4 w-4" />
    </button>
  );
};

export interface ComposerPlusMenuProps {
  isOpen: boolean;
  sessionId?: string | null;
  onClose: () => void;
  onPickFiles: () => void;
  onAddFolderPath: (rawPath: string, targetSessionId?: string | null) => void;
  onTriggerSlash: () => void;
  onToggle?: () => void;
}

/** 左侧 [+] 多功能菜单弹层（渲染在 overflow-hidden 输入卡片外部，确保主菜单与 Connectors 二级菜单完整可见） */
export const ComposerPlusMenu: React.FC<ComposerPlusMenuProps> = ({
  isOpen,
  sessionId,
  onClose,
  onPickFiles,
  onAddFolderPath,
  onTriggerSlash
}) => {
  const locale = useDesktopStore((s) => s.locale);
  const cwd = useDesktopStore((s) => s.cwd);
  const recentWorkspaces = useDesktopStore((s) => s.recentWorkspaces);
  const openSettingsAt = useDesktopStore((s) => s.openSettingsAt);
  const t = useT(locale);
  const sessionIdRef = useRef(sessionId);
  sessionIdRef.current = sessionId;

  const menuRef = useRef<HTMLDivElement>(null);
  const connectorButtonRef = useRef<HTMLButtonElement>(null);
  const connectorPanelRef = useRef<HTMLDivElement>(null);
  const connectorPanelId = React.useId();
  const focusConnectorOnOpen = useRef(false);
  useMenuNavigation(menuRef, isOpen, onClose);

  const connectorsOpenTimerRef = useRef<number | null>(null);
  const connectorsCloseTimerRef = useRef<number | null>(null);

  const [connectorsSubmenuOpen, setConnectorsSubmenuOpen] = useState(false);
  const [folderInputOpen, setFolderInputOpen] = useState(false);
  const folderInputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (folderInputOpen) folderInputRef.current?.focus();
  }, [folderInputOpen]);
  const [folderPathDraft, setFolderPathDraft] = useState("");

  const [mcpConfig, setMcpConfig] = useState<McpConfigData | null>(null);
  const [connectorPolicies, setConnectorPolicies] = useState<ConnectorPolicyMap>({});
  const [loadingConnectors, setLoadingConnectors] = useState(false);
  const [savingConnectorKey, setSavingConnectorKey] = useState<string | null>(null);

  const clearConnectorsTimers = () => {
    if (connectorsOpenTimerRef.current !== null) {
      window.clearTimeout(connectorsOpenTimerRef.current);
      connectorsOpenTimerRef.current = null;
    }
    if (connectorsCloseTimerRef.current !== null) {
      window.clearTimeout(connectorsCloseTimerRef.current);
      connectorsCloseTimerRef.current = null;
    }
  };

  const handleConnectorsMouseEnter = (event: React.PointerEvent) => {
    if (event.pointerType === "touch") return;
    clearConnectorsTimers();
    if (!folderInputOpen && !connectorsSubmenuOpen) {
      connectorsOpenTimerRef.current = window.setTimeout(() => {
        connectorsOpenTimerRef.current = null;
        setConnectorsSubmenuOpen(true);
      }, 70);
    }
  };

  const handleConnectorsMouseLeave = (event: React.PointerEvent) => {
    if (event.pointerType === "touch") return;
    clearConnectorsTimers();
    connectorsCloseTimerRef.current = window.setTimeout(() => {
      connectorsCloseTimerRef.current = null;
      if (!connectorPanelRef.current?.contains(document.activeElement)) setConnectorsSubmenuOpen(false);
    }, 120);
  };

  const focusFirstConnector = () => {
    connectorPanelRef.current?.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus();
  };

  useEffect(() => {
    if (connectorsSubmenuOpen && focusConnectorOnOpen.current) {
      focusConnectorOnOpen.current = false;
      focusFirstConnector();
    }
  }, [connectorsSubmenuOpen]);

  useEffect(() => {
    if (!isOpen) {
      focusConnectorOnOpen.current = false;
      clearConnectorsTimers();
      setConnectorsSubmenuOpen(false);
      setFolderInputOpen(false);
    }
  }, [isOpen]);

  useEffect(() => () => clearConnectorsTimers(), []);

  useEffect(() => {
    if (!isOpen || !connectorsSubmenuOpen) return;
    let cancelled = false;
    setLoadingConnectors(true);
    const client = getDesktopClient();
    Promise.allSettled([
      cwd ? client.mcpServersGet({ cwd }) : Promise.resolve(null),
      client.connectorPoliciesGet()
    ])
      .then(([mcpRes, policyRes]) => {
        if (cancelled) return;
        if (mcpRes.status === "fulfilled") {
          setMcpConfig(mcpRes.value);
        }
        if (policyRes.status === "fulfilled" && policyRes.value) {
          setConnectorPolicies(policyRes.value);
        }
      })
      .finally(() => {
        if (!cancelled) setLoadingConnectors(false);
      });
    return () => {
      cancelled = true;
    };
  }, [isOpen, connectorsSubmenuOpen, cwd]);

  const submitFolderPath = (rawPath: string, targetSessionId?: string | null) => {
    if (!rawPath.trim()) return;
    onAddFolderPath(rawPath, targetSessionId);
    setFolderPathDraft("");
    setFolderInputOpen(false);
    const currentSessionId =
      sessionIdRef.current !== undefined
        ? sessionIdRef.current
        : useDesktopStore.getState().activeSessionId;
    if (targetSessionId === undefined || targetSessionId === currentSessionId) {
      onClose();
    }
  };

  const handleAddFolderAction = async () => {
    const originSessionId =
      sessionIdRef.current !== undefined
        ? sessionIdRef.current
        : useDesktopStore.getState().activeSessionId;
    try {
      const picked = await getDesktopClient().pickDirectory();
      if (picked) {
        submitFolderPath(picked, originSessionId);
        return;
      }
    } catch {
      // catch-ok: 忽略目录选择器取消或异常，回退为内联路径输入
    }
    const currentSessionId =
      sessionIdRef.current !== undefined
        ? sessionIdRef.current
        : useDesktopStore.getState().activeSessionId;
    if (originSessionId !== currentSessionId) return;
    clearConnectorsTimers();
    setConnectorsSubmenuOpen(false);
    setFolderInputOpen(true);
    setFolderPathDraft((prev) => prev || cwd || "");
  };

  const toggleMcpServer = async (serverName: string) => {
    if (!mcpConfig || savingConnectorKey) return;
    const nextServers = mcpConfig.servers.map((srv) =>
      srv.name === serverName ? { ...srv, enabled: !srv.enabled } : srv
    );
    const prevConfig = mcpConfig;
    setMcpConfig({ ...mcpConfig, servers: nextServers });
    setSavingConnectorKey(`mcp:${serverName}`);
    try {
      const saved = await getDesktopClient().mcpServersSave({ cwd, servers: nextServers });
      setMcpConfig(saved);
    } catch {
      setMcpConfig(prevConfig);
    } finally {
      setSavingConnectorKey(null);
    }
  };

  const toggleBuiltinConnector = async (connectorId: string) => {
    if (savingConnectorKey) return;
    const current = connectorPolicies[connectorId];
    const currentlyBlocked = current === "block";
    const nextPolicies: ConnectorPolicyMap = { ...connectorPolicies };
    if (connectorId.startsWith("builtin:")) {
      if (currentlyBlocked) {
        delete nextPolicies[connectorId];
      } else {
        nextPolicies[connectorId] = "block" satisfies ToolPolicyDecision;
      }
    } else {
      nextPolicies[connectorId] = currentlyBlocked ? "allow" : "block";
    }
    const prev = connectorPolicies;
    setConnectorPolicies(nextPolicies);
    setSavingConnectorKey(connectorId);
    try {
      const saved = await getDesktopClient().connectorPoliciesSet({ policies: nextPolicies });
      setConnectorPolicies(saved ?? nextPolicies);
    } catch {
      setConnectorPolicies(prev);
    } finally {
      setSavingConnectorKey(null);
    }
  };

  if (!isOpen) return null;

  return (
        <div
          data-testid="composer-plus-menu"
          ref={menuRef}
          role="dialog"
          aria-label={t("a11y.composerPlusMenu")}
          onBlurCapture={(e) => {
            if (e.relatedTarget instanceof HTMLElement && !e.currentTarget.contains(e.relatedTarget) &&
                !e.relatedTarget.closest('[data-testid="composer-plus-btn"]')) onClose();
          }}
          onKeyDownCapture={(e) => {
            if (isImeComposingKeyEvent(e) || e.defaultPrevented) return;
            if (connectorsSubmenuOpen && (e.key === "Escape" ||
                (e.key === "ArrowLeft" && connectorPanelRef.current?.contains(e.target as Node)))) {
              e.preventDefault();
              e.stopPropagation();
              clearConnectorsTimers();
              setConnectorsSubmenuOpen(false);
              connectorButtonRef.current?.focus();
            }
          }}
          className="eq-modal-enter absolute bottom-full left-0 z-50 mb-2 w-60 max-w-[calc(100vw-2rem)] rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)] p-1.5 text-[12.5px] text-[var(--text-primary)]"
          style={{ boxShadow: "var(--shadow-popover)" }}
        >
          <button
            type="button"
            data-testid="plus-add-files"
            onClick={() => {
              onClose();
              onPickFiles();
            }}
            className="flex w-full items-center justify-between rounded-lg px-2.5 py-2 text-left transition-colors hover:bg-[var(--bg-hover)]"
          >
            <span className="flex items-center gap-2.5">
              <Paperclip className="h-4 w-4 shrink-0 text-[var(--text-secondary)]" />
              <span>{t("ccs.composer.addFilesOrPhotos")}</span>
            </span>
            <span className="text-[11px] text-[var(--text-muted)]">
              {formatShortcutForDisplay("Mod+U")}
            </span>
          </button>

          <button
            type="button"
            data-testid="plus-add-folder"
            onClick={() => void handleAddFolderAction()}
            className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors hover:bg-[var(--bg-hover)]"
          >
            <Folder className="h-4 w-4 shrink-0 text-[var(--text-secondary)]" />
            <span>{t("ccs.composer.addFolder")}</span>
          </button>

          {folderInputOpen && (
            <div
              data-testid="plus-folder-input-panel"
              className="my-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-chrome)] p-2"
            >
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  submitFolderPath(folderPathDraft);
                }}
                className="flex items-center gap-1"
              >
                <input
                  ref={folderInputRef}
                  aria-label={t("ccs.composer.folderPathPlaceholder")}
                  value={folderPathDraft}
                  onChange={(e) => setFolderPathDraft(e.target.value)}
                  placeholder={t("ccs.composer.folderPathPlaceholder")}
                  className="h-7 min-w-0 flex-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2 font-mono text-[11px] text-[var(--text-primary)] outline-none focus:border-[var(--border-focus)]"
                />
                <button
                  type="submit"
                  disabled={!folderPathDraft.trim()}
                  className="h-7 shrink-0 rounded-md bg-[var(--accent-primary)] px-2 text-[11px] font-medium text-[var(--accent-ink)] hover:bg-[var(--accent-hover)] disabled:opacity-45"
                >
                  {t("ccs.composer.addBtn")}
                </button>
              </form>
              {recentWorkspaces.length > 0 && (
                <div className="mt-1.5 max-h-24 space-y-0.5 overflow-y-auto">
                  {recentWorkspaces.slice(0, 4).map((ws) => (
                    <button
                      key={ws}
                      type="button"
                      onClick={() => submitFolderPath(ws)}
                      className="flex w-full items-center gap-1.5 truncate rounded-md px-1.5 py-1 text-left font-mono text-[10.5px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                    >
                      <FolderOpen className="h-3 w-3 shrink-0 text-[var(--text-muted)]" />
                      <span className="truncate">{ws}</span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}

          <button
            type="button"
            data-testid="plus-slash-commands"
            onClick={onTriggerSlash}
            className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors hover:bg-[var(--bg-hover)]"
          >
            <span
              aria-hidden="true"
              className="inline-flex h-[15px] w-[15px] shrink-0 items-center justify-center rounded-[4px] border border-[var(--text-secondary)] font-mono text-[10px] leading-none text-[var(--text-secondary)]"
            >
              /
            </span>
            <span>{t("ccs.composer.slashCommands")}</span>
          </button>

          <div
            className="relative"
            onPointerEnter={handleConnectorsMouseEnter}
            onPointerLeave={handleConnectorsMouseLeave}
          >
            <button
              type="button"
              data-testid="plus-connectors"
              ref={connectorButtonRef}
              aria-controls={connectorsSubmenuOpen ? connectorPanelId : undefined}
              onKeyDown={(e) => {
                if (e.key !== "ArrowRight" || isImeComposingKeyEvent(e)) return;
                e.preventDefault();
                e.stopPropagation();
                clearConnectorsTimers();
                if (connectorsSubmenuOpen) focusFirstConnector();
                else {
                  focusConnectorOnOpen.current = true;
                  setConnectorsSubmenuOpen(true);
                }
              }}
              onClick={() => {
                clearConnectorsTimers();
                setConnectorsSubmenuOpen((v) => !v);
              }}
              aria-expanded={connectorsSubmenuOpen}
              className={`flex w-full items-center justify-between rounded-lg px-2.5 py-2 text-left transition-colors ${
                connectorsSubmenuOpen ? "bg-[var(--bg-hover)]" : "hover:bg-[var(--bg-hover)]"
              }`}
            >
              <span className="flex items-center gap-2.5">
                <Blocks className="h-4 w-4 shrink-0 text-[var(--text-secondary)]" />
                <span>{t("ccs.composer.connectors")}</span>
              </span>
              <ChevronRight className="h-3.5 w-3.5 text-[var(--text-muted)]" />
            </button>

            {connectorsSubmenuOpen && (
              <div className="pt-1 @[540px]:absolute @[540px]:bottom-0 @[540px]:left-full @[540px]:z-50 @[540px]:pl-2 @[540px]:pt-0">
                <div
                  data-testid="composer-connectors-submenu"
                  ref={connectorPanelRef}
                  id={connectorPanelId}
                  role="group"
                  aria-label={t("ccs.composer.connectors")}
                  className="eq-modal-enter rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)] p-1.5 text-[12px] @[540px]:w-64"
                  style={{ boxShadow: "var(--shadow-popover)" }}
                >
                  <div className="max-h-[min(18rem,calc(100vh-10rem))] space-y-1 overflow-y-auto">
                    <div className="px-2 pt-1 text-[10px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                      MCP Servers
                    </div>
                    {loadingConnectors && !mcpConfig ? (
                      <div className="px-2 py-1 text-[11px] text-[var(--text-muted)]">
                        {t("ccs.composer.loading")}
                      </div>
                    ) : !mcpConfig || mcpConfig.servers.length === 0 ? (
                      <div className="px-2 py-1 text-[11px] text-[var(--text-muted)]">
                        {t("ccs.composer.noMcpServers")}
                      </div>
                    ) : (
                      mcpConfig.servers.map((srv) => (
                        <button
                          key={srv.name}
                          type="button"
                          aria-pressed={srv.enabled}
                          aria-disabled={Boolean(savingConnectorKey)}
                          onClick={() => void toggleMcpServer(srv.name)}
                          className="flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left hover:bg-[var(--bg-hover)] aria-disabled:opacity-60"
                        >
                          <span className="flex min-w-0 items-center gap-2">
                            <span
                              className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                                srv.enabled ? "bg-[var(--status-ok)]" : "bg-[var(--text-muted)]"
                              }`}
                            />
                            <span className="truncate font-medium text-[var(--text-primary)]">
                              {srv.name}
                            </span>
                          </span>
                          <span className="shrink-0 font-mono text-[10px] text-[var(--text-muted)]">
                            {srv.enabled ? "ON" : "OFF"}
                          </span>
                        </button>
                      ))
                    )}

                    <div className="my-1 h-px bg-[var(--border-subtle)]" />

                    <div className="px-2 pt-0.5 text-[10px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                      {t("ccs.composer.builtinTools")}
                    </div>
                    {BUILTIN_CONNECTOR_ITEMS.map((item) => {
                      const enabled = connectorPolicies[item.id] !== "block";
                      return (
                        <button
                          key={item.id}
                          type="button"
                          aria-pressed={enabled}
                          aria-disabled={Boolean(savingConnectorKey)}
                          onClick={() => void toggleBuiltinConnector(item.id)}
                          className="flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left hover:bg-[var(--bg-hover)] aria-disabled:opacity-60"
                        >
                          <span className="flex min-w-0 items-center gap-2">
                            <span
                              className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                                enabled ? "bg-[var(--status-ok)]" : "bg-[var(--text-muted)]"
                              }`}
                            />
                            <span className="truncate text-[var(--text-primary)]">
                              {selectByLocale(locale, item.labelZh, item.labelEn)}
                            </span>
                          </span>
                          <span className="shrink-0 font-mono text-[10px] text-[var(--text-muted)]">
                            {enabled ? "ON" : "OFF"}
                          </span>
                        </button>
                      );
                    })}
                  </div>

                  <div className="my-1 h-px bg-[var(--border-subtle)]" />

                  <button
                    type="button"
                    onClick={() => {
                      onClose();
                      openSettingsAt("connectors");
                    }}
                    className="flex w-full items-center justify-between rounded-lg px-2 py-1.5 text-left text-[11.5px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                  >
                    <span>{t("ccs.composer.manageConnectors")}</span>
                    <ChevronRight className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>
            )}
          </div>

          <button
            type="button"
            data-testid="plus-add-plugins"
            onClick={() => {
              onClose();
              openSettingsAt("plugins");
            }}
            className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors hover:bg-[var(--bg-hover)]"
          >
            <Plug className="h-4 w-4 shrink-0 text-[var(--text-secondary)]" />
            <span>{t("ccs.composer.addPlugins")}</span>
          </button>
        </div>
  );
};
