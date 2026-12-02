import {
  CONTRACT_PIPELINE_SYMBOL,
  evaluateResultContract
} from "./tool-contract.mjs";

export function validateToolResult(toolName, result, contract = {}) {
  return evaluateResultContract(toolName, result, contract ?? {});
}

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
    // 仅当工具声明了 resultContract 时才执行结果语义校验（P4 原则）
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
