// Unified tool execution contract (docs/ARCHITECTURE.md).
// Single authoritative pipeline:
//   descriptor risk metadata -> invocation validation -> execute -> optional resultContract -> normalized outcome
// Ensures one call never passes through two parallel retryers or two argument repairers.

export const TOOL_CONTRACT_VERSION = 1;
export const CONTRACT_PIPELINE_SYMBOL = Symbol.for("equaxis.toolContract.pipeline");

const VALID_RISKS = new Set(["low", "medium", "high", "blocked", "unknown"]);
const VALID_SIDE_EFFECTS = new Set(["read", "write", "side-effect", "none", "unknown"]);

const getPath = (value, dotPath) => String(dotPath).split(".").reduce((current, key) => current?.[key], value);

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function defaultInvocationId() {
  return `inv_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

export function toolDescriptor(input = {}) {
  const name = String(input.name ?? "");
  if (!name) throw new Error("toolDescriptor requires a name");
  const risk = String(input.riskMetadata?.risk ?? input.risk ?? "medium");
  const sideEffect = String(input.sideEffectMetadata?.sideEffect ?? input.sideEffect ?? "unknown");
  return {
    name,
    namespace: input.namespace ? String(input.namespace) : null,
    inputSchema: input.inputSchema ?? null,
    risk,
    sideEffect, // read | write | side-effect | unknown
    resultContract: input.resultContract ?? null
  };
}

export function createToolInvocation(input = {}) {
  if (!input.toolName) throw new Error("createToolInvocation requires toolName");
  return {
    invocationId: String(input.invocationId ?? input.toolCallId ?? defaultInvocationId()),
    toolName: String(input.toolName),
    arguments: input.arguments ?? {},
    source: String(input.source ?? "agent"),
    risk: String(input.risk ?? "unknown"),
    reason: input.reason ? String(input.reason) : null,
    traceRef: input.traceRef ?? null
  };
}

export function normalizeToolError(error, context = {}) {
  if (error === null || error === undefined) {
    return {
      code: context.aborted ? "CANCELLED" : String(context.defaultCode ?? "TOOL_EXECUTION_ERROR"),
      message: context.aborted ? "cancelled" : "tool failed",
      retryable: false,
      cancelled: Boolean(context.aborted)
    };
  }

  if (typeof error === "string") {
    const text = error.trim() || "tool failed";
    const cancelled = Boolean(context.aborted) || /^cancelled\b/i.test(text) || /^aborted\b/i.test(text);
    const incomplete = /^RESULT_INCOMPLETE\b/.test(text);
    return {
      code: cancelled ? "CANCELLED" : incomplete ? "RESULT_INCOMPLETE" : String(context.defaultCode ?? "TOOL_EXECUTION_ERROR"),
      message: text,
      retryable: false,
      cancelled
    };
  }

  const rawCode = error.code ? String(error.code) : "";
  const rawName = error.name ? String(error.name) : "";
  const rawMessage = error.message !== undefined && error.message !== null
    ? String(error.message)
    : String(error);
  const message = rawMessage.trim() || "tool failed";
  const cancelled = Boolean(context.aborted)
    || rawCode === "CANCELLED"
    || rawCode === "ABORT_ERR"
    || rawName === "AbortError";

  let code = rawCode;
  if (cancelled) {
    code = "CANCELLED";
  } else if (!code) {
    if (/^RESULT_INCOMPLETE\b/.test(message)) code = "RESULT_INCOMPLETE";
    else code = String(context.defaultCode ?? "TOOL_EXECUTION_ERROR");
  }

  return {
    code,
    message,
    retryable: cancelled ? false : Boolean(error.retryable ?? false),
    cancelled,
    ...(error.validation !== undefined ? { validation: error.validation } : {})
  };
}

export function createToolOutcome(input = {}) {
  const failed = input.ok === false || (input.error !== undefined && input.error !== null);
  let errorText = null;
  if (failed) {
    if (typeof input.error === "string") {
      errorText = input.error;
    } else if (input.error !== undefined && input.error !== null) {
      errorText = normalizeToolError(input.error).message;
    } else {
      errorText = "tool failed";
    }
  }
  return {
    invocationId: String(input.invocationId ?? input.toolCallId ?? ""),
    toolName: String(input.toolName ?? ""),
    ok: !failed,
    result: failed ? null : (input.result ?? null),
    error: errorText,
    evidence: input.evidence ?? null,
    retryable: Boolean(input.retryable ?? false),
    traceRef: input.traceRef ?? null
  };
}

export function riskMetadataFromPolicy(classification = {}) {
  return {
    risk: String(classification.risk ?? "unknown"),
    reason: classification.reason ? String(classification.reason) : null,
    approval: Boolean(classification.approval)
  };
}

export function validateToolDescriptor(input) {
  const errors = [];
  if (!isPlainObject(input)) {
    return { ok: false, descriptor: null, errors: ["descriptor must be an object"] };
  }
  const name = typeof input.name === "string" ? input.name.trim() : "";
  if (!name) errors.push("descriptor.name must be a non-empty string");

  if (input.namespace !== undefined && input.namespace !== null && (typeof input.namespace !== "string" || !input.namespace.trim())) {
    errors.push("descriptor.namespace must be null or a non-empty string");
  }

  const risk = String(input.riskMetadata?.risk ?? input.risk ?? "medium").toLowerCase();
  if (!VALID_RISKS.has(risk)) {
    errors.push(`descriptor.risk must be one of ${[...VALID_RISKS].join(", ")}`);
  }

  const sideEffect = String(input.sideEffectMetadata?.sideEffect ?? input.sideEffect ?? "unknown").toLowerCase();
  if (!VALID_SIDE_EFFECTS.has(sideEffect)) {
    errors.push(`descriptor.sideEffect must be one of ${[...VALID_SIDE_EFFECTS].join(", ")}`);
  }

  if (input.inputSchema !== undefined && input.inputSchema !== null && !isPlainObject(input.inputSchema)) {
    errors.push("descriptor.inputSchema must be null or an object");
  }

  if (input.resultContract !== undefined && input.resultContract !== null) {
    if (!isPlainObject(input.resultContract)) {
      errors.push("descriptor.resultContract must be null or an object");
    } else {
      if (input.resultContract.required !== undefined && !Array.isArray(input.resultContract.required)) {
        errors.push("descriptor.resultContract.required must be an array");
      }
      if (input.resultContract.nonEmptyArrays !== undefined && !Array.isArray(input.resultContract.nonEmptyArrays)) {
        errors.push("descriptor.resultContract.nonEmptyArrays must be an array");
      }
      if (input.resultContract.predicate !== undefined && typeof input.resultContract.predicate !== "function") {
        errors.push("descriptor.resultContract.predicate must be a function");
      }
    }
  }

  if (errors.length > 0) {
    return { ok: false, descriptor: null, errors };
  }

  return {
    ok: true,
    descriptor: toolDescriptor({
      ...input,
      name,
      risk,
      sideEffect
    }),
    errors: []
  };
}

function matchesSchemaType(value, expectedType) {
  if (expectedType === "string") return typeof value === "string";
  if (expectedType === "number") return typeof value === "number" && Number.isFinite(value);
  if (expectedType === "integer") return typeof value === "number" && Number.isInteger(value);
  if (expectedType === "boolean") return typeof value === "boolean";
  if (expectedType === "array") return Array.isArray(value);
  if (expectedType === "object") return isPlainObject(value);
  return true;
}

export function validateToolInvocation(input, descriptor = null) {
  const errors = [];
  if (!isPlainObject(input)) {
    const err = { code: "INVALID_INVOCATION", message: "invocation must be an object", retryable: true };
    return { ok: false, invocation: null, error: err, errors: [err] };
  }

  const toolName = typeof input.toolName === "string" ? input.toolName.trim() : "";
  if (!toolName) {
    errors.push({ code: "MISSING_ARGUMENT", field: "toolName", message: "toolName must be a non-empty string", retryable: false });
  } else if (descriptor?.name && toolName !== descriptor.name) {
    errors.push({
      code: "TOOL_NAME_MISMATCH",
      field: "toolName",
      message: `invocation toolName "${toolName}" does not match descriptor "${descriptor.name}"`,
      retryable: false
    });
  }

  const rawId = input.invocationId ?? input.toolCallId;
  if (rawId !== undefined && (typeof rawId !== "string" || !rawId.trim())) {
    errors.push({ code: "INVALID_ARGUMENT", field: "invocationId", message: "invocationId must be a non-empty string", retryable: false });
  }

  const args = input.arguments === undefined ? {} : input.arguments;
  if (!isPlainObject(args)) {
    errors.push({ code: "INVALID_ARGUMENTS", field: "arguments", message: "arguments must be an object", retryable: true });
  } else if (isPlainObject(descriptor?.inputSchema)) {
    const schema = descriptor.inputSchema;
    const properties = isPlainObject(schema.properties) ? schema.properties : {};
    for (const field of Array.isArray(schema.required) ? schema.required : []) {
      const value = args[field];
      if (value === undefined || value === null) {
        errors.push({ code: "MISSING_ARGUMENT", field, message: `${field} is required`, retryable: true });
        continue;
      }
      const propSchema = properties[field];
      if (propSchema?.type === "string" && (propSchema.minLength ?? 0) >= 1 && typeof value === "string" && value.trim().length === 0) {
        errors.push({ code: "MISSING_ARGUMENT", field, message: `${field} must be a non-empty string`, retryable: true });
      }
    }
    for (const [field, propSchema] of Object.entries(properties)) {
      if (args[field] === undefined || !isPlainObject(propSchema)) continue;
      if (propSchema.type && !matchesSchemaType(args[field], propSchema.type)) {
        errors.push({ code: "INVALID_ARGUMENT", field, message: `${field} must be of type ${propSchema.type}`, retryable: true });
      }
      if (Array.isArray(propSchema.enum) && !propSchema.enum.includes(args[field])) {
        errors.push({ code: "INVALID_ARGUMENT", field, message: `${field} must be one of ${propSchema.enum.join(", ")}`, retryable: true });
      }
    }
  }

  if (errors.length > 0) {
    return { ok: false, invocation: null, error: errors[0], errors };
  }

  const normalized = createToolInvocation({
    ...input,
    toolName,
    arguments: args,
    risk: input.risk && input.risk !== "unknown" ? input.risk : (descriptor?.risk ?? "unknown")
  });
  return { ok: true, invocation: normalized, error: null, errors: [] };
}

export function evaluateResultContract(toolName, result, contract = {}) {
  const warnings = [];
  const missing = [];
  if (result === null || result === undefined) {
    return { toolName, complete: false, usable: false, confidence: 0, missing: ["result"], warnings: ["empty result"] };
  }
  if (typeof result !== "object") {
    return { toolName, complete: false, usable: false, confidence: 0, missing: ["result.object"], warnings: ["result is not an object"] };
  }
  if (result.ok === false) {
    return { toolName, complete: false, usable: false, confidence: 0, missing: [], warnings: ["tool reported ok=false"] };
  }
  for (const fieldPath of contract.required ?? []) {
    const value = getPath(result, fieldPath);
    if (value === undefined || value === null || value === "" || (Array.isArray(value) && value.length === 0)) {
      missing.push(fieldPath);
    }
  }
  for (const fieldPath of contract.nonEmptyArrays ?? []) {
    const value = getPath(result, fieldPath);
    if (!Array.isArray(value) || value.length === 0) warnings.push(`${fieldPath} is empty`);
  }
  if (contract.requiresEvidence && !((result.evidence ?? result.data?.evidence)?.length > 0)) {
    missing.push("evidence");
  }
  if (typeof contract.predicate === "function") {
    try {
      if (!contract.predicate(result)) warnings.push("custom semantic predicate failed");
    } catch (error) {
      warnings.push(`predicate error: ${String(error)}`);
    }
  }
  const complete = missing.length === 0 && warnings.length === 0;
  return {
    toolName,
    complete,
    usable: missing.length === 0,
    confidence: complete ? 1 : missing.length ? 0 : 0.5,
    missing,
    warnings
  };
}

export function validateToolOutcome(outcome, descriptor = null) {
  const errors = [];
  if (!isPlainObject(outcome)) {
    return { ok: false, outcome: null, errors: ["outcome must be an object"] };
  }
  if (typeof outcome.ok !== "boolean") {
    errors.push("outcome.ok must be a boolean");
  }
  if (typeof outcome.toolName !== "string" || !outcome.toolName.trim()) {
    errors.push("outcome.toolName must be a non-empty string");
  }
  if (typeof outcome.retryable !== "boolean") {
    errors.push("outcome.retryable must be a boolean");
  }
  if (outcome.ok === true && outcome.error !== null && outcome.error !== undefined) {
    errors.push("successful outcome must have error=null");
  }
  if (outcome.ok === false && (typeof outcome.error !== "string" || !outcome.error.trim())) {
    errors.push("failed outcome must include a non-empty error string");
  }

  let validation;
  if (errors.length === 0 && outcome.ok === true && descriptor?.resultContract) {
    validation = evaluateResultContract(outcome.toolName, outcome.result, descriptor.resultContract);
    if (!validation.complete) {
      errors.push(`RESULT_INCOMPLETE: ${JSON.stringify(validation)}`);
    }
  }

  return {
    ok: errors.length === 0,
    outcome: errors.length === 0 ? outcome : null,
    ...(validation ? { validation } : {}),
    errors
  };
}

function isToolOutcomeShape(value) {
  return isPlainObject(value)
    && typeof value.ok === "boolean"
    && typeof value.toolName === "string"
    && Object.prototype.hasOwnProperty.call(value, "invocationId")
    && Object.prototype.hasOwnProperty.call(value, "retryable");
}

/**
 * 统一工具执行管线（单一权威执行器）：
 *   1. 校验 ToolDescriptor 与风险元数据
 *   2. 构造并校验 ToolInvocation
 *   3. 执行单次工具调用（嵌套调用不重复校验/不双套重试/不双套参数修复）
 *   4. 若声明了 resultContract 则执行一次结构化结果契约校验
 *   5. 归一化为标准 ToolOutcome
 */
export function wrapToolExecution(descriptorOrOptions, maybeExecutor, maybeOptions = {}) {
  const isOptionsObject = isPlainObject(descriptorOrOptions)
    && typeof descriptorOrOptions.executor === "function"
    && maybeExecutor === undefined;

  const rawDescriptor = isOptionsObject ? descriptorOrOptions.descriptor : descriptorOrOptions;
  const executor = isOptionsObject ? descriptorOrOptions.executor : maybeExecutor;
  const options = isOptionsObject ? descriptorOrOptions : maybeOptions;

  if (typeof executor !== "function") {
    throw new TypeError("wrapToolExecution requires an executor function");
  }

  return async function executeWithContract(input = {}, context = {}) {
    const activePipeline = context?.[CONTRACT_PIPELINE_SYMBOL];
    const inputInvocationId = isPlainObject(input) ? (input.invocationId ?? input.toolCallId) : undefined;
    if (activePipeline?.active && (!inputInvocationId || activePipeline.invocationId === inputInvocationId)) {
      const passthrough = await executor(input, context);
      if (isToolOutcomeShape(passthrough)) return passthrough;
      const toolName = String(input?.toolName ?? rawDescriptor?.name ?? "");
      return createToolOutcome({
        invocationId: inputInvocationId ?? activePipeline.invocationId ?? "",
        toolName,
        ok: !(passthrough && typeof passthrough === "object" && passthrough.ok === false),
        result: passthrough,
        error: passthrough && typeof passthrough === "object" && passthrough.ok === false
          ? (passthrough.error ?? "tool failed")
          : null,
        evidence: passthrough?.evidence ?? passthrough?.data?.evidence ?? null,
        retryable: Boolean(passthrough?.retryable ?? false),
        traceRef: input?.traceRef ?? null
      });
    }

    // 阶段 1：校验 ToolDescriptor 及风险元数据
    const descCheck = validateToolDescriptor(rawDescriptor);
    if (!descCheck.ok) {
      const errMsg = `INVALID_TOOL_DESCRIPTOR: ${descCheck.errors.join("; ")}`;
      return createToolOutcome({
        invocationId: inputInvocationId ?? "",
        toolName: String(rawDescriptor?.name ?? input?.toolName ?? ""),
        ok: false,
        error: errMsg,
        retryable: false,
        traceRef: input?.traceRef ?? null
      });
    }
    const descriptor = descCheck.descriptor;

    // 阶段 2：构造并校验 ToolInvocation
    const invocationCandidate = isPlainObject(input) && input.toolName
      ? input
      : {
          toolName: descriptor.name,
          arguments: isPlainObject(input) ? input : {},
          source: context.source ?? "agent",
          risk: descriptor.risk,
          traceRef: context.traceRef ?? null
        };
    const invCheck = validateToolInvocation(invocationCandidate, descriptor);
    if (!invCheck.ok) {
      return createToolOutcome({
        invocationId: String(invocationCandidate.invocationId ?? invocationCandidate.toolCallId ?? ""),
        toolName: descriptor.name,
        ok: false,
        error: `${invCheck.error.code}: ${invCheck.error.message}`,
        retryable: Boolean(invCheck.error.retryable),
        traceRef: invocationCandidate.traceRef ?? null
      });
    }
    const invocation = invCheck.invocation;

    // 阶段 3：单次执行（设置单飞上下文标记防止下游重复校验或双套重试）
    const pipelineContext = {
      ...context,
      descriptor,
      invocation,
      [CONTRACT_PIPELINE_SYMBOL]: {
        active: true,
        invocationId: invocation.invocationId,
        resultValidated: false,
        singlePass: true,
        stages: ["descriptor", "invocation", "execute"]
      }
    };

    if (context?.signal?.aborted) {
      const cancelledErr = normalizeToolError(context.signal.reason ?? "cancelled", { aborted: true });
      return createToolOutcome({
        invocationId: invocation.invocationId,
        toolName: descriptor.name,
        ok: false,
        error: cancelledErr.message,
        retryable: false,
        traceRef: invocation.traceRef
      });
    }

    let rawResult;
    try {
      rawResult = await executor(invocation, pipelineContext);
    } catch (error) {
      const normalized = normalizeToolError(error, { aborted: Boolean(context?.signal?.aborted) });
      return createToolOutcome({
        invocationId: invocation.invocationId,
        toolName: descriptor.name,
        ok: false,
        error: normalized.message,
        evidence: normalized.validation ? { validation: normalized.validation } : null,
        retryable: normalized.retryable,
        traceRef: invocation.traceRef
      });
    }

    const unwrapped = isToolOutcomeShape(rawResult) ? rawResult.result : rawResult;
    if (isToolOutcomeShape(rawResult) && rawResult.ok === false) {
      const normalized = normalizeToolError(rawResult.error ?? "tool failed");
      return createToolOutcome({
        invocationId: invocation.invocationId,
        toolName: descriptor.name,
        ok: false,
        error: normalized.message,
        evidence: rawResult.evidence ?? null,
        retryable: Boolean(rawResult.retryable),
        traceRef: invocation.traceRef
      });
    }
    if (isPlainObject(unwrapped) && unwrapped.ok === false && !descriptor.resultContract) {
      const normalized = normalizeToolError(unwrapped.error ?? unwrapped.reason ?? "tool failed");
      return createToolOutcome({
        invocationId: invocation.invocationId,
        toolName: descriptor.name,
        ok: false,
        error: normalized.message,
        evidence: unwrapped.evidence ?? null,
        retryable: Boolean(unwrapped.retryable ?? normalized.retryable),
        traceRef: invocation.traceRef
      });
    }

    // 阶段 4：仅当显式声明了 resultContract（且尚未在本次管线中校验）时执行结果契约校验
    const declaredContract = descriptor.resultContract ?? options.resultContract ?? null;
    if (declaredContract && !pipelineContext[CONTRACT_PIPELINE_SYMBOL].resultValidated) {
      const validation = evaluateResultContract(descriptor.name, unwrapped, declaredContract);
      pipelineContext[CONTRACT_PIPELINE_SYMBOL].resultValidated = true;
      pipelineContext[CONTRACT_PIPELINE_SYMBOL].stages.push("resultContract");
      if (!validation.complete) {
        return createToolOutcome({
          invocationId: invocation.invocationId,
          toolName: descriptor.name,
          ok: false,
          error: `RESULT_INCOMPLETE: ${JSON.stringify(validation)}`,
          evidence: { validation },
          retryable: false,
          traceRef: invocation.traceRef
        });
      }
    }

    // 阶段 5：Outcome 归一化
    pipelineContext[CONTRACT_PIPELINE_SYMBOL].stages.push("outcome");
    return createToolOutcome({
      invocationId: invocation.invocationId,
      toolName: descriptor.name,
      ok: true,
      result: unwrapped,
      error: null,
      evidence: (isToolOutcomeShape(rawResult) ? rawResult.evidence : null)
        ?? unwrapped?.evidence
        ?? unwrapped?.data?.evidence
        ?? null,
      retryable: false,
      traceRef: invocation.traceRef
    });
  };
}

/**
 * 校验单次工具结果是否满足声明的 resultContract 契约。
 */
export function validateToolResult(toolName, result, contract = {}) {
  return evaluateResultContract(toolName, result, contract ?? {});
}

/**
 * 构建工具执行结果校验中间件；仅当声明了 resultContract 且尚未校验时执行校验。
 */
export function createResultMiddleware(contracts = {}) {
  return async function resultMiddleware(task, rawResult, context = {}) {
    const pipeline = context?.[CONTRACT_PIPELINE_SYMBOL];
    if (pipeline?.resultValidated) {
      return {
        data: rawResult,
        validation: {
          toolName: task.toolName,
          complete: true,
          usable: true,
          confidence: 1,
          missing: [],
          warnings: [],
          alreadyValidated: true
        }
      };
    }

    const declaredContract = task?.resultContract ?? contracts?.[task.toolName];
    if (declaredContract === undefined || declaredContract === null) {
      return {
        data: rawResult,
        validation: {
          toolName: task.toolName,
          complete: true,
          usable: true,
          confidence: 1,
          missing: [],
          warnings: [],
          skipped: true
        }
      };
    }

    const validation = validateToolResult(task.toolName, rawResult, declaredContract);
    if (pipeline) pipeline.resultValidated = true;
    if (!validation.complete) {
      const error = new Error(`RESULT_INCOMPLETE: ${JSON.stringify(validation)}`);
      error.code = "RESULT_INCOMPLETE";
      error.validation = validation;
      throw error;
    }
    return { data: rawResult, validation };
  };
}

const SCHEMA_LINTER_IDENTIFIER = /^[a-z][a-z0-9_]{1,63}$/;

/**
 * 静态检查工具定义 Schema 的命名、描述、参数约束与风险元数据完整度。
 */
export function lintToolSchema(tool) {
  const errors = [];
  const warnings = [];
  const schema = tool?.inputSchema ?? tool?.parameters;
  if (!tool?.name || !SCHEMA_LINTER_IDENTIFIER.test(String(tool.name))) {
    errors.push("name must be snake_case and 2-64 chars");
  }
  if (!tool?.description || String(tool.description).trim().length < 20) {
    warnings.push("description should explain when and when not to use the tool");
  }
  if (!schema || schema.type !== "object") {
    errors.push("input schema must be an object");
  }
  const properties = schema?.properties ?? {};
  const required = schema?.required ?? [];
  if (Object.keys(properties).length > 12) {
    warnings.push("tool has too many parameters; split by responsibility or use staged operations");
  }
  if (/^(run|execute|handle|manage|do|process)$/i.test(String(tool?.name ?? ""))) {
    warnings.push("generic tool name suggests an overly broad responsibility");
  }
  for (const field of required) {
    if (!Object.hasOwn(properties, field)) errors.push(`required field is not declared: ${field}`);
  }
  if (schema && schema.additionalProperties !== false) {
    warnings.push("set additionalProperties=false to reject hallucinated fields");
  }
  for (const [name, property] of Object.entries(properties)) {
    if (!SCHEMA_LINTER_IDENTIFIER.test(name)) warnings.push(`property should use snake_case: ${name}`);
    if (!property.description) warnings.push(`property needs a description: ${name}`);
    if (property.type === "string" && property.enum && property.enum.length > 12) {
      warnings.push(`enum is too large; use a lookup tool: ${name}`);
    }
    if ((property.type === "integer" || property.type === "number") && property.minimum === undefined && property.maximum === undefined) {
      warnings.push(`numeric property needs a safe range: ${name}`);
    }
  }
  const metadata = tool?.metadata ?? {};
  if (!metadata.risk) warnings.push("declare metadata.risk");
  if (metadata.readOnly === undefined) warnings.push("declare metadata.readOnly");
  if (metadata.readOnly === false && metadata.idempotent !== true) {
    warnings.push("write tools should declare idempotent=true or a compensation strategy");
  }
  return { valid: errors.length === 0, errors, warnings };
}
