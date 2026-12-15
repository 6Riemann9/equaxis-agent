import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { matchesKey, truncateToWidth } from "@earendil-works/pi-tui";
import { createExtensionRuntimeServices } from "../../src/extension-runtime-services.mjs";
import { beforeAgentStartText } from "../../src/pi-event-utils.mjs";

type Level = "info" | "warn" | "error" | "ok" | "debug";

type FlowEvent = {
	seq: number;
	time: string;
	source: string;
	phase: string;
	detail: string;
	level: Level;
};

type TelemetryEnvelopeInput = {
	timestamp?: string;
	source?: string;
	event?: string;
	level?: string;
	status?: string;
	durationMs?: number;
	target?: string;
	data?: Record<string, unknown>;
};

const MAX_EVENTS = 240;
const RENDER_THROTTLE_MS = 100;

export default function harnessPanelExtension(pi: ExtensionAPI) {
	const services = createExtensionRuntimeServices({
		cwd: process.cwd(),
		extensionId: "harness-panel",
		pi,
	});

	// 默认隐藏 14 行观测面板以释放对话视口；可通过 /harness-panel 或 /harness-flow 按需切换
	let visible = false;
	let seq = 0;
	let events: FlowEvent[] = [];
	let lastCtx: ExtensionContext | null = null;
	let subscribedHub: unknown = null;
	let unsubscribe: (() => void) | null = null;
	let activeModel = { provider: "unknown", id: "unknown" };
	let activeLlmSpan: ReturnType<typeof services.telemetry.startSpan> | null = null;
	let activeLlmStartedAt = 0;
	let activeTurnIndex: number | undefined = undefined;
	let activeLlmRecordId: string | null = null;
	let activeSystemPromptSha: string | null = null;
	let activeLlmTraceId: string | null = null;
	let activeLlmSpanId: string | null = null;
	let activeLlmSessionId: string | undefined = undefined;
	let activeLlmHttpStatus: number | undefined = undefined;
	let activeLlmDurationMs: number | undefined = undefined;
	let lastRenderAt = 0;
	let renderTimer: ReturnType<typeof setTimeout> | null = null;
	let renderDirty = false;
	let shuttingDown = false;

	function clearRenderTimer() {
		if (renderTimer) {
			clearTimeout(renderTimer);
			renderTimer = null;
		}
		renderDirty = false;
	}

	function scheduleRender(ctx: ExtensionContext) {
		if (shuttingDown) return;
		lastCtx = ctx;
		if (!ctx.hasUI) return;
		const now = Date.now();
		if (lastRenderAt === 0 || now - lastRenderAt >= RENDER_THROTTLE_MS) {
			clearRenderTimer();
			lastRenderAt = now;
			render(ctx);
			return;
		}
		renderDirty = true;
		if (renderTimer) return;
		const waitMs = Math.max(10, RENDER_THROTTLE_MS - (now - lastRenderAt));
		renderTimer = setTimeout(() => {
			renderTimer = null;
			if (shuttingDown || !renderDirty || !lastCtx) return;
			renderDirty = false;
			lastRenderAt = Date.now();
			render(lastCtx);
		}, waitMs);
		if (typeof renderTimer.unref === "function") {
			renderTimer.unref();
		}
	}

	function pushFromEnvelope(envelope: TelemetryEnvelopeInput) {
		const rawLevel = envelope.level ?? "info";
		let level: Level = "info";
		if (rawLevel === "error" || envelope.status === "error") level = "error";
		else if (rawLevel === "warn" || envelope.status === "blocked") level = "warn";
		else if (envelope.status === "ok" || envelope.event === "tool_allowed" || envelope.event === "approval_granted" || envelope.event === "session_start") level = "ok";
		else if (rawLevel === "debug") level = "debug";

		const detail = formatEnvelopeDetail(envelope);
		events.push({
			seq: ++seq,
			time: String(envelope.timestamp ?? new Date().toISOString()).slice(11, 19),
			source: String(envelope.source ?? "equaxis"),
			phase: String(envelope.event ?? "event"),
			detail,
			level,
		});
		if (events.length > MAX_EVENTS) events = events.slice(-MAX_EVENTS);
		if (lastCtx) scheduleRender(lastCtx);
	}

	function ensureSubscribed() {
		if (subscribedHub === services.hub && unsubscribe) return;
		unsubscribe?.();
		subscribedHub = services.hub;
		unsubscribe = services.telemetry.subscribe((envelope: TelemetryEnvelopeInput) => {
			pushFromEnvelope(envelope);
		});
	}

	ensureSubscribed();

	function emit(ctx: ExtensionContext, event: string, data: Record<string, unknown> = {}) {
		lastCtx = ctx;
		ensureSubscribed();
		services.trace.record(ctx, event, data);
	}

	function render(ctx: ExtensionContext) {
		if (!ctx.hasUI) return;

		const last = events[events.length - 1];
		const theme = ctx.ui.theme;
		const otlpActive = services.telemetry.otlpStats().active;
		const status = last
			? `${levelMarker(last.level)} harness ${last.phase}`
			: "harness ready";
		services.status.set(
			ctx,
			"harness-flow",
			theme.fg(last?.level === "error" ? "error" : last?.level === "warn" ? "warning" : "accent", status),
		);

		if (!visible) {
			ctx.ui.setWidget("harness-flow", undefined);
			return;
		}

		const snapshot = [...events];
		const otelBadge = otlpActive ? "OTel: on" : "OTel: off";
		ctx.ui.setWidget(
			"harness-flow",
			(_tui, theme) => ({
				invalidate() {},
				render(width: number) {
					const header =
						theme.fg("accent", theme.bold("Harness Flow")) +
						theme.fg("dim", `  [${otelBadge}] · /harness-panel toggle · /harness-clear clear`);
					const lines = [header, theme.fg("borderMuted", "─".repeat(Math.max(1, width)))];
					for (const event of snapshot.slice(-12)) {
						const marker = colorMarker(theme, event.level);
						const id = theme.fg("dim", `${String(event.seq).padStart(3, "0")} ${event.time}`);
						const src = theme.fg("dim", `[${event.source.slice(0, 12).padEnd(12, " ")}]`);
						const phase = theme.fg(
							event.level === "warn" ? "warning" : event.level === "error" ? "error" : "toolTitle",
							event.phase.padEnd(22, " "),
						);
						const detail = event.detail ? theme.fg("muted", event.detail) : "";
						lines.push(`${marker} ${id} ${src} ${phase} ${detail}`);
					}
					return lines.map((line) => truncateToWidth(line, Math.max(1, width)));
				},
			}),
			{ placement: "belowEditor" },
		);
	}

	pi.registerCommand("harness-flow", {
		description: "Open the full Harness Flow event viewer",
		handler: async (_args, ctx) => {
			lastCtx = ctx;
			ensureSubscribed();
			if (ctx.mode !== "tui") {
				ctx.ui.notify("Harness Flow viewer requires interactive TUI mode", "error");
				return;
			}
			await ctx.ui.custom<void>((tui, theme, _keybindings, done) => {
				return new FlowViewer(
					() => events,
					() => services.telemetry.otlpStats().active,
					theme,
					done,
					() => tui.requestRender(),
				);
			});
		},
	});

	pi.registerCommand("harness-panel", {
		description: "Toggle the compact Harness Flow observation panel",
		handler: async (args, ctx) => {
			lastCtx = ctx;
			ensureSubscribed();
			const action = args.trim().toLowerCase();
			if (action === "show" || action === "on") visible = true;
			else if (action === "hide" || action === "off") visible = false;
			else visible = !visible;
			clearRenderTimer();
			lastRenderAt = Date.now();
			render(ctx);
			ctx.ui.notify(`Harness panel ${visible ? "shown" : "hidden"}`, "info");
		},
	});

	pi.registerCommand("harness-clear", {
		description: "Clear the Harness Flow observation panel",
		handler: async (_args, ctx) => {
			lastCtx = ctx;
			events = [];
			clearRenderTimer();
			lastRenderAt = Date.now();
			render(ctx);
			ctx.ui.notify("Harness panel cleared", "info");
		},
	});

	pi.on("project_trust", async (event, _ctx) => {
		ensureSubscribed();
		services.trace.record(lastCtx, "project_trust", {
			kind: "lifecycle",
			level: "info",
			target: String(event.cwd ?? ""),
			decision: "undecided",
		});
		return { trusted: "undecided" };
	});

	function resetActiveLlmPayloadState(closeReason?: string) {
		if (activeLlmSpan) {
			activeLlmSpan.end({
				status: "error",
				statusMessage: closeReason ?? "abandoned",
			});
			activeLlmSpan = null;
		}
		activeLlmStartedAt = 0;
		activeTurnIndex = undefined;
		activeLlmRecordId = null;
		activeSystemPromptSha = null;
		activeLlmTraceId = null;
		activeLlmSpanId = null;
		activeLlmSessionId = undefined;
		activeLlmHttpStatus = undefined;
		activeLlmDurationMs = undefined;
	}

	pi.on("session_start", async (event, ctx) => {
		shuttingDown = false;
		resetActiveLlmPayloadState("session_start");
		services.configure(ctx.cwd);
		lastCtx = ctx;
		ensureSubscribed();
		activeModel = {
			provider: ctx.model?.provider ?? "unknown",
			id: ctx.model?.id ?? "unknown",
		};
		emit(ctx, "panel_session_start", {
			kind: "lifecycle",
			level: "debug",
			status: "ok",
			reason: event.reason,
			model: activeModel.id,
			provider: activeModel.provider,
		});
	});

	pi.on("resources_discover", async (event, ctx) =>
		emit(ctx, "resources_discover", { kind: "lifecycle", level: "debug", reason: event.reason }),
	);
	pi.on("session_shutdown", async (event, ctx) => {
		shuttingDown = true;
		clearRenderTimer();
		unsubscribe?.();
		unsubscribe = null;
		subscribedHub = null;
		lastCtx = null;
		resetActiveLlmPayloadState("session_shutdown");
		services.trace.record(ctx, "session_shutdown", { kind: "lifecycle", reason: event.reason });
		await services.telemetry.flush();
		await services.dispose();
	});
	pi.on("session_before_switch", async (event, ctx) =>
		emit(ctx, "session_before_switch", { kind: "lifecycle", level: "warn", reason: event.reason }),
	);
	pi.on("session_before_compact", async (event, ctx) =>
		emit(ctx, "session_before_compact", { kind: "lifecycle", level: "warn", reason: event.reason }),
	);
	pi.on("session_compact", async (event, ctx) => {
		const compactEv = event as {
			compactionEntryId?: unknown;
			firstKeptEntryId?: unknown;
			compactionEntry?: { id?: unknown; firstKeptEntryId?: unknown } | null;
		};
		const rawCompactionId =
			compactEv?.compactionEntryId ?? compactEv?.compactionEntry?.id ?? ctx?.sessionManager?.getLeafId?.();
		const compactionEntryId =
			typeof rawCompactionId === "string" && rawCompactionId.trim() ? rawCompactionId.trim() : undefined;
		const rawFirstKeptId = compactEv?.firstKeptEntryId ?? compactEv?.compactionEntry?.firstKeptEntryId;
		const firstKeptEntryId =
			typeof rawFirstKeptId === "string" && rawFirstKeptId.trim() ? rawFirstKeptId.trim() : undefined;
		emit(ctx, "session_compact", {
			kind: "lifecycle",
			status: "ok",
			reason: event.reason,
			...(compactionEntryId ? { compactionEntryId } : {}),
			...(firstKeptEntryId ? { firstKeptEntryId } : {}),
		});
	});

	// 严格 metadata-only：仅记录来源与长度，绝不将用户输入原文或系统 Prompt 写入遥测
	pi.on("input", async (event, ctx) =>
		emit(ctx, "input", {
			kind: "lifecycle",
			level: "debug",
			inputSource: event.source,
			chars: String(event.text ?? "").length,
		}),
	);
	pi.on("before_agent_start", async (event, ctx) => {
		lastCtx = ctx;
		const promptText = beforeAgentStartText(event);
		emit(ctx, "panel_before_agent_start", {
			kind: "lifecycle",
			level: "debug",
			chars: promptText.length,
			messageType: event.messageType,
		});
	});
	pi.on("agent_start", async (_event, ctx) =>
		emit(ctx, "agent_start", { kind: "lifecycle", level: "debug" }),
	);
	pi.on("agent_settled", async (event, ctx) => {
		if (activeLlmSpan || activeLlmStartedAt > 0) {
			resetActiveLlmPayloadState(event.aborted ? "agent_aborted" : "agent_settled");
		}
		emit(ctx, "agent_settled", {
			kind: "lifecycle",
			status: event.aborted ? "error" : "ok",
			aborted: Boolean(event.aborted),
		});
	});
	pi.on("context", async (event, ctx) =>
		emit(ctx, "context", {
			kind: "llm",
			level: "debug",
			messageCount: Array.isArray(event.messages) ? event.messages.length : 0,
		}),
	);

	pi.on("turn_start", async (event) => {
		activeTurnIndex = typeof event.turnIndex === "number" ? event.turnIndex : undefined;
	});
	pi.on("before_provider_headers", async (_event, ctx) =>
		emit(ctx, "provider_headers", { kind: "llm", level: "debug" }),
	);
	pi.on("before_provider_request", async (event, ctx) => {
		if (ctx?.model?.id && activeModel.id === "unknown") {
			activeModel = { provider: ctx.model.provider ?? "unknown", id: ctx.model.id };
		}
		const modelName = activeModel.id !== "unknown" ? activeModel.id : "llm";
		if (activeLlmSpan) {
			activeLlmSpan.end({ status: "error", statusMessage: "superseded" });
			activeLlmSpan = null;
		}
		activeLlmStartedAt = performance.now();
		const keys =
			event.payload && typeof event.payload === "object" && !Array.isArray(event.payload)
				? Object.keys(event.payload as Record<string, unknown>).slice(0, 12)
				: [];
		const parentSpanId = services.telemetry.getActiveSpan("active-turn")?.spanId;
		const sessionId = ctx?.sessionManager?.getSessionId?.();
		activeLlmSpan = services.telemetry.startSpan({
			name: `chat ${modelName}`,
			kind: "CLIENT",
			...(parentSpanId ? { parentSpanId } : {}),
			sessionId,
			attributes: {
				provider: activeModel.provider,
				model: activeModel.id,
				payloadKeys: keys,
			},
		});
		const savedReq = services.llmPayloads.recordRequest({
			traceId: activeLlmSpan.traceId,
			sessionId,
			spanId: activeLlmSpan.spanId,
			parentSpanId,
			turnIndex: activeTurnIndex,
			provider: activeModel.provider,
			model: activeModel.id,
			payload: event.payload,
		});
		activeLlmRecordId = savedReq?.ok && !savedReq.skipped && savedReq.recordId ? savedReq.recordId : null;
		activeSystemPromptSha =
			savedReq?.ok && !savedReq.skipped && savedReq.systemPromptSha ? savedReq.systemPromptSha : null;
		activeLlmTraceId = activeLlmSpan.traceId;
		activeLlmSpanId = activeLlmSpan.spanId;
		activeLlmSessionId = sessionId;
		activeLlmHttpStatus = undefined;
		activeLlmDurationMs = undefined;
		emit(ctx, "provider_request", {
			kind: "llm",
			level: "debug",
			provider: activeModel.provider,
			model: activeModel.id,
			payloadKeys: keys,
			traceId: activeLlmSpan.traceId,
			spanId: activeLlmSpan.spanId,
			...(parentSpanId ? { parentSpanId } : {}),
			...(activeLlmRecordId ? { llmPayloadRecordId: activeLlmRecordId } : {}),
			...(activeSystemPromptSha ? { systemPromptSha: activeSystemPromptSha } : {}),
		});
	});
	pi.on("after_provider_response", async (event, ctx) => {
		const durationMs =
			activeLlmStartedAt > 0 ? Math.max(0, Math.round(performance.now() - activeLlmStartedAt)) : undefined;
		const status = event.status >= 400 ? "error" : "ok";
		const errorClass =
			status === "error"
				? event.status === 429
					? "rate_limited"
					: event.status === 401 || event.status === 403
						? "auth_error"
						: event.status >= 500
							? "provider_server_error"
							: "http_error"
				: undefined;
		const closed = activeLlmSpan
			? activeLlmSpan.end({
					status,
					...(status === "error" ? { statusMessage: `HTTP ${event.status}` } : {}),
					attributes: { "http.status_code": event.status, ...(errorClass ? { errorClass } : {}) },
				})
			: null;
		activeLlmSpan = null;
		activeLlmStartedAt = 0;
		activeLlmHttpStatus = event.status;
		activeLlmDurationMs = durationMs;

		const traceId = closed?.traceId ?? activeLlmTraceId ?? undefined;
		const spanId = closed?.spanId ?? activeLlmSpanId ?? undefined;
		if (event.status >= 400 && activeLlmRecordId && traceId) {
			services.llmPayloads.recordResponse({
				recordId: activeLlmRecordId,
				traceId,
				sessionId: activeLlmSessionId ?? ctx?.sessionManager?.getSessionId?.(),
				spanId,
				turnIndex: activeTurnIndex,
				provider: activeModel.provider,
				model: activeModel.id,
				httpStatus: event.status,
				durationMs,
				stopReason: "error",
				error: `HTTP ${event.status}`,
			});
		}

		emit(ctx, "provider_response", {
			kind: "llm",
			level: status === "error" ? "error" : "info",
			status,
			...(errorClass ? { errorClass } : {}),
			...(durationMs !== undefined ? { durationMs } : {}),
			httpStatus: event.status,
			provider: activeModel.provider,
			model: activeModel.id,
			...(traceId ? { traceId } : {}),
			...(spanId ? { spanId } : {}),
			...(activeLlmRecordId ? { llmPayloadRecordId: activeLlmRecordId } : {}),
			...(activeSystemPromptSha ? { systemPromptSha: activeSystemPromptSha } : {}),
		});
	});
	pi.on("turn_end", async (event, ctx) => {
		const recordId = activeLlmRecordId;
		const traceId = activeLlmTraceId;
		const spanId = activeLlmSpanId ?? undefined;
		const sessionId = activeLlmSessionId ?? ctx?.sessionManager?.getSessionId?.();
		const httpStatus = activeLlmHttpStatus;
		const msg = event?.message as
			| {
					provider?: string;
					model?: string;
					stopReason?: string;
					usage?: Record<string, unknown>;
					durationMs?: number;
					errorMessage?: string;
					content?: unknown;
				}
			| undefined;
		const durationMs =
			activeLlmDurationMs ??
			(typeof msg?.durationMs === "number" && Number.isFinite(msg.durationMs)
				? Math.max(0, Math.round(msg.durationMs))
				: activeLlmStartedAt > 0
					? Math.max(0, Math.round(performance.now() - activeLlmStartedAt))
					: undefined);

		resetActiveLlmPayloadState(
			msg?.errorMessage || (msg?.stopReason === "aborted" ? "aborted" : "turn_end_without_response"),
		);
		if (!recordId || !traceId) return;

		services.llmPayloads.recordResponse({
			recordId,
			traceId,
			sessionId,
			spanId,
			turnIndex: typeof event.turnIndex === "number" ? event.turnIndex : undefined,
			provider: msg?.provider ?? activeModel.provider,
			model: msg?.model ?? activeModel.id,
			httpStatus,
			durationMs,
			stopReason: msg?.stopReason,
			usage: msg?.usage,
			message: msg,
			toolResults: event.toolResults,
			error: msg?.errorMessage,
		});
	});

	pi.on("message_start", async (event, ctx) =>
		emit(ctx, "message_start", { kind: "llm", level: "debug", summary: messageSummary(event) }),
	);
	pi.on("message_end", async (event, ctx) =>
		emit(ctx, "message_end", { kind: "llm", level: "debug", status: "ok", summary: messageSummary(event) }),
	);
	pi.on("tool_execution_start", async (event, ctx) => {
		const argKeys =
			event.args && typeof event.args === "object" && !Array.isArray(event.args)
				? Object.keys(event.args as Record<string, unknown>).slice(0, 8)
				: [];
		emit(ctx, "tool_exec_start", {
			kind: "tool",
			level: "debug",
			toolCallId: event.toolCallId,
			toolName: event.toolName,
			argKeys,
		});
	});
	pi.on("tool_call", async (_event, ctx) => {
		scheduleRender(ctx);
	});
	pi.on("tool_result", async (_event, ctx) => {
		scheduleRender(ctx);
	});
	pi.on("tool_execution_end", async (event, ctx) =>
		emit(ctx, "tool_exec_end", {
			kind: "tool",
			level: event.isError ? "error" : "debug",
			status: event.isError ? "error" : "ok",
			toolCallId: event.toolCallId,
			toolName: event.toolName,
			isError: Boolean(event.isError),
		}),
	);

	pi.on("model_select", async (event, ctx) => {
		activeModel = { provider: event.model.provider, id: event.model.id };
		emit(ctx, "model_select", {
			kind: "lifecycle",
			provider: event.model.provider,
			model: event.model.id,
		});
	});
	pi.on("thinking_level_select", async (event, ctx) =>
		emit(ctx, "thinking_select", { kind: "lifecycle", level: "info", thinkingLevel: event.level }),
	);
}

