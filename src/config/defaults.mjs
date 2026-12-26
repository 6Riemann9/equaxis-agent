import { resolveEquaxisHomeDir } from "#protocol/equaxis-paths";
import path from "node:path";

export const UNIFIED_CONFIG_FILE = ".equaxis/equaxis.json";
export const LEGACY_UNIFIED_CONFIG_FILE = ".pi/equaxis.json";
export const LEGACY_RELIABILITY_FILE = ".pi/reliability.json";
export const LEGACY_MEMORY_FILE = ".pi/memory.json";

export const EQUAXIS_CONFIG_SCHEMA_VERSION = 1;

export function configError(configPath, field, message) {
  return new Error(`Invalid Equaxis config ${configPath}: ${field} ${message}`);
}

export const DEFAULT_EQUAXIS_CONFIG = Object.freeze({
  schemaVersion: EQUAXIS_CONFIG_SCHEMA_VERSION,
  providers: {
    default: "deepseek",
    fallback: ["openai", "anthropic"],
    deepseek: { apiKey: "", model: "deepseek-v4-flash" },
    openai: { apiKey: "", model: "gpt-4o" },
    anthropic: { apiKey: "", model: "claude-sonnet-4-5" },
    thinking: {
      defaultLevel: "high",
      budgets: {
        minimal: 1024,
        low: 2048,
        medium: 8192,
        high: 16384,
        xhigh: 32768,
        max: 32768
      }
    }
  },
  runtime: {
    profile: "full",
    services: { config: true, diagnostics: true, trace: true, status: true },
    gates: {
      enabled: true,
      minBenchmarkPassRate: 0.8,
      maxReliabilityRegression: 0.02,
      maxUnitCostUsd: 0.05,
      maxLatencyMs: 30000,
      minImprovementDelta: 0.01
    }
  },
  extensions: {
    manifest: ".pi/extensions/contracts.json",
    slim: false,
    enabled: [],
    disabled: []
  },
  reliability: {
    mode: "enforce",
    traceDir: ".equaxis/runtime",
    checkpoints: { enabled: true },
    trace: { maxFileBytes: 5 * 1024 * 1024, maxFiles: 3 },
    protectPaths: [".env", ".git/", "node_modules/", "*.pem", "*.key", ".equaxis/runtime/approvals/", ".pi/runtime/approvals/"],
    approval: {
      highRiskBash: true,
      writesOutsideWorkspace: true,
      externalEditPolicy: "prompt",
      externalEditRoots: [],
      sessionFork: false,
      timeoutMs: 120_000,
      webQueue: { enabled: true, timeoutMs: 60000 },
      denyRephrase: true,
      batchPerTurn: true
    },
    limits: { maxToolCallsPerTurn: 30, maxHighRiskCallsPerTurn: 3, maxRepairAttemptsPerError: 2, maxRepeatedCalls: 3 },
    toolRouting: { enabled: true, maxCandidates: 5 },
    costBrake: { enabled: false, maxSessionCostUsd: 2.0, warnAtFraction: 0.8, warnThresholds: [0.8, 0.9, 0.95], slowToolThresholdMs: 15000 },
    commandAllowlist: { enabled: true, extraCommands: [] },
    promptInjection: { enabled: true, mode: "block", minSeverity: "high" }
  },
  advisor: {
    enabled: false,
    provider: "",
    model: "",
    mode: "recommend",
    triggers: ["high_risk_tool", "complex_plan", "result_review"],
    complexPlanStepThreshold: 4
  },
  // Plan Mode 规划阶段与 Swarm Worker 执行阶段的默认模型槽位（留空则自动回退到主会话模型）
  plan: {
    planner: {
      provider: "",
      model: ""
    }
  },
  swarm: {
    worker: {
      provider: "",
      model: ""
    }
  },
  memory: {
    crossProject: { enabled: false, authorizedProjects: [], storeDir: "", recallLimit: 3, minConfidence: 0.35, halfLifeDays: 30 },
    enabled: true,
    backend: "file",
    storage: "project-global",
    rootDir: ".equaxis/memory",
    autoRecall: true,
    recallLimit: 5,
    maxContextChars: 8000,
    maxStoredMessageChars: 24000,
    governance: {
      enabled: true,
      auditPath: ".equaxis/runtime/memory-governance/memories.jsonl",
      retentionDays: { hot: 3650, warm: 365, cold: 180 }
    },
    dream: {
      enabled: true,
      onShutdown: false,
      minIntervalHours: 24,
      minNewSessions: 5,
      maxEntries: 200,
      provider: "",
      model: ""
    },
    segmentation: {
      enabled: true,
      threshold: 0.75,
      maxSegmentChars: 3000
    },
    sideQuery: {
      enabled: false,
      provider: "",
      model: ""
    }
  },
  compaction: {
    enabled: true,
    strategy: "snapcompact",
    thresholdPercent: 80,
    reserveTokens: 16384,
    keepRecentTokens: 20000,
    midTurnEnabled: true,
    autoContinue: true,
    contextHygiene: {
      maxPins: 8, maxPinTotalBytes: 4096, maxPinItemBytes: 1024, maxDiscardedBranches: 16,
      spillByteLimit: 32768,
      spillLineLimit: 300,
      headLines: 60,
      tailLines: 40
    }
  },
  skills: {
    enabled: true,
    rootDir: ".equaxis/skills",
    autoInject: true,
    maxContextTokens: 3000,
    requiredNames: []
  },
  codeGraph: {
    enabled: true,
    rootDir: ".equaxis/runtime/code-graph",
    includeDirs: [],
    maxFiles: 2500,
    rebuildIfStaleMs: 6 * 3600 * 1000
  },
  goalState: {
    enabled: true,
    rootDir: ".equaxis/runtime/goals",
    defaultQuota: { tokenBudget: 200000, windowHours: 24 },
    autoWake: { enabled: false, intervalMinutes: 30, provider: "", model: "" }
  },
  refine: {
    enabled: true,
    rootDir: ".equaxis/runtime/refine"
  },
  wiki: {
    enabled: true,
    rootDir: ".equaxis/runtime/wiki",
    includeDirs: ["docs"],
    extensions: [".md", ".markdown", ".mdx"],
    maxFiles: 2000
  },
  intentGate: {
    enabled: true,
    patterns: []
  },
  protocols: {
    lsp: { command: "", args: [], cwd: "", requestTimeoutMs: 15_000, allowCommandOverride: false },
    dap: { command: "", args: [], cwd: "", requestTimeoutMs: 15_000, allowCommandOverride: false }
  },
  evaluation: {
    enabled: true,
    rootDir: ".equaxis/runtime/eval-loop",
    minSamples: 5,
    minSuccessRateDelta: 0.02,
    maxLatencyRegression: 0.1,
    maxCostRegression: 0.15,
    confidenceZ: 1.96
  },
  subagents: {
    enabled: true,
    maxConcurrent: 2,
    piEntry: "",
    jsonArgs: [],
    budgets: {
      timeoutMs: 300000,
      maxRetries: 1
    },
    persistence: {
      enabled: true,
      rootDir: ".equaxis/runtime/subagents"
    },
    isolation: {
      enabled: true,
      scrubEnv: true,
      outputRoot: ".equaxis/runtime/isolated",
      extraEnvAllowlist: [],
      worktree: false
    },
    evidence: {
      enabled: true
    }
  },
  sandbox: {
    enabled: true,
    defaultTier: "os-sandbox",
    fallbackAllowed: false,
    network: {
      policy: "allowlist",
      allowTunFakeIp: "dns",
      allowedHosts: [
        "registry.npmjs.org",
        "registry.yarnpkg.com",
        "pypi.org",
        "files.pythonhosted.org",
        "github.com",
        "api.github.com",
        "codeload.github.com",
        "objects.githubusercontent.com",
        "release-assets.githubusercontent.com",
        "crates.io",
        "static.crates.io",
        "index.crates.io"
      ]
    },
    escalation: {
      mode: "prompt",
      rememberApprovedHosts: true
    },
    windows: {
      engine: "auto",
      elevatedUser: "equaxis-sandbox",
      cleanupAclOnExit: true,
      maxProcesses: 64,
      maxMemoryMb: 2048
    },
    container: {
      image: "node:22-alpine",
      reuseSession: true,
      memoryMb: 2048,
      pidsLimit: 256
    },
    ssh: {
      host: "",
      remoteCwd: "",
      connectTimeoutSec: 15,
      controlPersistSec: 300
    }
  },
  observability: {
    enabled: true,
    storage: "project-global",
    rootDir: ".equaxis/runtime/telemetry",
    persist: true,
    persistMinLevel: "info",
    localContentLink: true,
    captureLocalLlmIo: "off",
    maxPayloadDirBytes: 100 * 1024 * 1024,
    maxPayloadFiles: 200,
    redactionMode: "full",
    maxBufferEvents: 500,
    maxFileBytes: 5 * 1024 * 1024,
    maxFiles: 5,
    otlp: {
      enabled: false,
      endpoint: "",
      tracesEndpoint: "",
      serviceName: "equaxis-agent",
      headers: {},
      flushIntervalMs: 5000,
      maxBatchSize: 32,
      timeoutMs: 5000,
      capturePrompts: false,
      captureResponses: false,
      captureTools: false,
      captureThinking: false,
      maxContentBytes: 16384
    }
  },
  desktop: {
    home: "",
    instructions: "",
    defaultPermissionMode: "",
    worktreeLocation: "project-local",
    env: {}
  },
  // 交互式 CLI / TUI 视觉风格、工具卡片与第三方 Pi 扩展插件兼容配置
  ui: {
    builtinTui: true,
    style: "rounded",
    toolCards: true,
    theme: "",
    externalExtensions: []
  }
});

/** User-level config layer: ~/.equaxis/config.json (applies to every project). */
export function globalEquaxisConfigPath(homeDir, env = process.env) {
  return path.join(resolveEquaxisHomeDir(homeDir, env), "config.json");
}

export function unifiedConfigPath(cwd) {
  return path.join(cwd, UNIFIED_CONFIG_FILE);
}
