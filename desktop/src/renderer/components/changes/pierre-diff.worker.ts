/**
 * @pierre/diffs 后台高亮与词级差异计算 Web Worker 入口。
 * 仅使用纯 JS 正则 Shiki 引擎（shiki-js），禁止加载任何 WASM 引擎。
 */
import "@pierre/diffs/worker/worker.js";