class FlowViewer {
	private offset = 0;
	private cachedWidth = -1;
	private cachedHeight = -1;
	private cachedCount = -1;
	private cachedOffset = -1;
	private cachedLines: string[] = [];

	constructor(
		private readonly getEvents: () => FlowEvent[],
		private readonly isOtlpActive: () => boolean,
		private readonly theme: ExtensionContext["ui"]["theme"],
		private readonly done: () => void,
		private readonly requestRender: () => void,
	) {}

	handleInput(data: string): void {
		const total = this.getEvents().length;
		if (matchesKey(data, "escape") || data === "q" || data === "Q") {
			this.done();
			return;
		}
		if (matchesKey(data, "up") || data === "k") this.offset = Math.max(0, this.offset - 1);
		else if (matchesKey(data, "down") || data === "j") this.offset = Math.min(Math.max(0, total - 1), this.offset + 1);
		else if (matchesKey(data, "pageUp")) this.offset = Math.max(0, this.offset - 10);
		else if (matchesKey(data, "pageDown")) this.offset = Math.min(Math.max(0, total - 1), this.offset + 10);
		else if (matchesKey(data, "home")) this.offset = 0;
		else if (matchesKey(data, "end")) this.offset = Math.max(0, total - 1);
		this.invalidate();
		this.requestRender();
	}

