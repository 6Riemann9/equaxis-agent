import React, { useEffect, useState } from "react";
import { Activity, CheckCircle2, ExternalLink, FolderOpen, Plus, Terminal, Trash2, X } from "lucide-react";
import type { ExtensionsListData, McpConfigData, McpServerEntry } from "@shared/protocol";
import { getDesktopClient } from "../../../lib/client";
import { parseArgsText } from "../../../lib/hooks-model";
import { useT } from "../../../lib/i18n";
import { useDesktopStore } from "../../../store/useDesktopStore";
import { SegmentedControl, SettingRow, SettingSection, ToggleSwitch } from "../SettingsPrimitives";
import { StartupTraceSection } from "../StartupTraceSection";

export const DeveloperTab: React.FC = () => {
  const cwd = useDesktopStore((s) => s.cwd);
  const locale = useDesktopStore((s) => s.settings.appearance.locale);
  const harnessSnapshot = useDesktopStore((s) => s.harnessSnapshot);
  const refreshGovernance = useDesktopStore((s) => s.refreshGovernance);
  const t = useT(locale);
  const api = getDesktopClient();

  const [mcpData, setMcpData] = useState<McpConfigData | null>(null);
  const [extData, setExtData] = useState<ExtensionsListData | null>(null);
  const [addingServer, setAddingServer] = useState(false);
  const [editingJsonOpen, setEditingJsonOpen] = useState(false);
  const [rawJsonDraft, setRawJsonDraft] = useState("");
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [mcpSavedNotice, setMcpSavedNotice] = useState<string | null>(null);
  const [extSavedNotice, setExtSavedNotice] = useState<string | null>(null);

  const nextMessageNotice = t("dev.nextMessageNotice");

  // Add MCP server form state
  const [newName, setNewName] = useState("");
  const [newTransport, setNewTransport] = useState<"stdio" | "http">("stdio");
  const [newCommand, setNewCommand] = useState("");
  const [newArgs, setNewArgs] = useState("");
  const [newUrl, setNewUrl] = useState("");

  const loadDevData = async () => {
    if (!cwd) return;
    const [mcp, ext] = await Promise.all([
      api.mcpServersGet({ cwd }).catch(() => null),
      api.extensionsList({ cwd }).catch(() => null)
    ]);
    if (mcp) setMcpData(mcp);
    if (ext) setExtData(ext);
  };

  useEffect(() => {
    void loadDevData();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cwd]);

  useEffect(() => {
    if (!mcpSavedNotice) return;
    const timer = setTimeout(() => setMcpSavedNotice(null), 4500);
    return () => clearTimeout(timer);
  }, [mcpSavedNotice]);

  useEffect(() => {
    if (!extSavedNotice) return;
    const timer = setTimeout(() => setExtSavedNotice(null), 4500);
    return () => clearTimeout(timer);
  }, [extSavedNotice]);

  const userServers = (mcpData?.servers ?? []).filter((s) => s.scope === "user");
  const projectServers = (mcpData?.servers ?? []).filter((s) => s.scope === "project");

  const saveUserServers = async (nextUserServers: McpServerEntry[]) => {
    if (!cwd) {
      setErrorMsg(t("dev.noWorkspaceError"));
      return;
    }
    setErrorMsg(null);
    setMcpSavedNotice(null);
    try {
      const saved = await api.mcpServersSave({ cwd, servers: nextUserServers });
      setMcpData(saved);
      setMcpSavedNotice(nextMessageNotice);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  };

  const handleAddServer = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!cwd) {
      setErrorMsg(t("dev.noWorkspaceError"));
      return;
    }
    const trimmedName = newName.trim();
    if (!trimmedName) {
      setErrorMsg(t("dev.emptyServerName"));
      return;
    }
    if (userServers.some((srv) => srv.name === trimmedName)) {
      setErrorMsg(t("dev.duplicateServerName", { name: trimmedName }));
      return;
    }

    let parsedArgs: string[] = [];
    if (newTransport === "stdio") {
      const argsRes = parseArgsText(newArgs, locale);
      if (!argsRes.ok) {
        setErrorMsg(argsRes.error);
        return;
      }
      parsedArgs = argsRes.args;
    }

    const entry: McpServerEntry =
      newTransport === "http"
        ? {
            name: trimmedName,
            transport: "http",
            url: newUrl.trim(),
            enabled: true,
            scope: "user"
          }
        : {
            name: trimmedName,
            transport: "stdio",
            command: newCommand.trim(),
            ...(parsedArgs.length > 0 ? { args: parsedArgs } : {}),
            enabled: true,
            scope: "user"
          };

    try {
      setErrorMsg(null);
      setMcpSavedNotice(null);
      const saved = await api.mcpServersSave({ cwd, servers: [...userServers, entry] });
      setMcpData(saved);
      setMcpSavedNotice(nextMessageNotice);
      setAddingServer(false);
      setNewName("");
      setNewCommand("");
      setNewArgs("");
      setNewUrl("");
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  };

  const openJsonEditor = () => {
    const mapObj: Record<string, Record<string, unknown>> = {};
    for (const s of userServers) {
      mapObj[s.name] = {
        ...(s.transport === "http"
          ? { url: s.url }
          : { command: s.command, ...(s.args ? { args: s.args } : {}) }),
        ...(s.env ? { env: s.env } : {}),
        ...(s.enabled ? {} : { disabled: true })
      };
    }
    setRawJsonDraft(JSON.stringify({ version: 1, mcpServers: mapObj }, null, 2));
    setErrorMsg(null);
    setEditingJsonOpen(true);
  };

  const handleSaveRawJson = async () => {
    if (!cwd) {
      setErrorMsg(t("dev.noWorkspaceError"));
      return;
    }
    setErrorMsg(null);
    setMcpSavedNotice(null);
    try {
      const parsed = JSON.parse(rawJsonDraft);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        setErrorMsg(t("dev.invalidJson", { msg: "JSON root must be an object" }));
        return;
      }
      const mcpServers = (parsed as { mcpServers?: unknown }).mcpServers;
      if (
        mcpServers !== undefined &&
        (!mcpServers || typeof mcpServers !== "object" || Array.isArray(mcpServers))
      ) {
        setErrorMsg(t("dev.invalidJson", { msg: "mcpServers must be an object map" }));
        return;
      }
    } catch (err) {
      setErrorMsg(t("dev.invalidJson", { msg: err instanceof Error ? err.message : String(err) }));
      return;
    }
    try {
      const saved = await api.mcpServersSave({
        cwd,
        servers: [],
        rawJson: rawJsonDraft
      });
      setMcpData(saved);
      setMcpSavedNotice(nextMessageNotice);
      setEditingJsonOpen(false);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  };

  const handleChangeProfile = async (profile: ExtensionsListData["profile"]) => {
    if (!cwd) return;
    setErrorMsg(null);
    setExtSavedNotice(null);
    try {
      const updated = await api.extensionsUpdate({ cwd, profile });
      setExtData(updated);
      setExtSavedNotice(nextMessageNotice);
      await refreshGovernance(cwd);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  };

  const doctorChecks = harnessSnapshot?.doctor?.checks ?? [];
  const doctorPassed = doctorChecks.filter((c) => c.ok).length;

  return (
    <div className="space-y-6">
      {!cwd && (
        <div className="rounded-xl border border-[var(--status-warn)]/35 bg-[var(--status-warn-soft)] px-3.5 py-2 text-[12px] text-[var(--status-warn)]">
          {t("dev.noWorkspaceError")}
        </div>
      )}

      {errorMsg && (
        <div className="rounded-xl border border-[var(--status-danger)]/40 bg-[var(--status-danger-soft)] px-3.5 py-2 text-[12px] text-[var(--status-danger)]">
          {errorMsg}
        </div>
      )}

      {/* Local MCP Servers */}
      <section id="dev-mcp" className="space-y-3">
        {mcpSavedNotice && (
          <div
            data-testid="developer-mcp-saved-notice"
            className="flex items-center gap-2 rounded-xl border border-[var(--status-ok)]/40 bg-[var(--status-ok-soft)] px-3.5 py-2 text-[12px] text-[var(--status-ok)]"
          >
            <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
            <span>{mcpSavedNotice}</span>
          </div>
        )}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-[13.5px] font-semibold text-[var(--text-primary)]">
            Local MCP servers
          </h3>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setAddingServer((v) => !v)}
              className="inline-flex items-center gap-1 rounded-lg bg-[var(--accent-primary)] px-2.5 py-1.5 text-[11.5px] font-medium text-[var(--accent-ink)] hover:bg-[var(--accent-hover)]"
            >
              <Plus className="h-3.5 w-3.5" />
              <span>{t("dev.addServer")}</span>
            </button>
            <button
              type="button"
              onClick={openJsonEditor}
              className="rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-[11.5px] font-medium text-[var(--text-primary)] hover:border-[var(--accent-primary)]"
            >
              {t("dev.editConfigJson")}
            </button>
            <button
              type="button"
              onClick={() =>
                void api.openExternal?.("https://modelcontextprotocol.io/docs/getting-started/intro")
              }
              className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 py-1.5 text-[11.5px] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
            >
              <span>Developer docs</span>
              <ExternalLink className="h-3 w-3" />
            </button>
          </div>
        </div>

        {addingServer && (
          <form
            noValidate
            onSubmit={(e) => void handleAddServer(e)}
            className="space-y-3 rounded-xl border border-[var(--accent-primary)]/40 bg-[var(--bg-elevated)] p-4"
          >
            <div className="grid grid-cols-1 gap-3 @[560px]:grid-cols-2">
              <input
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                placeholder={t("dev.serverNamePlaceholder")}
                className="h-8 w-full min-w-0 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-input)] px-2.5 font-mono text-[12px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-primary)]"
              />
              <SegmentedControl<"stdio" | "http">
                value={newTransport}
                onChange={setNewTransport}
                options={[
                  { value: "stdio", label: "stdio (Command)" },
                  { value: "http", label: "HTTP (URL)" }
                ]}
              />
            </div>

            {newTransport === "stdio" ? (
              <div className="grid grid-cols-1 gap-3 @[560px]:grid-cols-2">
                <input
                  value={newCommand}
                  onChange={(e) => setNewCommand(e.target.value)}
                  placeholder="Command (e.g. npx)"
                  className="h-8 w-full min-w-0 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-input)] px-2.5 font-mono text-[12px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-primary)]"
                />
                <input
                  value={newArgs}
                  onChange={(e) => setNewArgs(e.target.value)}
                  placeholder="Args (space separated)"
                  className="h-8 w-full min-w-0 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-input)] px-2.5 font-mono text-[12px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-primary)]"
                />
              </div>
            ) : (
              <input
                value={newUrl}
                onChange={(e) => setNewUrl(e.target.value)}
                placeholder="https://mcp.example.com/sse"
                className="h-8 w-full rounded-lg border border-[var(--border-strong)] bg-[var(--bg-input)] px-2.5 font-mono text-[12px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-primary)]"
              />
            )}

            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setAddingServer(false)}
                className="rounded-lg border border-[var(--border-subtle)] px-3 py-1 text-[11.5px] text-[var(--text-secondary)]"
              >
                {t("dev.cancel")}
              </button>
              <button
                type="submit"
                className="rounded-lg bg-[var(--accent-primary)] px-3 py-1 text-[11.5px] font-medium text-[var(--accent-ink)] hover:bg-[var(--accent-hover)]"
              >
                {t("dev.saveServer")}
              </button>
            </div>
          </form>
        )}

        {(mcpData?.servers.length ?? 0) === 0 ? (
          <div className="flex flex-col items-center justify-center rounded-xl border border-dashed border-[var(--border-subtle)] bg-[var(--bg-elevated)]/40 px-4 py-10 text-center">
            <Terminal className="mb-2 h-8 w-8 text-[var(--text-muted)]" />
            <div className="text-[12.5px] text-[var(--text-secondary)]">
              {t("dev.noServers")}
            </div>
            <div className="mt-3 flex items-center gap-2">
              <button
                type="button"
                onClick={openJsonEditor}
                className="rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-3 py-1.5 text-[12px] font-medium text-[var(--text-primary)] hover:border-[var(--accent-primary)]"
              >
                {t("dev.editConfig")}
              </button>
              <button
                type="button"
                onClick={() =>
                  void api.openExternal?.("https://modelcontextprotocol.io/docs/getting-started/intro")
                }
                className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 text-[12px] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              >
                <span>Developer docs</span>
                <ExternalLink className="h-3 w-3" />
              </button>
            </div>
          </div>
        ) : (
          <div className="space-y-2">
            {userServers.map((srv) => (
              <div
                key={`user-${srv.name}`}
                className="flex items-center justify-between gap-3 rounded-xl bg-[var(--bg-surface)]/82 px-3.5 py-2.5 ring-1 ring-[var(--border-subtle)]/75"
              >
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    <span className="font-mono text-[12.5px] font-semibold text-[var(--text-primary)]">
                      {srv.name}
                    </span>
                    <span className="rounded bg-[var(--accent-soft)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--accent-primary)]">
                      {srv.transport}
                    </span>
                    <span className="rounded border border-[var(--border-subtle)] px-1.5 py-0.5 text-[10px] text-[var(--text-muted)]">
                      user
                    </span>
                  </div>
                  <div className="mt-0.5 truncate font-mono text-[11px] text-[var(--text-muted)]">
                    {srv.transport === "http"
                      ? srv.url
                      : `${srv.command ?? ""} ${(srv.args ?? []).join(" ")}`.trim()}
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-2">
                  <ToggleSwitch
                    checked={srv.enabled}
                    label={`Toggle ${srv.name}`}
                    onChange={(enabled) => {
                      const next = userServers.map((item) =>
                        item.name === srv.name ? { ...item, enabled } : item
                      );
                      void saveUserServers(next);
                    }}
                  />
                  <button
                    type="button"
                    title={t("dev.deleteServer")}
                    aria-label={t("dev.deleteServer")}
                    onClick={() =>
                      void saveUserServers(userServers.filter((item) => item.name !== srv.name))
                    }
                    className="rounded p-1.5 text-[var(--text-muted)] hover:bg-[var(--status-danger-soft)] hover:text-[var(--status-danger)]"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>
            ))}

            {projectServers.map((srv) => (
              <div
                key={`proj-${srv.name}`}
                className="flex items-center justify-between gap-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3.5 py-2.5"
              >
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    <span className="font-mono text-[12.5px] font-semibold text-[var(--text-primary)]">
                      {srv.name}
                    </span>
                    <span className="rounded bg-[var(--status-ok-soft)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--status-ok)]">
                      project (.mcp.json)
                    </span>
                  </div>
                  <div className="mt-0.5 truncate font-mono text-[11px] text-[var(--text-muted)]">
                    {srv.transport === "http"
                      ? srv.url
                      : `${srv.command ?? ""} ${(srv.args ?? []).join(" ")}`.trim()}
                  </div>
                </div>
                <span className="shrink-0 font-mono text-[11px] text-[var(--text-muted)]">read-only</span>
              </div>
            ))}
          </div>
        )}

        {editingJsonOpen && (
          <div className="space-y-2.5 rounded-xl border border-[var(--accent-primary)]/45 bg-[var(--bg-elevated)] p-3.5">
            <div className="flex items-center justify-between gap-2 text-[12px]">
              <span className="min-w-0 truncate font-mono text-[var(--text-secondary)]">
                {mcpData?.userConfigPath ?? "~/.equaxis/mcp-servers.json"}
              </span>
              <button
                type="button"
                title={t("dev.closeJsonEditor")}
                aria-label={t("dev.closeJsonEditor")}
                onClick={() => setEditingJsonOpen(false)}
                className="shrink-0 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <textarea
              rows={8}
              value={rawJsonDraft}
              onChange={(e) => setRawJsonDraft(e.target.value)}
              className="w-full rounded-lg border border-[var(--border-strong)] bg-[var(--bg-input)] p-2.5 font-mono text-[11.5px] leading-relaxed text-[var(--text-primary)] outline-none focus:border-[var(--accent-primary)]"
            />
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setEditingJsonOpen(false)}
                className="rounded-lg border border-[var(--border-subtle)] px-3 py-1 text-[11.5px] text-[var(--text-secondary)]"
              >
                {t("dev.cancel")}
              </button>
              <button
                type="button"
                onClick={() => void handleSaveRawJson()}
                className="rounded-lg bg-[var(--accent-primary)] px-3 py-1 text-[11.5px] font-medium text-[var(--accent-ink)] hover:bg-[var(--accent-hover)]"
              >
                {t("dev.validateAndSave")}
              </button>
            </div>
          </div>
        )}
      </section>

      {/* Equaxis Runtime Profile & Diagnostics */}
      <SettingSection id="dev-profile" title={t("dev.runtimeSection")}>
        {extSavedNotice && (
          <div
            data-testid="developer-extensions-saved-notice"
            className="flex items-center gap-2 bg-[var(--status-ok-soft)] px-4 py-2 text-[12px] text-[var(--status-ok)]"
          >
            <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
            <span>{extSavedNotice}</span>
          </div>
        )}
        <SettingRow
          title={t("dev.globalRuntimeProfile")}
          control={
            <SegmentedControl<ExtensionsListData["profile"]>
              value={extData?.profile ?? "full"}
              onChange={(p) => void handleChangeProfile(p)}
              options={[
                { value: "raw", label: "raw" },
                { value: "minimal", label: "minimal" },
                { value: "full", label: "full" }
              ]}
            />
          }
        />

        <SettingRow
          icon={<Activity className="h-4 w-4 text-[var(--status-ok)]" />}
          title={t("dev.doctorTitle")}
          description={
            doctorChecks.length > 0
              ? `${doctorPassed}/${doctorChecks.length} checks passing · policy=${harnessSnapshot?.policyRuleVersion ?? "v1"}`
              : t("dev.awaitingSnapshot")
          }
          control={
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => void refreshGovernance(cwd)}
                className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 text-[11.5px] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              >
                {t("dev.rerun")}
              </button>
              {api.isElectron && typeof api.openPath === "function" && (
                <button
                  type="button"
                  disabled={!mcpData?.userConfigPath}
                  onClick={() => {
                    const dir = mcpData?.userConfigPath
                      ? mcpData.userConfigPath.replace(/[/\\][^/\\]+$/, "")
                      : "";
                    if (dir) void api.openPath?.(dir);
                  }}
                  className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 py-1 text-[11.5px] font-medium text-[var(--text-primary)] hover:border-[var(--accent-primary)] disabled:cursor-not-allowed disabled:opacity-45"
                >
                  <FolderOpen className="h-3.5 w-3.5" />
                  <span>~/.equaxis</span>
                </button>
              )}
            </div>
          }
        />
      </SettingSection>
      <StartupTraceSection isZh={locale === "zh"} />
    </div>
  );
};
