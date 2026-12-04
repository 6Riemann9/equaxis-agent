import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  Blocks,
  Check,
  ChevronDown,
  ChevronRight,
  Cloud,
  CornerDownLeft,
  FileCode,
  FileText,
  Folder,
  FolderOpen,
  GitBranch,
  GitFork,
  Laptop,
  Layers,
  Loader2,
  Lock,
  Mic,
  MicOff,
  Minimize2,
  Paperclip,
  Plug,
  Plus,
  RefreshCw,
  Server,
  Shield,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Square,
  Trash2,
  X
} from "lucide-react";
import {
  PERMISSION_MODES,
  type ChatMessageAttachment,
  type ConnectorPolicyMap,
  type FileSearchMatch,
  type McpConfigData,
  type PermissionMode,
  type SlashCommandItem,
  type ToolPolicyDecision
} from "@shared/protocol";
import { getDesktopClient } from "../lib/client";
import {
  estimateSessionContextUsage,
  extractPromptImages,
  formatAttachmentPromptPrefix,
  formatByteSize,
  formatCompactTokens,
  isSupportedImageMime,
  readBrowserFilesToAttachments,
  toChatMessageAttachments
} from "../lib/composer-attachments";
import { formatShortcutForDisplay } from "@shared/shortcuts";
import { translate } from "../lib/i18n";
import {
  appendDictationTranscript,
  arrayBufferToBase64,
  getSpeechRecognitionCtor,
  normalizeVoiceSettings,
  pickSupportedRecordingMimeType,
  resolveDictationStrategy,
  type SpeechRecognitionLike
} from "../lib/voice-dictation";
import { getTranscriptWidthClass, useDesktopStore } from "../store/useDesktopStore";

export interface ComposerBoxProps {
  mode?: "code" | "chat";
  showEnvBar?: boolean;
  placeholder?: string;
  textareaRef?: React.RefObject<HTMLTextAreaElement | null>;
  onSubmitted?: () => void;
  className?: string;
}

const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high"] as const;

const THINKING_LABELS: Record<string, { en: string; zh: string }> = {
  off: { en: "Off", zh: "关闭" },
  minimal: { en: "Min", zh: "极简" },
  low: { en: "Low", zh: "低" },
  medium: { en: "Med", zh: "中等" },
  high: { en: "Max", zh: "深度" }
};

const BUILTIN_CONNECTOR_ITEMS = [
  { id: "builtin:web-search", labelZh: "网页搜索", labelEn: "Web search", defaultAllowed: true },
  { id: "builtin:web-fetch", labelZh: "网页抓取", labelEn: "Web fetch", defaultAllowed: true },
  { id: "builtin:shell", labelZh: "Shell 命令", labelEn: "Shell / Bash", defaultAllowed: true },
  { id: "memory-mcp", labelZh: "记忆与知识图谱", labelEn: "Memory & Wiki", defaultAllowed: true },
  { id: "browser", labelZh: "托管 / CDP 浏览器", labelEn: "Managed Browser", defaultAllowed: true },
  { id: "web-crawler", labelZh: "SSRF 防护爬虫", labelEn: "Web crawler", defaultAllowed: true }
] as const;

function getPermissionLabel(mode: PermissionMode, locale: "zh" | "en"): string {
  switch (mode) {
    case "default":
      return locale === "zh" ? "询问权限" : "Ask permissions";
    case "acceptEdits":
      return locale === "zh" ? "接受编辑" : "Accept edits";
    case "plan":
      return "Plan mode";
    case "auto":
      return "Auto";
    case "dontAsk":
      return "Don't ask";
    case "bypass":
      return "Bypass";
  }
}

function ModeIcon({
  mode,
  className = "h-3.5 w-3.5"
}: {
  mode: PermissionMode;
  className?: string;
}) {
  switch (mode) {
    case "plan":
      return <Lock className={`${className} text-[var(--status-warn)]`} />;
    case "acceptEdits":
      return <ShieldCheck className={`${className} text-[var(--status-ok)]`} />;
    case "auto":
      return <Sparkles className={`${className} text-[var(--accent-primary)]`} />;
    case "bypass":
      return <ShieldAlert className={`${className} text-[var(--status-danger)]`} />;
    default:
      return <Shield className={`${className} text-[var(--text-secondary)]`} />;
  }
}

function extractFolderDisplayName(folderPath: string): string {
  const parts = folderPath.trim().split(/[/\\]/).filter(Boolean);
  return parts[parts.length - 1] ?? (folderPath.trim() || "folder");
}