	render(width: number): string[] {
		const events = this.getEvents();
		const height = Math.min(28, Math.max(8, events.length + 5));
		if (
			this.cachedWidth === width &&
			this.cachedHeight === height &&
			this.cachedCount === events.length &&
			this.cachedOffset === this.offset
		) {
			return this.cachedLines;
		}

		const visibleRows = Math.max(1, height - 4);
		this.offset = Math.min(this.offset, Math.max(0, events.length - visibleRows));
		const page = events.slice(this.offset, this.offset + visibleRows);
		const otelLabel = this.isOtlpActive() ? "OTel: on" : "OTel: off";
		const top =
			this.theme.fg("accent", this.theme.bold("Harness Flow - Full Timeline")) +
			this.theme.fg("dim", `  [${otelLabel}]  Up/Down PgUp/PgDn Home/End scroll | Q/Esc close`);
		const lines = [top];
		lines.push(
			this.theme.fg(
				"dim",
				`events ${events.length}  showing ${events.length === 0 ? 0 : this.offset + 1}-${this.offset + page.length}`,
			),
		);
		lines.push(this.theme.fg("dim", "-".repeat(Math.max(1, width))));

		for (const event of page) {
			const marker = colorMarker(this.theme, event.level);
			const id = this.theme.fg("dim", `${String(event.seq).padStart(3, "0")} ${event.time}`);
			const src = this.theme.fg("dim", `[${event.source.slice(0, 12).padEnd(12, " ")}]`);
			const phase = this.theme.fg(
				event.level === "warn" ? "warning" : event.level === "error" ? "error" : "toolTitle",
				event.phase.padEnd(22, " "),
			);
			const detail = event.detail ? this.theme.fg("muted", event.detail) : "";
			lines.push(`${marker} ${id} ${src} ${phase} ${detail}`);
		}

		if (page.length === 0) lines.push(this.theme.fg("dim", "No harness events yet."));
		lines.push(this.theme.fg("dim", "-".repeat(Math.max(1, width))));

		this.cachedWidth = width;
		this.cachedHeight = height;
		this.cachedCount = events.length;
		this.cachedOffset = this.offset;
		this.cachedLines = lines.map((line) => truncateToWidth(line, Math.max(1, width)));
		return this.cachedLines;
	}

	invalidate(): void {
		this.cachedWidth = -1;
	}
}

function formatEnvelopeDetail(envelope: {
	durationMs?: number;
	target?: string;
	data?: Record<string, unknown>;
}): string {
	const data = envelope.data && typeof envelope.data === "object" ? envelope.data : {};
	const parts: string[] = [];
	if (typeof data.toolName === "string" && data.toolName) parts.push(data.toolName);
	else if (typeof envelope.target === "string" && envelope.target) parts.push(envelope.target);
	if (typeof data.risk === "string" && data.risk !== "low") parts.push(`risk=${data.risk}`);
	if (typeof data.httpStatus === "number") parts.push(`http=${data.httpStatus}`);
	if (typeof data.model === "string" && data.model && data.model !== "unknown") parts.push(data.model);
	if (typeof envelope.durationMs === "number") parts.push(`${envelope.durationMs}ms`);
	else if (typeof data.durationMs === "number") parts.push(`${data.durationMs}ms`);
	if (typeof data.reason === "string" && data.reason) parts.push(data.reason);
	if (parts.length === 0 && Object.keys(data).length > 0) {
		return compact(data, 120);
	}
	return compact(parts.join(" · "), 140);
}

function compact(value: unknown, max = 140): string {
	const text = typeof value === "string" ? value : safeJson(value);
	const oneLine = text.replace(/\s+/g, " ").trim();
	return oneLine.length > max ? `${oneLine.slice(0, max - 1)}...` : oneLine;
}

function safeJson(value: unknown): string {
	try {
		return JSON.stringify(value);
	} catch {
		return String(value);
	}
}

function messageSummary(event: { message?: { role?: string; customType?: string } }): string {
	const role = event.message?.role ?? "unknown";
	const custom = event.message?.customType ? `:${event.message.customType}` : "";
	return `${role}${custom}`;
}

function levelMarker(level: Level): string {
	if (level === "ok") return "ok";
	if (level === "warn") return "warn";
	if (level === "error") return "error";
	return "info";
}

function colorMarker(theme: ExtensionContext["ui"]["theme"], level: Level): string {
	if (level === "ok") return theme.fg("success", "✓");
	if (level === "warn") return theme.fg("warning", "!");
	if (level === "error") return theme.fg("error", "✗");
	if (level === "debug") return theme.fg("dim", "·");
	return theme.fg("accent", "›");
}