export const ComposerBox: React.FC<ComposerBoxProps> = ({
  mode = "code",
  showEnvBar = true,
  placeholder,
  textareaRef: externalRef,
  onSubmitted,
  className = ""
}) => {
  const locale = useDesktopStore((s) => s.locale);
  const bootstrap = useDesktopStore((s) => s.bootstrap);
  const cwd = useDesktopStore((s) => s.cwd);
  const recentWorkspaces = useDesktopStore((s) => s.recentWorkspaces);
  const gitStatus = useDesktopStore((s) => s.gitStatus);
  const worktrees = useDesktopStore((s) => s.worktrees);
  const sessions = useDesktopStore((s) => s.sessions);
  const activeSessionId = useDesktopStore((s) => s.activeSessionId);
  const messagesBySession = useDesktopStore((s) => s.messagesBySession);
  const models = useDesktopStore((s) => s.models);
  const activeModel = useDesktopStore((s) => s.activeModel);
  const thinkingLevel = useDesktopStore((s) => s.thinkingLevel);
  const slashCommands = useDesktopStore((s) => s.slashCommands);
  const permissionMode = useDesktopStore((s) => s.permissionMode);
  const permissionNotice = useDesktopStore((s) => s.permissionNotice);
  const reviewComments = useDesktopStore((s) => s.reviewComments);
  const composerDraft = useDesktopStore((s) => s.composerDraft);
  const attachments = useDesktopStore((s) => s.composerAttachments);
  const executionEnv = useDesktopStore((s) => s.executionEnv);
  const sshHosts = useDesktopStore((s) => s.sshHosts);
  const selectedSshHost = useDesktopStore((s) => s.selectedSshHost);
  const settings = useDesktopStore((s) => s.settings);
  const settingsOpen = useDesktopStore((s) => s.settingsOpen);
  const commandPaletteOpen = useDesktopStore((s) => s.commandPaletteOpen);
  const transcriptWidth = settings.code.transcriptWidth;
  const widthClass = getTranscriptWidthClass(transcriptWidth);
  const isZh = locale === "zh";

  const setComposerDraft = useDesktopStore((s) => s.setComposerDraft);
  const setAttachments = useDesktopStore((s) => s.setComposerAttachments);
  const sendPrompt = useDesktopStore((s) => s.sendPrompt);
  const abortAgent = useDesktopStore((s) => s.abortAgent);
  const compactSession = useDesktopStore((s) => s.compactSession);
  const setModel = useDesktopStore((s) => s.setModel);
  const setThinkingLevel = useDesktopStore((s) => s.setThinkingLevel);
  const setPermissionMode = useDesktopStore((s) => s.setPermissionMode);
  const clearPermissionNotice = useDesktopStore((s) => s.clearPermissionNotice);
  const removeReviewComment = useDesktopStore((s) => s.removeReviewComment);
  const clearReviewComments = useDesktopStore((s) => s.clearReviewComments);
  const setExecutionEnv = useDesktopStore((s) => s.setExecutionEnv);
  const setSelectedSshHost = useDesktopStore((s) => s.setSelectedSshHost);
  const refreshSshHosts = useDesktopStore((s) => s.refreshSshHosts);
  const pickWorkspaceDirectory = useDesktopStore((s) => s.pickWorkspaceDirectory);
  const switchWorkspace = useDesktopStore((s) => s.switchWorkspace);
  const refreshGit = useDesktopStore((s) => s.refreshGit);
  const removeWorktree = useDesktopStore((s) => s.removeWorktree);
  const openSettingsAt = useDesktopStore((s) => s.openSettingsAt);
  const openPane = useDesktopStore((s) => s.openPane);

  const internalRef = useRef<HTMLTextAreaElement>(null);
  const textareaRef = externalRef ?? internalRef;
  const containerRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const dragDepthRef = useRef(0);
  const connectorsOpenTimerRef = useRef<number | null>(null);
  const connectorsCloseTimerRef = useRef<number | null>(null);

  const activeSession = sessions.find((s) => s.id === activeSessionId) ?? null;
  const activeMessages = useMemo(
    () => (activeSessionId ? messagesBySession[activeSessionId] ?? [] : []),
    [activeSessionId, messagesBySession]
  );
  const isRunning = Boolean(activeSession?.isRunning);
  const sandboxed = Boolean(bootstrap?.sandboxed);

  type PopoverKind = "plus" | "perm" | "model" | "context" | "env" | "dir" | "branch" | null;
  const [openMenu, setOpenMenu] = useState<PopoverKind>(null);
  const [connectorsSubmenuOpen, setConnectorsSubmenuOpen] = useState(false);
  const [folderInputOpen, setFolderInputOpen] = useState(false);
  const [folderPathDraft, setFolderPathDraft] = useState("");
  const [attachmentErrors, setAttachmentErrors] = useState<string[]>([]);
  const [isDraggingFiles, setIsDraggingFiles] = useState(false);
  const [compacting, setCompacting] = useState(false);

  const [voiceState, setVoiceState] = useState<"idle" | "listening" | "transcribing">("idle");
  const [voiceError, setVoiceError] = useState<string | null>(null);
  const recognitionRef = useRef<SpeechRecognitionLike | null>(null);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const mediaStreamRef = useRef<MediaStream | null>(null);
  const audioChunksRef = useRef<Blob[]>([]);
  const voiceSettings = useMemo(() => normalizeVoiceSettings(settings.voice), [settings.voice]);

  const [mcpConfig, setMcpConfig] = useState<McpConfigData | null>(null);
  const [connectorPolicies, setConnectorPolicies] = useState<ConnectorPolicyMap>({});
  const [loadingConnectors, setLoadingConnectors] = useState(false);
  const [savingConnectorKey, setSavingConnectorKey] = useState<string | null>(null);

  const [pathDraft, setPathDraft] = useState(cwd);
  const [wtBranch, setWtBranch] = useState("");
  const [wtIncludeSync, setWtIncludeSync] = useState(true);
  const [creatingWt, setCreatingWt] = useState(false);
  const [wtResultNote, setWtResultNote] = useState<string | null>(null);

  // @ Rust fuzzy file search popover state
  const [atState, setAtState] = useState<{
    open: boolean;
    start: number;
    end: number;
    query: string;
    matches: FileSearchMatch[];
    elapsedMs: number;
    totalScanned: number;
    selectedIdx: number;
  }>({
    open: false,
    start: 0,
    end: 0,
    query: "",
    matches: [],
    elapsedMs: 0,
    totalScanned: 0,
    selectedIdx: 0
  });

  // / slash command popover state
  const [slashState, setSlashState] = useState<{
    open: boolean;
    query: string;
    selectedIdx: number;
  }>({
    open: false,
    query: "",
    selectedIdx: 0
  });

  useEffect(() => {
    setPathDraft(cwd);
  }, [cwd]);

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

  const handleConnectorsMouseEnter = () => {
    clearConnectorsTimers();
    if (!folderInputOpen && !connectorsSubmenuOpen) {
      connectorsOpenTimerRef.current = window.setTimeout(() => {
        connectorsOpenTimerRef.current = null;
        setConnectorsSubmenuOpen(true);
      }, 70);
    }
  };

  const handleConnectorsMouseLeave = () => {
    clearConnectorsTimers();
    connectorsCloseTimerRef.current = window.setTimeout(() => {
      connectorsCloseTimerRef.current = null;
      setConnectorsSubmenuOpen(false);
    }, 120);
  };

  useEffect(() => {
    if (openMenu !== "plus") {
      clearConnectorsTimers();
      setConnectorsSubmenuOpen(false);
      setFolderInputOpen(false);
    }
  }, [openMenu]);

  useEffect(() => () => clearConnectorsTimers(), []);

  const stopMediaResources = () => {
    if (mediaStreamRef.current) {
      for (const track of mediaStreamRef.current.getTracks()) {
        try {
          track.stop();
        } catch {
          // ignore
        }
      }
      mediaStreamRef.current = null;
    }
    mediaRecorderRef.current = null;
  };

  const stopVoiceDictation = () => {
    if (recognitionRef.current) {
      try {
        recognitionRef.current.stop();
      } catch {
        // ignore
      }
      recognitionRef.current = null;
    }
    if (mediaRecorderRef.current && mediaRecorderRef.current.state !== "inactive") {
      try {
        mediaRecorderRef.current.stop();
      } catch {
        stopMediaResources();
        setVoiceState("idle");
      }
    }
  };

  useEffect(() => {
    return () => {
      try {
        recognitionRef.current?.abort?.();
      } catch {
        // ignore
      }
      recognitionRef.current = null;
      if (mediaRecorderRef.current && mediaRecorderRef.current.state !== "inactive") {
        try {
          mediaRecorderRef.current.stop();
        } catch {
          // ignore
        }
      }
      stopMediaResources();
    };
  }, []);

  const handleToggleVoiceDictation = async () => {
    setVoiceError(null);
    if (voiceState === "transcribing") return;
    if (voiceState === "listening") {
      stopVoiceDictation();
      return;
    }

    const strategy = resolveDictationStrategy(voiceSettings);
    if (strategy === "disabled") {
      setVoiceError(isZh ? "语音听写已在设置中禁用" : "Voice dictation is disabled in Settings");
      return;
    }
    if (strategy === "unsupported") {
      setVoiceError(
        voiceSettings.provider === "browser-speech"
          ? isZh
            ? "当前桌面环境不支持浏览器原生语音识别，请在设置中选择本地 Whisper 或云端 STT"
            : "Web Speech is unavailable here; configure Local Whisper or OpenAI-compatible STT in Settings"
          : isZh
            ? "当前运行环境不支持麦克风录音"
            : "Microphone recording is unavailable in this environment"
      );
      return;
    }

    if (strategy === "browser-speech") {
      const Ctor = getSpeechRecognitionCtor();
      if (!Ctor) {
        setVoiceError(isZh ? "浏览器语音识别不可用" : "Web Speech API unavailable");
        return;
      }
      const recognition = new Ctor();
      recognition.lang = voiceSettings.language || "zh-CN";
      recognition.continuous = true;
      recognition.interimResults = false;
      recognition.onresult = (event) => {
        const parts: string[] = [];
        for (let i = event.resultIndex; i < event.results.length; i += 1) {
          const item = event.results[i];
          if (item?.isFinal && item[0]?.transcript) {
            parts.push(item[0].transcript);
          }
        }
        const chunk = parts.join(" ").trim();
        if (chunk) {
          const curDraft = useDesktopStore.getState().composerDraft;
          setComposerDraft(appendDictationTranscript(curDraft, chunk));
        }
      };
      recognition.onerror = (ev) => {
        setVoiceError(
          ev?.error
            ? isZh
              ? `语音识别错误: ${ev.error}`
              : `Speech recognition error: ${ev.error}`
            : isZh
              ? "语音识别中断"
              : "Speech recognition interrupted"
        );
        recognitionRef.current = null;
        setVoiceState("idle");
      };
      recognition.onend = () => {
        recognitionRef.current = null;
        setVoiceState("idle");
      };
      try {
        recognitionRef.current = recognition;
        setVoiceState("listening");
        recognition.start();
      } catch (err) {
        recognitionRef.current = null;
        setVoiceState("idle");
        setVoiceError(err instanceof Error ? err.message : String(err));
      }
      return;
    }

    // MediaRecorder 回退路径 -> 调用桌面端安全 STT RPC
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const mimeType = pickSupportedRecordingMimeType();
      const recorder = new MediaRecorder(stream, { mimeType });
      mediaStreamRef.current = stream;
      mediaRecorderRef.current = recorder;
      audioChunksRef.current = [];

      recorder.ondataavailable = (ev) => {
        if (ev.data && ev.data.size > 0) {
          audioChunksRef.current.push(ev.data);
        }
      };
      recorder.onerror = () => {
        stopMediaResources();
        setVoiceState("idle");
        setVoiceError(isZh ? "音频录制发生错误" : "Audio recording error");
      };
      recorder.onstop = () => {
        const chunks = audioChunksRef.current.slice();
        audioChunksRef.current = [];
        const finalMime = recorder.mimeType || mimeType;
        stopMediaResources();

        if (chunks.length === 0) {
          setVoiceState("idle");
          return;
        }
        setVoiceState("transcribing");
        const blob = new Blob(chunks, { type: finalMime });
        void blob
          .arrayBuffer()
          .then(async (buf) => {
            const res = await getDesktopClient().settingsVoiceTranscribe({
              audioBase64: arrayBufferToBase64(buf),
              mimeType: finalMime,
              language: voiceSettings.language
            });
            if (res.ok && res.text.trim()) {
              const curDraft = useDesktopStore.getState().composerDraft;
              setComposerDraft(appendDictationTranscript(curDraft, res.text));
              window.requestAnimationFrame(() => textareaRef.current?.focus());
            } else if (!res.text.trim()) {
              setVoiceError(isZh ? "未识别到有效语音内容" : "No speech detected in recording");
            }
          })
          .catch((err) => {
            setVoiceError(err instanceof Error ? err.message : String(err));
          })
          .finally(() => {
            setVoiceState("idle");
          });
      };

      setVoiceState("listening");
      recorder.start();
    } catch (err) {
      stopMediaResources();
      setVoiceState("idle");
      setVoiceError(err instanceof Error ? err.message : String(err));
    }
  };

  useEffect(() => {
    const onShortcutToggle = () => {
      if (!containerRef.current || containerRef.current.offsetParent === null) return;
      void handleToggleVoiceDictation();
    };
    window.addEventListener("equaxis:toggle-voice-dictation", onShortcutToggle);
    return () => window.removeEventListener("equaxis:toggle-voice-dictation", onShortcutToggle);
  });

  // Close menus on outside click
  useEffect(() => {
    const onPointerDown = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpenMenu(null);
      }
    };
    window.addEventListener("mousedown", onPointerDown);
    return () => window.removeEventListener("mousedown", onPointerDown);
  }, []);

  // Global Ctrl+U / Cmd+U file & image picker shortcut for visible composer
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (settingsOpen || commandPaletteOpen) return;
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "u") {
        if (!containerRef.current || containerRef.current.offsetParent === null) return;
        e.preventDefault();
        setOpenMenu(null);
        fileInputRef.current?.click();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [settingsOpen, commandPaletteOpen]);

  // Load MCP & connector policies when Connectors submenu opens
  useEffect(() => {
    if (openMenu !== "plus" || !connectorsSubmenuOpen) return;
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
  }, [openMenu, connectorsSubmenuOpen, cwd]);

  // Auto-resize single-line composer textarea cleanly
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    const nextHeight = Math.min(Math.max(el.scrollHeight, 32), 200);
    el.style.height = `${nextHeight}px`;
  }, [composerDraft, textareaRef]);

  const builtinCommands = useMemo<SlashCommandItem[]>(
    () => [
      {
        name: "code-review",
        description: isZh ? "审查工作区 Git 变更并提出改进建议" : "Review workspace Git diff",
        source: "builtin"
      },
      {
        name: "ultrareview",
        description: isZh
          ? "深度多维度代码审查（逻辑、并发、安全与性能）"
          : "Deep multi-angle review for bugs, security & performance",
        source: "builtin"
      },
      {
        name: "compact",
        description: isZh
          ? "压缩当前会话历史释放上下文窗口"
          : "Compact active conversation context",
        source: "builtin"
      },
      {
        name: "plan",
        description: isZh ? "切换到只读规划模式" : "Switch to read-only Plan mode",
        source: "builtin"
      }
    ],
    [isZh]
  );

  const allCommands = useMemo(() => {
    const merged = [...builtinCommands];
    for (const cmd of slashCommands) {
      if (!merged.some((b) => b.name === cmd.name)) {
        merged.push(cmd);
      }
    }
    return merged;
  }, [builtinCommands, slashCommands]);

  const filteredCommands = useMemo(() => {
    if (!slashState.open) return [];
    const q = slashState.query.toLowerCase();
    return allCommands
      .filter((c) => c.name.toLowerCase().includes(q) || c.description.toLowerCase().includes(q))
      .slice(0, 10);
  }, [allCommands, slashState.open, slashState.query]);

  // Trigger Rust fs.search when @ query changes
  useEffect(() => {
    if (!atState.open || !cwd) return;
    let cancelled = false;
    const timer = window.setTimeout(() => {
      void getDesktopClient()
        .fsSearch({ root: cwd, query: atState.query, limit: 10 })
        .then((res) => {
          if (cancelled) return;
          setAtState((prev) => ({
            ...prev,
            matches: res.matches,
            elapsedMs: res.elapsedMs,
            totalScanned: res.totalScanned,
            selectedIdx: 0
          }));
        })
        .catch(() => undefined);
    }, 35);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [atState.open, atState.query, cwd]);

  const detectTriggers = (value: string, cursor: number) => {
    const before = value.slice(0, cursor);
    const atMatch = /(^|\s)@([^\s@]*)$/.exec(before);
    if (atMatch) {
      const query = atMatch[2] ?? "";
      const start = cursor - query.length - 1;
      setAtState((prev) => ({
        ...prev,
        open: true,
        start,
        end: cursor,
        query
      }));
      setSlashState((prev) => ({ ...prev, open: false }));
      return;
    }

    const slashMatch = /^\/([a-zA-Z0-9_-]*)$/.exec(before);
    if (slashMatch) {
      setSlashState({
        open: true,
        query: slashMatch[1] ?? "",
        selectedIdx: 0
      });
      setAtState((prev) => ({ ...prev, open: false }));
      return;
    }

    setAtState((prev) => (prev.open ? { ...prev, open: false } : prev));
    setSlashState((prev) => (prev.open ? { ...prev, open: false } : prev));
  };

  const applyAtMatch = (relPath: string) => {
    const before = composerDraft.slice(0, atState.start);
    const after = composerDraft.slice(atState.end);
    const next = `${before}@${relPath} ${after}`;
    setComposerDraft(next);
    setAtState((prev) => ({ ...prev, open: false }));
    window.requestAnimationFrame(() => textareaRef.current?.focus());
  };

  const applySlashCommand = (cmdName: string) => {
    setComposerDraft(`/${cmdName} `);
    setSlashState({ open: false, query: "", selectedIdx: 0 });
    window.requestAnimationFrame(() => textareaRef.current?.focus());
  };

  const triggerInsertSlash = () => {
    const el = textareaRef.current;
    const next =
      composerDraft.trim().length === 0 ? "/" : `/${composerDraft.replace(/^\/+/, "")}`;
    setComposerDraft(next);
    setOpenMenu(null);
    setSlashState({ open: true, query: "", selectedIdx: 0 });
    setAtState((prev) => ({ ...prev, open: false }));
    window.requestAnimationFrame(() => {
      el?.focus();
      el?.setSelectionRange(next.length, next.length);
    });
  };

  const ingestFiles = async (fileList: File[]) => {
    if (fileList.length === 0) return;
    const client = getDesktopClient();
    const res = await readBrowserFilesToAttachments(fileList, attachments, locale, {
      resolveFilePath: (file) => client.getPathForFile?.(file) ?? null
    });
    if (res.added.length > 0) {
      setAttachments((prev) => [...prev, ...res.added]);
    }
    if (res.errors.length > 0) {
      setAttachmentErrors(res.errors);
    } else {
      setAttachmentErrors([]);
    }
    window.requestAnimationFrame(() => textareaRef.current?.focus());
  };

  const addFolderByPath = (rawPath: string) => {
    const trimmed = rawPath.trim();
    if (!trimmed) return;
    setAttachments((prev) => {
      if (prev.some((a) => a.kind === "folder" && a.path.toLowerCase() === trimmed.toLowerCase())) {
        return prev;
      }
      return [
        ...prev,
        {
          id: `att-dir-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          kind: "folder",
          name: extractFolderDisplayName(trimmed),
          path: trimmed
        }
      ];
    });
    setFolderPathDraft("");
    setFolderInputOpen(false);
    setOpenMenu(null);
    setAttachmentErrors([]);
    window.requestAnimationFrame(() => textareaRef.current?.focus());
  };

  const handleAddFolderAction = async () => {
    try {
      const picked = await getDesktopClient().pickDirectory();
      if (picked) {
        addFolderByPath(picked);
        return;
      }
    } catch {
      // ignore picker errors and fall back to inline path input
    }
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

  const handlePaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const items = Array.from(e.clipboardData?.items ?? []);
    const pastedImages: File[] = [];
    for (const item of items) {
      if (item.kind === "file" && isSupportedImageMime(item.type)) {
        const f = item.getAsFile();
        if (f) pastedImages.push(f);
      }
    }
    if (pastedImages.length > 0) {
      e.preventDefault();
      void ingestFiles(pastedImages);
    }
  };

  const handleSubmit = async () => {
    const text = composerDraft.trim();
    const activeComments = mode === "chat" ? [] : reviewComments;
    if (!text && activeComments.length === 0 && attachments.length === 0) return;

    if (text === "/compact") {
      setComposerDraft("");
      await compactSession();
      onSubmitted?.();
      return;
    }
    if (text === "/plan") {
      setComposerDraft("");
      await setPermissionMode("plan");
      onSubmitted?.();
      return;
    }

    const promptImages = extractPromptImages(attachments);
    const displayAttachments = toChatMessageAttachments(attachments);
    const promptPrefix = formatAttachmentPromptPrefix(attachments);

    setComposerDraft("");
    setAttachments([]);
    setAttachmentErrors([]);
    setAtState((prev) => ({ ...prev, open: false }));
    setSlashState((prev) => ({ ...prev, open: false }));
    setOpenMenu(null);

    await sendPrompt(text, mode === "chat" ? [] : undefined, {
      images: promptImages.length > 0 ? promptImages : undefined,
      displayAttachments: displayAttachments.length > 0 ? displayAttachments : undefined,
      promptPrefix: promptPrefix || undefined
    });
    onSubmitted?.();
  };

  const handleComposerKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing) return;

    if (atState.open && atState.matches.length > 0) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setAtState((prev) => ({
          ...prev,
          selectedIdx: (prev.selectedIdx + 1) % prev.matches.length
        }));
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setAtState((prev) => ({
          ...prev,
          selectedIdx: (prev.selectedIdx - 1 + prev.matches.length) % prev.matches.length
        }));
        return;
      }
      if (e.key === "Enter" || e.key === "Tab") {
        e.preventDefault();
        const chosen = atState.matches[atState.selectedIdx];
        if (chosen) applyAtMatch(chosen.relPath);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        setAtState((prev) => ({ ...prev, open: false }));
        return;
      }
    }

    if (slashState.open && filteredCommands.length > 0) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setSlashState((prev) => ({
          ...prev,
          selectedIdx: (prev.selectedIdx + 1) % filteredCommands.length
        }));
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setSlashState((prev) => ({
          ...prev,
          selectedIdx: (prev.selectedIdx - 1 + filteredCommands.length) % filteredCommands.length
        }));
        return;
      }
      if (e.key === "Enter" || e.key === "Tab") {
        e.preventDefault();
        const chosen = filteredCommands[slashState.selectedIdx];
        if (chosen) applySlashCommand(chosen.name);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        setSlashState((prev) => ({ ...prev, open: false }));
        return;
      }
    }

    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      if (!isRunning) {
        void handleSubmit();
      }
    }
  };

  const handleCreateWorktree = async (e: React.FormEvent) => {
    e.preventDefault();
    const branch = wtBranch.trim();
    if (!branch || !cwd || creatingWt) return;
    setCreatingWt(true);
    setWtResultNote(null);
    try {
      const res = await getDesktopClient().gitWorktreeCreate({
        cwd,
        branch,
        includeSync: wtIncludeSync
      });
      setWtBranch("");
      if (res.copiedIncludes.length > 0) {
        setWtResultNote(
          isZh
            ? `已同步 ${res.copiedIncludes.join(", ")}`
            : `Synced ${res.copiedIncludes.join(", ")}`
        );
      }
      if (res.path) {
        await switchWorkspace(res.path);
      } else {
        await refreshGit(cwd);
      }
      setOpenMenu(null);
    } catch (err) {
      setWtResultNote(err instanceof Error ? err.message : String(err));
    } finally {
      setCreatingWt(false);
    }
  };

  const activeModelObj = models.find(
    (m) => activeModel && m.provider === activeModel.provider && m.id === activeModel.id
  );
  const modelShortName = activeModelObj?.name || activeModel?.id || "Default";
  const providerName = activeModelObj?.provider || activeModel?.provider || "";
  const modelLabel =
    providerName && !modelShortName.toLowerCase().includes(providerName.toLowerCase())
      ? `${modelShortName} · ${providerName}`
      : modelShortName;
  const thinkingMeta = THINKING_LABELS[thinkingLevel] ?? { en: thinkingLevel, zh: thinkingLevel };
  const thinkingLabel = isZh ? thinkingMeta.zh : thinkingMeta.en;

  const contextUsage = useMemo(
    () =>
      estimateSessionContextUsage({
        messages: activeMessages,
        globalInstructions: settings.profile.globalInstructions,
        coworkInstructions: settings.cowork.globalInstructions,
        draft: composerDraft,
        attachments,
        contextWindow: activeModelObj?.contextWindow
      }),
    [
      activeMessages,
      settings.profile.globalInstructions,
      settings.cowork.globalInstructions,
      composerDraft,
      attachments,
      activeModelObj?.contextWindow
    ]
  );

  const ringRadius = 6.5;
  const ringCircumference = 2 * Math.PI * ringRadius;
  const visibleArcPercent =
    contextUsage.usedTokens > 0 ? Math.max(5, contextUsage.percent) : 0;
  const ringDashOffset =
    ringCircumference - (visibleArcPercent / 100) * ringCircumference;
  const ringColor =
    contextUsage.percent >= 90
      ? "var(--status-danger)"
      : contextUsage.percent >= 75
        ? "var(--status-warn)"
        : "var(--accent-primary)";

  const folderName = cwd ? cwd.split(/[/\\]/).filter(Boolean).pop() ?? cwd : "Workspace";
  const branchLabel = gitStatus?.isRepo
    ? gitStatus.branch || "HEAD"
    : isZh
      ? "非 Git"
      : "No Git";

  const envLabel =
    executionEnv === "cloud"
      ? "Cloud"
      : executionEnv === "ssh"
        ? `SSH: ${selectedSshHost || "host"}`
        : "Local";

  const activeComments = mode === "chat" ? [] : reviewComments;
  const canSubmit = Boolean(
    composerDraft.trim() || activeComments.length > 0 || attachments.length > 0
  );
  const hasTopStrip = attachments.length > 0 || activeComments.length > 0;

  return (
    <div
      ref={containerRef}
      data-testid="composer-root"
      className={`@container relative mx-auto w-full ${widthClass} ${className}`}
    >
      {/* Hidden File/Photo Input for Add files or photos & Ctrl+U */}
      <input
        ref={fileInputRef}
        type="file"
        multiple
        className="hidden"
        onChange={(e) => {
          const selected = Array.from(e.target.files ?? []);
          e.target.value = "";
          void ingestFiles(selected);
        }}
      />

      {/* Permission Rejection / Notice Pill */}
      {permissionNotice && (
        <div className="mb-2 flex items-center justify-between gap-2 rounded-xl border border-[var(--status-danger)]/35 bg-[var(--status-danger-soft)] px-3 py-1.5 text-[11.5px] text-[var(--status-danger)]">
          <span className="truncate">{permissionNotice}</span>
          <button
            type="button"
            onClick={clearPermissionNotice}
            className="rounded p-0.5 opacity-80 hover:opacity-100"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {/* Composer Card Anchor Wrapper (keeps all upward popovers cleanly above input strip) */}
      <div className="relative">
      {/* @ Rust File Search Popover */}
      {atState.open && (
        <div
          className="absolute bottom-full left-0 z-50 mb-2 w-full max-w-xl overflow-hidden rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)]"
          style={{ boxShadow: "var(--shadow-popover)" }}
        >
          <div className="flex items-center justify-between border-b border-[var(--border-subtle)] bg-[var(--bg-chrome)] px-3 py-1.5 text-[11px] text-[var(--text-secondary)]">
            <span className="font-mono text-[var(--text-primary)]">@{atState.query || "..."}</span>
            <span className="tabular-nums font-mono text-[10.5px] text-[var(--accent-primary)]">
              {translate(locale, "rustSearchTiming")}: {atState.elapsedMs.toFixed(1)}ms ·{" "}
              {atState.matches.length} {translate(locale, "matchesCount")}
            </span>
          </div>
          <div className="max-h-56 overflow-y-auto p-1">
            {atState.matches.length === 0 ? (
              <div className="px-3 py-2.5 text-[11.5px] text-[var(--text-muted)]">
                {translate(locale, "noMatches")}
              </div>
            ) : (
              atState.matches.map((m, idx) => (
                <button
                  key={m.relPath}
                  type="button"
                  onClick={() => applyAtMatch(m.relPath)}
                  className={`flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left font-mono text-[11.5px] transition-colors ${
                    idx === atState.selectedIdx
                      ? "bg-[var(--bg-active)] text-[var(--text-primary)]"
                      : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
                  }`}
                >
                  <span className="flex items-center gap-2 truncate">
                    <FileCode className="h-3.5 w-3.5 shrink-0 text-[var(--accent-primary)]" />
                    <span className="truncate">{m.relPath}</span>
                  </span>
                  <span className="tabular-nums ml-2 shrink-0 text-[10px] text-[var(--text-muted)]">
                    {Number(m.score).toFixed(1)}
                  </span>
                </button>
              ))
            )}
          </div>
        </div>
      )}

      {/* / Slash Command Popover */}
      {slashState.open && (
        <div
          className="absolute bottom-full left-0 z-50 mb-2 w-full max-w-lg overflow-hidden rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)]"
          style={{ boxShadow: "var(--shadow-popover)" }}
        >
          <div className="max-h-56 overflow-y-auto p-1">
            {filteredCommands.length === 0 ? (
              <div className="px-3 py-2.5 text-[11.5px] text-[var(--text-muted)]">
                {translate(locale, "noMatches")}
              </div>
            ) : (
              filteredCommands.map((cmd, idx) => (
                <button
                  key={cmd.name}
                  type="button"
                  onClick={() => applySlashCommand(cmd.name)}
                  className={`flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left transition-colors ${
                    idx === slashState.selectedIdx
                      ? "bg-[var(--bg-active)] text-[var(--text-primary)]"
                      : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
                  }`}
                >
                  <div className="min-w-0">
                    <div className="font-mono text-[12px] font-semibold text-[var(--accent-primary)]">
                      /{cmd.name}
                    </div>
                    <div className="truncate text-[11px] text-[var(--text-muted)]">
                      {cmd.description}
                    </div>
                  </div>
                  <span className="shrink-0 rounded border border-[var(--border-subtle)] px-1.5 py-0.5 font-mono text-[9.5px] text-[var(--text-muted)]">
                    {cmd.source}
                  </span>
                </button>
              ))
            )}
          </div>
        </div>
      )}

      {/* Main Claude-style Single-Row Composer Input Strip */}
      <div
        data-testid="composer-card"
        onDragEnter={(e) => {
          if (e.dataTransfer?.types?.includes("Files")) {
            e.preventDefault();
            dragDepthRef.current += 1;
            setIsDraggingFiles(true);
          }
        }}
        onDragOver={(e) => {
          if (e.dataTransfer?.types?.includes("Files")) {
            e.preventDefault();
            e.dataTransfer.dropEffect = "copy";
          }
        }}
        onDragLeave={() => {
          dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
          if (dragDepthRef.current === 0) {
            setIsDraggingFiles(false);
          }
        }}
        onDrop={(e) => {
          dragDepthRef.current = 0;
          setIsDraggingFiles(false);
          const dropped = Array.from(e.dataTransfer?.files ?? []);
          if (dropped.length > 0) {
            e.preventDefault();
            void ingestFiles(dropped);
          }
        }}
        className={`relative mx-auto w-full ${widthClass} rounded-2xl border bg-[var(--bg-input)] transition-colors ${
          isDraggingFiles
            ? "border-dashed border-[var(--accent-primary)] bg-[var(--accent-soft)]"
            : "border-[var(--border-strong)] focus-within:border-[var(--border-focus)]"
        }`}
      >
        {/* Attachment Chips & Code Review Comments Strip */}
        {hasTopStrip && (
          <div className="flex flex-wrap items-center gap-1.5 border-b border-[var(--border-subtle)] px-3 py-2">
            {attachments.map((att) =>
              att.kind === "image" ? (
                <div
                  key={att.id}
                  data-testid="composer-attachment-chip"
                  className="inline-flex max-w-[200px] items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] py-1 pl-1 pr-1.5 text-[11px] text-[var(--text-primary)]"
                >
                  <img
                    src={att.previewUrl}
                    alt={att.name}
                    className="h-7 w-7 shrink-0 rounded-md object-cover"
                  />
                  <span className="truncate font-medium">{att.name}</span>
                  <button
                    type="button"
                    onClick={() =>
                      setAttachments((prev) => prev.filter((item) => item.id !== att.id))
                    }
                    className="rounded p-0.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                  >
                    <X className="h-3 w-3" />
                  </button>
                </div>
              ) : att.kind === "folder" ? (
                <div
                  key={att.id}
                  data-testid="composer-attachment-chip"
                  title={att.path}
                  className="inline-flex max-w-[220px] items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 text-[11px] text-[var(--text-primary)]"
                >
                  <Folder className="h-3.5 w-3.5 shrink-0 text-[var(--accent-primary)]" />
                  <span className="truncate font-medium">{att.name}</span>
                  <button
                    type="button"
                    onClick={() =>
                      setAttachments((prev) => prev.filter((item) => item.id !== att.id))
                    }
                    className="rounded p-0.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                  >
                    <X className="h-3 w-3" />
                  </button>
                </div>
              ) : att.kind === "file-ref" ? (
                <div
                  key={att.id}
                  data-testid="composer-attachment-chip"
                  title={att.path}
                  className="inline-flex max-w-[280px] items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 text-[11px] text-[var(--text-primary)]"
                >
                  <Paperclip className="h-3.5 w-3.5 shrink-0 text-[var(--accent-primary)]" />
                  <span className="truncate font-medium">{att.name}</span>
                  <span className="shrink-0 font-mono text-[10px] text-[var(--text-muted)]">
                    {formatByteSize(att.size)}
                  </span>
                  <span className="shrink-0 rounded bg-[var(--bg-chrome)] px-1 py-0.5 text-[9.5px] text-[var(--text-muted)]">
                    {isZh ? "本地路径" : "Local path"}
                  </span>
                  <button
                    type="button"
                    onClick={() =>
                      setAttachments((prev) => prev.filter((item) => item.id !== att.id))
                    }
                    className="rounded p-0.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                  >
                    <X className="h-3 w-3" />
                  </button>
                </div>
              ) : (
                <div
                  key={att.id}
                  data-testid="composer-attachment-chip"
                  title={att.path ?? att.name}
                  className="inline-flex max-w-[240px] items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 text-[11px] text-[var(--text-primary)]"
                >
                  <FileText className="h-3.5 w-3.5 shrink-0 text-[var(--accent-primary)]" />
                  <span className="truncate font-medium">{att.name}</span>
                  <span className="shrink-0 font-mono text-[10px] text-[var(--text-muted)]">
                    {formatByteSize(att.size)}
                  </span>
                  <button
                    type="button"
                    onClick={() =>
                      setAttachments((prev) => prev.filter((item) => item.id !== att.id))
                    }
                    className="rounded p-0.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                  >
                    <X className="h-3 w-3" />
                  </button>
                </div>
              )
            )}

            {activeComments.map((rc) => (
              <span
                key={rc.id}
                title={rc.body}
                className="inline-flex max-w-[240px] items-center gap-1 rounded-lg border border-[var(--accent-primary)]/35 bg-[var(--accent-soft)] px-2 py-1 text-[11px] text-[var(--text-primary)]"
              >
                <span className="truncate font-mono text-[10.5px] text-[var(--accent-primary)]">
                  {rc.filePath}:{rc.line}
                </span>
                <span className="truncate text-[var(--text-secondary)]">{rc.body}</span>
                <button
                  type="button"
                  onClick={() => removeReviewComment(rc.id)}
                  className="ml-0.5 rounded text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                >
                  <X className="h-3 w-3" />
                </button>
              </span>
            ))}

            {activeComments.length > 0 && (
              <button
                type="button"
                onClick={clearReviewComments}
                className="ml-auto text-[10.5px] text-[var(--text-muted)] hover:text-[var(--status-danger)]"
              >
                {translate(locale, "clearAll")}
              </button>
            )}
          </div>
        )}

        {/* Primary Input Row: [ + ] [ textarea ] [ ↵ ] */}
        <div className="flex items-end gap-1.5 px-2 py-1.5">
          {/* Left + Menu Trigger */}
          <div className="relative shrink-0">
            <button
              type="button"
              data-testid="composer-plus-btn"
              onClick={() => setOpenMenu(openMenu === "plus" ? null : "plus")}
              title={isZh ? "插入附件、文件夹、命令或连接器" : "Add files, folders, commands or connectors"}
              aria-expanded={openMenu === "plus"}
              className={`flex h-8 w-8 items-center justify-center rounded-lg transition-colors ${
                openMenu === "plus"
                  ? "bg-[var(--bg-active)] text-[var(--text-primary)]"
                  : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              }`}
            >
              <Plus className="h-4 w-4" />
            </button>

            {/* Claude-style + Popover Menu */}
            {openMenu === "plus" && (
              <div
                data-testid="composer-plus-menu"
                role="menu"
                className="eq-modal-enter absolute bottom-full left-0 z-50 mb-2 w-60 rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)] p-1.5 text-[12.5px] text-[var(--text-primary)]"
                style={{ boxShadow: "var(--shadow-popover)" }}
              >
                <button
                  type="button"
                  data-testid="plus-add-files"
                  onClick={() => {
                    setOpenMenu(null);
                    fileInputRef.current?.click();
                  }}
                  className="flex w-full items-center justify-between rounded-lg px-2.5 py-2 text-left transition-colors hover:bg-[var(--bg-hover)]"
                >
                  <span className="flex items-center gap-2.5">
                    <Paperclip className="h-4 w-4 shrink-0 text-[var(--text-secondary)]" />
                    <span>{isZh ? "添加文件或图片" : "Add files or photos"}</span>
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
                  <span>{isZh ? "添加文件夹" : "Add folder"}</span>
                </button>

                {folderInputOpen && (
                  <div
                    data-testid="plus-folder-input-panel"
                    className="my-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-chrome)] p-2"
                  >
                    <form
                      onSubmit={(e) => {
                        e.preventDefault();
                        addFolderByPath(folderPathDraft);
                      }}
                      className="flex items-center gap-1"
                    >
                      <input
                        autoFocus
                        value={folderPathDraft}
                        onChange={(e) => setFolderPathDraft(e.target.value)}
                        placeholder={isZh ? "输入目录路径..." : "Folder path..."}
                        className="h-7 min-w-0 flex-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2 font-mono text-[11px] text-[var(--text-primary)] outline-none focus:border-[var(--border-focus)]"
                      />
                      <button
                        type="submit"
                        disabled={!folderPathDraft.trim()}
                        className="h-7 shrink-0 rounded-md bg-[var(--accent-primary)] px-2 text-[11px] font-medium text-[var(--accent-ink)] hover:bg-[var(--accent-hover)] disabled:opacity-45"
                      >
                        {isZh ? "添加" : "Add"}
                      </button>
                    </form>
                    {recentWorkspaces.length > 0 && (
                      <div className="mt-1.5 max-h-24 space-y-0.5 overflow-y-auto">
                        {recentWorkspaces.slice(0, 4).map((ws) => (
                          <button
                            key={ws}
                            type="button"
                            onClick={() => addFolderByPath(ws)}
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
                  onClick={triggerInsertSlash}
                  className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors hover:bg-[var(--bg-hover)]"
                >
                  <span
                    aria-hidden="true"
                    className="inline-flex h-[15px] w-[15px] shrink-0 items-center justify-center rounded-[4px] border border-[var(--text-secondary)] font-mono text-[10px] leading-none text-[var(--text-secondary)]"
                  >
                    /
                  </span>
                  <span>{isZh ? "斜杠命令" : "Slash commands"}</span>
                </button>

                <div
                  className="relative"
                  onMouseEnter={handleConnectorsMouseEnter}
                  onMouseLeave={handleConnectorsMouseLeave}
                >
                  <button
                    type="button"
                    data-testid="plus-connectors"
                    onClick={() => {
                      clearConnectorsTimers();
                      setConnectorsSubmenuOpen((v) => !v);
                    }}
                    aria-expanded={connectorsSubmenuOpen}
                    className={`flex w-full items-center justify-between rounded-lg px-2.5 py-2 text-left transition-colors ${
                      connectorsSubmenuOpen
                        ? "bg-[var(--bg-hover)]"
                        : "hover:bg-[var(--bg-hover)]"
                    }`}
                  >
                    <span className="flex items-center gap-2.5">
                      <Blocks className="h-4 w-4 shrink-0 text-[var(--text-secondary)]" />
                      <span>{isZh ? "连接器" : "Connectors"}</span>
                    </span>
                    <ChevronRight className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                  </button>

                  {connectorsSubmenuOpen && (
                    <div className="pt-1 @[540px]:absolute @[540px]:bottom-0 @[540px]:left-full @[540px]:z-50 @[540px]:pl-2 @[540px]:pt-0">
                      <div
                        data-testid="composer-connectors-submenu"
                        className="eq-modal-enter rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)] p-1.5 text-[12px] @[540px]:w-64"
                        style={{ boxShadow: "var(--shadow-popover)" }}
                      >
                      <div className="max-h-72 space-y-1 overflow-y-auto">
                        <div className="px-2 pt-1 text-[10px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                          MCP Servers
                        </div>
                        {loadingConnectors && !mcpConfig ? (
                          <div className="px-2 py-1 text-[11px] text-[var(--text-muted)]">
                            {isZh ? "加载中..." : "Loading..."}
                          </div>
                        ) : !mcpConfig || mcpConfig.servers.length === 0 ? (
                          <div className="px-2 py-1 text-[11px] text-[var(--text-muted)]">
                            {isZh ? "暂无外部 MCP 服务" : "No MCP servers configured"}
                          </div>
                        ) : (
                          mcpConfig.servers.map((srv) => (
                            <button
                              key={srv.name}
                              type="button"
                              disabled={savingConnectorKey === `mcp:${srv.name}`}
                              onClick={() => void toggleMcpServer(srv.name)}
                              className="flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left hover:bg-[var(--bg-hover)] disabled:opacity-60"
                            >
                              <span className="flex min-w-0 items-center gap-2">
                                <span
                                  className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                                    srv.enabled
                                      ? "bg-[var(--status-ok)]"
                                      : "bg-[var(--text-muted)]"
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
                          {isZh ? "内置能力" : "Built-in tools"}
                        </div>
                        {BUILTIN_CONNECTOR_ITEMS.map((item) => {
                          const enabled = connectorPolicies[item.id] !== "block";
                          return (
                            <button
                              key={item.id}
                              type="button"
                              disabled={savingConnectorKey === item.id}
                              onClick={() => void toggleBuiltinConnector(item.id)}
                              className="flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left hover:bg-[var(--bg-hover)] disabled:opacity-60"
                            >
                              <span className="flex min-w-0 items-center gap-2">
                                <span
                                  className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                                    enabled ? "bg-[var(--status-ok)]" : "bg-[var(--text-muted)]"
                                  }`}
                                />
                                <span className="truncate text-[var(--text-primary)]">
                                  {isZh ? item.labelZh : item.labelEn}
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
                          setOpenMenu(null);
                          openSettingsAt("connectors");
                        }}
                        className="flex w-full items-center justify-between rounded-lg px-2 py-1.5 text-left text-[11.5px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                      >
                        <span>{isZh ? "管理连接器…" : "Manage connectors…"}</span>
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
                    setOpenMenu(null);
                    openSettingsAt("plugins");
                  }}
                  className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors hover:bg-[var(--bg-hover)]"
                >
                  <Plug className="h-4 w-4 shrink-0 text-[var(--text-secondary)]" />
                  <span>{isZh ? "添加插件" : "Add plugins"}</span>
                </button>
              </div>
            )}
          </div>

          {/* Middle Expanding Single-Line Textarea */}
          <textarea
            ref={textareaRef}
            data-testid="composer-textarea"
            rows={1}
            value={composerDraft}
            onChange={(e) => {
              const val = e.target.value;
              setComposerDraft(val);
              detectTriggers(val, e.target.selectionStart ?? val.length);
            }}
            onFocus={() => setOpenMenu(null)}
            onKeyDown={handleComposerKeyDown}
            onPaste={handlePaste}
            placeholder={placeholder ?? translate(locale, "composerPlaceholder")}
            className="max-h-[200px] min-h-[32px] flex-1 resize-none bg-transparent py-1 text-[13.5px] leading-[22px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] outline-none"
          />

          {/* Right Voice Dictation + Enter Send ↵ / Stop Button */}
          {voiceSettings.enabled && (
            <button
              type="button"
              data-testid="composer-voice-btn"
              onClick={() => void handleToggleVoiceDictation()}
              disabled={voiceState === "transcribing"}
              aria-pressed={voiceState === "listening"}
              title={
                voiceState === "listening"
                  ? isZh
                    ? "点击停止语音听写"
                    : "Stop voice dictation"
                  : voiceState === "transcribing"
                    ? isZh
                      ? "正在转写语音..."
                      : "Transcribing speech..."
                    : `${isZh ? "语音听写" : "Voice dictation"} (${formatShortcutForDisplay(settings.shortcuts.toggleVoiceDictation || "Mod+Shift+M")})`
              }
              className={`relative flex h-8 w-8 shrink-0 items-center justify-center rounded-lg transition-colors ${
                voiceState === "listening"
                  ? "bg-[var(--status-danger-soft)] text-[var(--status-danger)] ring-1 ring-[var(--status-danger)]/45"
                  : voiceState === "transcribing"
                    ? "bg-[var(--accent-soft)] text-[var(--accent-primary)]"
                    : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              }`}
            >
              {voiceState === "transcribing" ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : voiceState === "listening" ? (
                <>
                  <MicOff className="h-3.5 w-3.5" />
                  <span className="absolute top-1 right-1 h-1.5 w-1.5 animate-ping rounded-full bg-[var(--status-danger)]" />
                </>
              ) : (
                <Mic className="h-3.5 w-3.5" />
              )}
            </button>
          )}

          {isRunning ? (
            <button
              type="button"
              data-testid="composer-stop-btn"
              onClick={() => void abortAgent()}
              title={translate(locale, "stop")}
              aria-label={translate(locale, "stop")}
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-[var(--accent-primary)] text-[var(--accent-ink)] transition-colors hover:bg-[var(--accent-hover)]"
            >
              <Square className="h-3.5 w-3.5 fill-current" />
            </button>
          ) : (
            <button
              type="button"
              data-testid="composer-send-btn"
              onClick={() => void handleSubmit()}
              disabled={!canSubmit}
              title={translate(locale, "send")}
              aria-label={translate(locale, "send")}
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)] disabled:cursor-not-allowed disabled:text-[var(--text-muted)] disabled:opacity-45"
            >
              <CornerDownLeft className="h-4 w-4" />
            </button>
          )}
        </div>
      </div>

        {/* Footer-Triggered Popovers (anchored above composer card so they never obscure input) */}
        {showEnvBar && openMenu === "env" && (
          <div
            className="absolute bottom-full left-0 z-50 mb-2 w-72 rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)] p-2 text-[var(--text-primary)]"
            style={{ boxShadow: "var(--shadow-popover)" }}
          >
            <div className="mb-1 px-2 py-0.5 text-[10.5px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
              {isZh ? "运行环境" : "Execution Environment"}
            </div>

            <button
              type="button"
              onClick={() => {
                setExecutionEnv("local");
                setOpenMenu(null);
              }}
              className={`flex w-full items-center justify-between rounded-lg px-2.5 py-2 text-left transition-colors ${
                executionEnv === "local"
                  ? "bg-[var(--bg-active)] text-[var(--text-primary)]"
                  : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
              }`}
            >
              <div className="flex items-center gap-2">
                <Laptop className="h-3.5 w-3.5 text-[var(--text-secondary)]" />
                <div>
                  <div className="text-[12px] font-medium text-[var(--text-primary)]">
                    Local
                  </div>
                  <div className="text-[10.5px] text-[var(--text-muted)]">
                    {isZh ? "本机 Rust 原生引擎与沙箱" : "Local workspace & Rust engine"}
                  </div>
                </div>
              </div>
              {executionEnv === "local" && (
                <Check className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
              )}
            </button>

            <button
              type="button"
              onClick={() => {
                setExecutionEnv("cloud");
                setOpenMenu(null);
              }}
              className={`mt-0.5 flex w-full items-center justify-between rounded-lg px-2.5 py-2 text-left transition-colors ${
                executionEnv === "cloud"
                  ? "bg-[var(--bg-active)] text-[var(--text-primary)]"
                  : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
              }`}
            >
              <div className="flex items-center gap-2">
                <Cloud className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
                <div>
                  <div className="text-[12px] font-medium text-[var(--text-primary)]">
                    Cloud (Managed/Self-hosted)
                  </div>
                  <div className="text-[10.5px] text-[var(--text-muted)]">
                    {isZh
                      ? "托管容器 / 远端 Equaxis 节点"
                      : "Managed or self-hosted Equaxis runner"}
                  </div>
                </div>
              </div>
              {executionEnv === "cloud" && (
                <Check className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
              )}
            </button>

            <div className="mt-2 border-t border-[var(--border-subtle)] pt-2">
              <div className="mb-1 flex items-center justify-between px-2">
                <span className="text-[10.5px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                  SSH (~/.ssh/config)
                </span>
                <button
                  type="button"
                  onClick={() => void refreshSshHosts()}
                  className="rounded p-0.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                  title={translate(locale, "settingsSshRefresh")}
                >
                  <RefreshCw className="h-3 w-3" />
                </button>
              </div>

              {sshHosts.length === 0 ? (
                <div className="px-2 py-1.5 text-[11px] text-[var(--text-muted)]">
                  {translate(locale, "settingsSshEmpty")}
                </div>
              ) : (
                <div className="max-h-36 space-y-0.5 overflow-y-auto">
                  {sshHosts.map((host) => {
                    const selected =
                      executionEnv === "ssh" && selectedSshHost === host.alias;
                    return (
                      <button
                        key={host.alias}
                        type="button"
                        onClick={() => {
                          setSelectedSshHost(host.alias);
                          setExecutionEnv("ssh");
                          setOpenMenu(null);
                        }}
                        className={`flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left transition-colors ${
                          selected
                            ? "bg-[var(--bg-active)] text-[var(--text-primary)]"
                            : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
                        }`}
                      >
                        <div className="min-w-0">
                          <div className="truncate font-mono text-[11.5px] font-medium text-[var(--text-primary)]">
                            {host.alias}
                          </div>
                          {(host.hostName || host.user) && (
                            <div className="truncate font-mono text-[10px] text-[var(--text-muted)]">
                              {host.user ? `${host.user}@` : ""}
                              {host.hostName || ""}
                              {host.port ? `:${host.port}` : ""}
                            </div>
                          )}
                        </div>
                        {selected && (
                          <Check className="h-3.5 w-3.5 shrink-0 text-[var(--accent-primary)]" />
                        )}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        )}

        {showEnvBar && openMenu === "dir" && (
          <div
            className="absolute bottom-full left-0 z-50 mb-2 w-[360px] rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)] p-3 text-[var(--text-primary)]"
            style={{ boxShadow: "var(--shadow-popover)" }}
          >
            <div className="mb-2 flex items-center justify-between">
              <span className="text-[11px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                {translate(locale, "switchWorkspace")}
              </span>
              <button
                type="button"
                onClick={async () => {
                  await pickWorkspaceDirectory();
                  setOpenMenu(null);
                }}
                className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-primary)] hover:border-[var(--accent-primary)]/50"
              >
                <FolderOpen className="h-3 w-3 text-[var(--accent-primary)]" />
                {translate(locale, "pickDirectory")}
              </button>
            </div>

            <form
              onSubmit={async (e) => {
                e.preventDefault();
                if (!pathDraft.trim()) return;
                await switchWorkspace(pathDraft);
                setOpenMenu(null);
              }}
              className="flex items-center gap-1.5"
            >
              <input
                value={pathDraft}
                onChange={(e) => setPathDraft(e.target.value)}
                placeholder={translate(locale, "enterPathPlaceholder")}
                className="h-8 flex-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2.5 font-mono text-[11.5px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-primary)]"
              />
              <button
                type="submit"
                className="h-8 rounded-lg bg-[var(--accent-primary)] px-3 text-[11.5px] font-medium text-[var(--accent-ink)] hover:bg-[var(--accent-hover)]"
              >
                {translate(locale, "applyPath")}
              </button>
            </form>

            {recentWorkspaces.length > 0 && (
              <div className="mt-3">
                <div className="mb-1 text-[10.5px] font-medium text-[var(--text-muted)]">
                  {translate(locale, "recentWorkspaces")}
                </div>
                <div className="max-h-40 space-y-0.5 overflow-y-auto">
                  {recentWorkspaces.map((item) => (
                    <button
                      key={item}
                      type="button"
                      onClick={async () => {
                        await switchWorkspace(item);
                        setOpenMenu(null);
                      }}
                      className={`flex w-full items-center justify-between rounded-lg px-2 py-1.5 text-left font-mono text-[11px] transition-colors ${
                        item === cwd
                          ? "bg-[var(--bg-active)] text-[var(--text-primary)]"
                          : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                      }`}
                    >
                      <span className="truncate">{item}</span>
                      {item === cwd && (
                        <Check className="ml-2 h-3 w-3 shrink-0 text-[var(--accent-primary)]" />
                      )}
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}

        {showEnvBar && openMenu === "branch" && (
          <div
            className="absolute bottom-full left-0 z-50 mb-2 w-[380px] rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)] p-3 text-[var(--text-primary)]"
            style={{ boxShadow: "var(--shadow-popover)" }}
          >
            <form
              onSubmit={handleCreateWorktree}
              className="mb-2.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-chrome)] p-2.5"
            >
              <div className="mb-1.5 flex items-center gap-1.5 text-[11px] font-semibold text-[var(--text-primary)]">
                <GitFork className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
                <span>
                  {isZh ? "创建新分支隔离 Worktree" : "Create isolated branch worktree"}
                </span>
              </div>
              <div className="flex items-center gap-1.5">
                <input
                  value={wtBranch}
                  onChange={(e) => setWtBranch(e.target.value)}
                  placeholder={translate(locale, "branchNamePlaceholder")}
                  className="h-7 min-w-0 flex-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2 font-mono text-[11px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-primary)]"
                />
                <button
                  type="submit"
                  disabled={creatingWt || !wtBranch.trim() || !cwd}
                  className="h-7 shrink-0 rounded-lg bg-[var(--accent-primary)] px-2.5 text-[11px] font-medium text-[var(--accent-ink)] hover:bg-[var(--accent-hover)] disabled:opacity-45"
                >
                  {creatingWt ? "..." : translate(locale, "createBtn")}
                </button>
              </div>
              <label className="mt-2 flex cursor-pointer items-center gap-1.5 text-[10.5px] text-[var(--text-secondary)]">
                <input
                  type="checkbox"
                  checked={wtIncludeSync}
                  onChange={(e) => setWtIncludeSync(e.target.checked)}
                  className="accent-[var(--accent-primary)]"
                />
                <span>
                  {isZh
                    ? "自动按 .worktreeinclude 同步 .env 等忽略文件"
                    : "Auto-sync .env via .worktreeinclude"}
                </span>
              </label>
              {wtResultNote && (
                <div className="mt-1.5 text-[10.5px] text-[var(--accent-primary)]">
                  {wtResultNote}
                </div>
              )}
            </form>

            <div className="mb-1 flex items-center justify-between px-1">
              <span className="text-[10.5px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                {translate(locale, "worktreesTitle")} ({worktrees.length})
              </span>
            </div>

            {worktrees.length === 0 ? (
              <div className="px-2 py-2 text-[11px] text-[var(--text-muted)]">
                {translate(locale, "noWorktrees")}
              </div>
            ) : (
              <div className="max-h-44 space-y-1 overflow-y-auto">
                {worktrees.map((wt) => {
                  const isCurrent = wt.path.toLowerCase() === cwd.toLowerCase();
                  return (
                    <div
                      key={wt.path}
                      className={`group flex items-center justify-between gap-1.5 rounded-lg border px-2 py-1.5 text-[11.5px] transition-colors ${
                        isCurrent
                          ? "border-[var(--accent-primary)]/40 bg-[var(--bg-active)]"
                          : "border-transparent hover:bg-[var(--bg-hover)]"
                      }`}
                    >
                      <button
                        type="button"
                        onClick={async () => {
                          await switchWorkspace(wt.path);
                          setOpenMenu(null);
                        }}
                        className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
                      >
                        <span
                          title={
                            wt.dirty
                              ? translate(locale, "dirty")
                              : translate(locale, "clean")
                          }
                          className={`h-2 w-2 shrink-0 rounded-full ${
                            wt.dirty
                              ? "bg-[var(--status-warn)]"
                              : "bg-[var(--status-ok)]"
                          }`}
                        />
                        <span className="truncate font-mono text-[11px] font-medium text-[var(--text-primary)]">
                          {wt.branch || wt.head.slice(0, 7)}
                        </span>
                        {wt.isMain && (
                          <span className="rounded bg-[var(--bg-elevated)] px-1.5 py-0.2 text-[9.5px] text-[var(--text-muted)]">
                            {translate(locale, "mainWorktree")}
                          </span>
                        )}
                        {wt.changedCount > 0 && (
                          <span className="tabular-nums font-mono text-[10px] text-[var(--status-warn)]">
                            ({wt.changedCount})
                          </span>
                        )}
                      </button>

                      {!wt.isMain && (
                        <button
                          type="button"
                          onClick={() => void removeWorktree(wt.path, wt.dirty)}
                          title={translate(locale, "removeWorktree")}
                          className="rounded p-1 text-[var(--text-muted)] opacity-0 transition-opacity hover:bg-[var(--status-danger-soft)] hover:text-[var(--status-danger)] group-hover:opacity-100"
                        >
                          <Trash2 className="h-3 w-3" />
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {openMenu === "model" && (
          <div
            data-testid="composer-model-menu"
            className="eq-modal-enter absolute bottom-full right-0 z-50 mb-2 w-72 rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)] p-2.5"
            style={{ boxShadow: "var(--shadow-popover)" }}
          >
            <div className="mb-2.5">
              <div className="mb-1.5 px-1 text-[10.5px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                {translate(locale, "thinkingDepth")}
              </div>
              <div className="grid grid-cols-5 gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-chrome)] p-1">
                {THINKING_LEVELS.map((lv) => {
                  const active = thinkingLevel === lv;
                  const label = isZh ? THINKING_LABELS[lv].zh : THINKING_LABELS[lv].en;
                  return (
                    <button
                      key={lv}
                      type="button"
                      onClick={() => void setThinkingLevel(lv)}
                      className={`rounded-md py-1 text-[10.5px] font-medium transition-colors ${
                        active
                          ? "bg-[var(--accent-soft)] text-[var(--accent-primary)]"
                          : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                      }`}
                    >
                      {label}
                    </button>
                  );
                })}
              </div>
            </div>

            <div>
              <div className="mb-1 px-1 text-[10.5px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                {translate(locale, "modelLabel")}
              </div>
              <div className="max-h-52 space-y-0.5 overflow-y-auto">
                {models.length === 0 ? (
                  <div className="px-2 py-2 text-[11.5px] text-[var(--text-muted)]">
                    Default runtime model
                  </div>
                ) : (
                  models.map((m) => {
                    const selected =
                      activeModel?.provider === m.provider && activeModel?.id === m.id;
                    return (
                      <button
                        key={`${m.provider}/${m.id}`}
                        type="button"
                        onClick={async () => {
                          await setModel(m.provider, m.id);
                          setOpenMenu(null);
                        }}
                        className={`flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left text-[12px] transition-colors ${
                          selected
                            ? "bg-[var(--bg-active)] text-[var(--text-primary)]"
                            : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                        }`}
                      >
                        <div className="min-w-0">
                          <div className="truncate font-medium text-[var(--text-primary)]">
                            {m.name || m.id}
                          </div>
                          <div className="truncate font-mono text-[10px] text-[var(--text-muted)]">
                            {m.provider}
                            {m.contextWindow
                              ? ` · ${Math.round(m.contextWindow / 1000)}k`
                              : ""}
                          </div>
                        </div>
                        {selected && (
                          <Check className="h-3.5 w-3.5 shrink-0 text-[var(--accent-primary)]" />
                        )}
                      </button>
                    );
                  })
                )}
              </div>
              <div className="mt-1 border-t border-[var(--border-subtle)] pt-1">
                <button
                  type="button"
                  data-testid="composer-manage-models-btn"
                  onClick={() => {
                    setOpenMenu(null);
                    openSettingsAt("models");
                  }}
                  className="flex w-full items-center justify-between rounded-lg px-2 py-1.5 text-left text-[11.5px] font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                >
                  <span>{isZh ? "管理模型与服务商…" : "Manage models & providers…"}</span>
                  <ChevronRight className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                </button>
              </div>
            </div>
          </div>
        )}

        {openMenu === "perm" && (
          <div
            data-testid="composer-perm-menu"
            className="eq-modal-enter absolute bottom-full right-0 z-50 mb-2 w-[340px] rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)] p-2"
            style={{ boxShadow: "var(--shadow-popover)" }}
          >
            <div className="mb-1.5 flex items-center justify-between px-2 py-1">
              <span className="text-[11px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                {translate(locale, "permissionMode")}
              </span>
              <div className="flex items-center gap-1.5">
                {formatShortcutForDisplay(settings.shortcuts.cyclePermissionMode) && (
                  <kbd className="rounded border border-[var(--border-subtle)] bg-[var(--bg-chrome)] px-1.5 py-0.5 font-mono text-[9.5px] text-[var(--text-muted)]">
                    {formatShortcutForDisplay(settings.shortcuts.cyclePermissionMode)}
                  </kbd>
                )}
                <span
                  className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${
                    sandboxed
                      ? "bg-[var(--status-ok-soft)] text-[var(--status-ok)]"
                      : "bg-[var(--bg-elevated)] text-[var(--text-secondary)]"
                  }`}
                >
                  {sandboxed
                    ? translate(locale, "sandboxedBadge")
                    : translate(locale, "hostBadge")}
                </span>
              </div>
            </div>

            <div className="space-y-1">
              {PERMISSION_MODES.map((meta) => {
                const selected = meta.id === permissionMode;
                const bypassBlocked = Boolean(meta.requiresSandbox && !sandboxed);
                return (
                  <button
                    key={meta.id}
                    type="button"
                    disabled={bypassBlocked}
                    onClick={async () => {
                      await setPermissionMode(meta.id);
                      setOpenMenu(null);
                    }}
                    className={`flex w-full items-start gap-2.5 rounded-lg border px-2.5 py-2 text-left transition-colors ${
                      bypassBlocked
                        ? "cursor-not-allowed border-transparent opacity-45"
                        : selected
                          ? "border-[var(--accent-primary)]/45 bg-[var(--bg-active)]"
                          : "border-transparent hover:bg-[var(--bg-hover)]"
                    }`}
                  >
                    <div className="mt-0.5 shrink-0">
                      <ModeIcon mode={meta.id} />
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-[12px] font-semibold text-[var(--text-primary)]">
                          {getPermissionLabel(meta.id, locale)}
                        </span>
                        <div className="flex items-center gap-1">
                          {meta.readOnly && (
                            <span className="rounded bg-[var(--status-warn-soft)] px-1.5 py-0.5 text-[9.5px] font-medium text-[var(--status-warn)]">
                              READ-ONLY
                            </span>
                          )}
                          {meta.requiresSandbox && (
                            <span className="rounded bg-[var(--status-danger-soft)] px-1.5 py-0.5 text-[9.5px] font-medium text-[var(--status-danger)]">
                              SANDBOX ONLY
                            </span>
                          )}
                          {selected && (
                            <Check className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
                          )}
                        </div>
                      </div>
                      <p className="mt-0.5 text-[11px] leading-snug text-[var(--text-secondary)]">
                        {bypassBlocked
                          ? translate(locale, "sandboxOnlyBypass")
                          : isZh
                            ? meta.descriptionZh
                            : meta.description}
                      </p>
                    </div>
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {openMenu === "context" && (
          <div
            data-testid="composer-context-popover"
            className="eq-modal-enter absolute bottom-full right-0 z-50 mb-2 w-72 rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)] p-3 text-[12px] text-[var(--text-primary)]"
            style={{ boxShadow: "var(--shadow-popover)" }}
          >
            <div className="flex items-center justify-between">
              <span className="font-semibold">
                {isZh ? "上下文窗口" : "Context window"}
              </span>
              <span className="tabular-nums font-mono text-[11px] font-semibold text-[var(--text-secondary)]">
                {contextUsage.percent}%
              </span>
            </div>

            <div className="mt-1 tabular-nums font-mono text-[11.5px] text-[var(--text-secondary)]">
              {formatCompactTokens(contextUsage.usedTokens)} /{" "}
              {formatCompactTokens(contextUsage.contextWindow)} tokens
            </div>

            <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-[var(--bg-chrome)]">
              <div
                className="h-full rounded-full transition-all"
                style={{
                  width: `${Math.min(100, Math.max(visibleArcPercent, 2))}%`,
                  backgroundColor: ringColor
                }}
              />
            </div>

            <div className="mt-2.5 space-y-1 border-t border-[var(--border-subtle)] pt-2 text-[11px] text-[var(--text-secondary)]">
              <div className="flex justify-between">
                <span>{isZh ? "对话与工具记录" : "Messages & tools"}</span>
                <span className="tabular-nums font-mono">
                  {formatCompactTokens(contextUsage.messageTokens)}
                </span>
              </div>
              <div className="flex justify-between">
                <span>{isZh ? "系统与全局指令" : "System instructions"}</span>
                <span className="tabular-nums font-mono">
                  {formatCompactTokens(contextUsage.systemTokens)}
                </span>
              </div>
              <div className="flex justify-between">
                <span>{isZh ? "当前输入与附件" : "Draft & attachments"}</span>
                <span className="tabular-nums font-mono">
                  {formatCompactTokens(contextUsage.draftTokens)}
                </span>
              </div>
            </div>

            <div className="mt-2.5 flex items-center gap-1.5 border-t border-[var(--border-subtle)] pt-2">
              <button
                type="button"
                disabled={activeMessages.length === 0 || isRunning || compacting}
                onClick={async () => {
                  setCompacting(true);
                  try {
                    await compactSession();
                  } finally {
                    setCompacting(false);
                    setOpenMenu(null);
                  }
                }}
                className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-chrome)] px-2.5 py-1.5 text-[11.5px] font-medium text-[var(--text-primary)] hover:border-[var(--border-strong)] hover:bg-[var(--bg-hover)] disabled:cursor-not-allowed disabled:opacity-45"
              >
                <Minimize2 className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
                <span>
                  {compacting
                    ? isZh
                      ? "压缩中..."
                      : "Compacting..."
                    : isZh
                      ? "压缩上下文 (/compact)"
                      : "Compact (/compact)"}
                </span>
              </button>

              {mode === "code" && (
                <button
                  type="button"
                  onClick={() => {
                    setOpenMenu(null);
                    openPane("inspector");
                  }}
                  title={isZh ? "打开 Context 检查面板" : "Open Context inspector"}
                  className="inline-flex h-7 items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-chrome)] px-2 text-[11px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                >
                  <Layers className="h-3.5 w-3.5" />
                  <span>Context</span>
                </button>
              )}
            </div>
          </div>
        )}
      </div>

      {/* Voice Dictation Status / Error Banner */}
      {voiceError && (
        <div
          data-testid="composer-voice-error"
          className="mt-1.5 flex items-center justify-between gap-2 rounded-lg border border-[var(--status-warn)]/40 bg-[var(--status-warn-soft)] px-2.5 py-1 text-[11px] text-[var(--status-warn)]"
        >
          <span className="truncate">{voiceError}</span>
          <div className="flex shrink-0 items-center gap-2">
            <button
              type="button"
              onClick={() => {
                setVoiceError(null);
                openSettingsAt("system");
              }}
              className="font-medium underline"
            >
              {isZh ? "语音设置" : "Voice Settings"}
            </button>
            <button
              type="button"
              onClick={() => setVoiceError(null)}
              className="rounded p-0.5 hover:opacity-100"
            >
              <X className="h-3 w-3" />
            </button>
          </div>
        </div>
      )}

      {/* Attachment Read Error Banner */}
      {attachmentErrors.length > 0 && (
        <div className="mt-1.5 flex items-center justify-between gap-2 rounded-lg border border-[var(--status-danger)]/35 bg-[var(--status-danger-soft)] px-2.5 py-1 text-[11px] text-[var(--status-danger)]">
          <span className="truncate">{attachmentErrors[0]}</span>
          <button
            type="button"
            onClick={() => setAttachmentErrors([])}
            className="rounded p-0.5 hover:opacity-100"
          >
            <X className="h-3 w-3" />
          </button>
        </div>
      )}

      {/* Below-Composer Compact Metadata Bar */}
      <div className="mt-1.5 flex flex-wrap items-center justify-between gap-2 px-1 text-[12px]">
        {/* Left: Workspace Environment Controls (Code mode) or Spacer (Chat mode) */}
        {showEnvBar ? (
          <div className="flex flex-wrap items-center gap-1 text-[11.5px] text-[var(--text-muted)]">
            <button
              type="button"
              onClick={() => setOpenMenu(openMenu === "env" ? null : "env")}
              className="inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              {executionEnv === "cloud" ? (
                <Cloud className="h-3 w-3 text-[var(--accent-primary)]" />
              ) : executionEnv === "ssh" ? (
                <Server className="h-3 w-3 text-[var(--accent-primary)]" />
              ) : (
                <Laptop className="h-3 w-3" />
              )}
              <span>{envLabel}</span>
            </button>

            <span className="opacity-50">·</span>

            <button
              type="button"
              onClick={() => setOpenMenu(openMenu === "dir" ? null : "dir")}
              title={cwd || translate(locale, "switchWorkspace")}
              className="inline-flex h-6 max-w-[180px] items-center gap-1 rounded-md px-1.5 text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              <Folder className="h-3 w-3 shrink-0" />
              <span className="truncate">{folderName}</span>
            </button>

            <span className="opacity-50">·</span>

            <button
              type="button"
              onClick={() => setOpenMenu(openMenu === "branch" ? null : "branch")}
              className="inline-flex h-6 max-w-[180px] items-center gap-1 rounded-md px-1.5 text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              <GitBranch className="h-3 w-3 shrink-0" />
              <span className="truncate font-mono text-[11px]">{branchLabel}</span>
              {gitStatus?.dirty && (
                <span
                  title={translate(locale, "dirty")}
                  className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--status-warn)]"
                />
              )}
            </button>
          </div>
        ) : (
          <div />
        )}

        {/* Right Claude-style Metadata Strip: Model · Effort | Permission | Context Ring */}
        <div className="ml-auto flex shrink-0 items-center gap-2.5">
          <button
            type="button"
            data-testid="composer-model-btn"
            onClick={() => setOpenMenu(openMenu === "model" ? null : "model")}
            className="inline-flex h-6 max-w-[230px] items-center gap-1 rounded-md px-1.5 text-[12px] transition-colors hover:bg-[var(--bg-hover)]"
          >
            <span className="truncate font-medium text-[var(--text-primary)]">
              {modelLabel}
            </span>
            <span className="shrink-0 text-[var(--text-muted)]">{thinkingLabel}</span>
          </button>

          <button
            type="button"
            data-testid="composer-perm-btn"
            onClick={() => setOpenMenu(openMenu === "perm" ? null : "perm")}
            title={`${translate(locale, "permissionMode")} (${translate(locale, "shiftTabHint")})`}
            className={`inline-flex h-6 items-center gap-1 whitespace-nowrap rounded-md px-1.5 text-[12px] font-medium transition-colors ${
              permissionMode === "plan"
                ? "text-[var(--status-warn)] hover:bg-[var(--status-warn-soft)]"
                : permissionMode === "bypass"
                  ? "text-[var(--status-danger)] hover:bg-[var(--status-danger-soft)]"
                  : "text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
            }`}
          >
            <span>{getPermissionLabel(permissionMode, locale)}</span>
          </button>

          <button
            type="button"
            data-testid="composer-context-ring"
            onClick={() => setOpenMenu(openMenu === "context" ? null : "context")}
            aria-label={isZh ? "查看上下文窗口占用" : "View context window usage"}
            title={
              isZh
                ? `上下文 ${formatCompactTokens(contextUsage.usedTokens)} / ${formatCompactTokens(contextUsage.contextWindow)} (${contextUsage.percent}%)`
                : `Context ${formatCompactTokens(contextUsage.usedTokens)} / ${formatCompactTokens(contextUsage.contextWindow)} (${contextUsage.percent}%)`
            }
            className="flex h-6 w-6 items-center justify-center rounded-full transition-colors hover:bg-[var(--bg-hover)]"
          >
            <svg viewBox="0 0 18 18" className="h-[18px] w-[18px] -rotate-90">
              <circle
                cx="9"
                cy="9"
                r={ringRadius}
                fill="none"
                stroke="var(--border-strong)"
                strokeWidth="2"
              />
              {visibleArcPercent > 0 && (
                <circle
                  cx="9"
                  cy="9"
                  r={ringRadius}
                  fill="none"
                  stroke={ringColor}
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeDasharray={ringCircumference}
                  strokeDashoffset={ringDashOffset}
                />
              )}
            </svg>
          </button>
        </div>
      </div>
    </div>
  );
};

export const MessageAttachmentsList: React.FC<{
  attachments?: ChatMessageAttachment[];
}> = ({ attachments }) => {
  const locale = useDesktopStore((s) => s.locale);
  const isZh = locale === "zh";
  if (!attachments || attachments.length === 0) return null;
  return (
    <div className="mt-2 flex flex-wrap gap-1.5 border-t border-[var(--border-subtle)] pt-2">
      {attachments.map((att, idx) =>
        att.kind === "image" && att.previewUrl ? (
          <div
            key={`${att.name}-${idx}`}
            className="inline-flex max-w-[180px] items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] py-1 pl-1 pr-2 text-[11px] text-[var(--text-secondary)]"
          >
            <img
              src={att.previewUrl}
              alt={att.name}
              className="h-7 w-7 shrink-0 rounded-md object-cover"
            />
            <span className="truncate font-medium text-[var(--text-primary)]">{att.name}</span>
          </div>
        ) : att.kind === "folder" ? (
          <span
            key={`${att.name}-${idx}`}
            title={att.path}
            className="inline-flex max-w-[220px] items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-0.5 text-[11px] text-[var(--text-secondary)]"
          >
            <Folder className="h-3 w-3 shrink-0 text-[var(--accent-primary)]" />
            <span className="truncate font-mono">{att.name}</span>
          </span>
        ) : (
          <span
            key={`${att.name}-${idx}`}
            title={att.path ?? att.name}
            className="inline-flex max-w-[280px] items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-0.5 text-[11px] text-[var(--text-secondary)]"
          >
            {att.referenceOnly ? (
              <Paperclip className="h-3 w-3 shrink-0 text-[var(--accent-primary)]" />
            ) : (
              <FileText className="h-3 w-3 shrink-0 text-[var(--accent-primary)]" />
            )}
            <span className="truncate font-mono">{att.name}</span>
            {att.size !== undefined && (
              <span className="shrink-0 font-mono text-[10px] text-[var(--text-muted)]">
                {formatByteSize(att.size)}
              </span>
            )}
            {att.referenceOnly && (
              <span className="shrink-0 rounded bg-[var(--bg-chrome)] px-1 py-0.5 text-[9.5px] text-[var(--text-muted)]">
                {isZh ? "本地路径" : "Local path"}
              </span>
            )}
          </span>
        )
      )}
    </div>
  );
};
