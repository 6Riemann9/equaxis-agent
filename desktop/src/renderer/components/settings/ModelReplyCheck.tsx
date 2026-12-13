import React, { useEffect, useRef, useState } from "react";
import { Activity, AlertCircle, CheckCircle2, LoaderCircle } from "lucide-react";
import type { ModelConnectionTestResult } from "@shared/protocol";
import { getDesktopClient } from "../../lib/client";
import { useT } from "../../lib/i18n";

interface Props {
  cwd: string;
  provider: string;
  model: string;
}

export function ModelReplyCheck({ cwd, provider, model }: Props) {
  const t = useT();
  const [state, setState] = useState<"idle" | "confirm" | "waiting" | "done">("idle");
  const [result, setResult] = useState<ModelConnectionTestResult | null>(null);
  const requestSeqRef = useRef(0);

  // 切换工作区、服务商或模型时重置验活结果并递增请求序号，防止旧结果串台
  useEffect(() => {
    requestSeqRef.current += 1;
    setState("idle");
    setResult(null);
  }, [cwd, provider, model]);

  const check = async () => {
    if (state !== "confirm") return;
    const seq = ++requestSeqRef.current;
    setState("waiting");
    try {
      const response = await getDesktopClient().modelsProviderTest({
        providerId: provider,
        replyCheck: { model, cwd }
      });
      if (seq !== requestSeqRef.current) return;
      setResult(response);
      setState("done");
    } catch {
      if (seq !== requestSeqRef.current) return;
      setResult(null);
      setState("done");
    }
  };

  const failure = result?.reply?.reason;
  const message =
    failure === "auth"
      ? t("sx.live.probeAuth")
      : failure === "timeout"
        ? t("sx.live.probeTimeout")
        : failure === "offline"
          ? t("sx.live.probeOffline")
          : t("sx.live.probeFailed");

  return (
    <div className="col-span-full flex flex-wrap items-center gap-2 border-t border-[var(--border-subtle)] pt-2 text-[11.5px] text-[var(--text-secondary)]">
      {state === "confirm" ? (
        <>
          <span className="min-w-[200px] flex-1">{t("sx.live.probeHelp")}</span>
          <button
            type="button"
            onClick={() => setState("idle")}
            className="rounded px-2 py-1 hover:bg-[var(--bg-hover)]"
          >
            {t("sx.models.back")}
          </button>
          <button
            type="button"
            onClick={check}
            data-testid="confirm-reply-check"
            className="rounded-md bg-[var(--accent-primary)] px-3 py-1.5 font-semibold text-[var(--bg-canvas)] hover:bg-[var(--accent-hover)]"
          >
            {t("sx.live.confirmProbe")}
          </button>
        </>
      ) : state === "waiting" ? (
        <span role="status" className="inline-flex items-center gap-2">
          <LoaderCircle className="h-3.5 w-3.5 animate-spin text-[var(--accent-primary)]" />
          <span>{t("sx.live.verifying")}</span>
        </span>
      ) : (
        <>
          <button
            type="button"
            data-testid="model-reply-check"
            onClick={() => setState("confirm")}
            className="inline-flex items-center gap-1.5 rounded-md px-1 py-1 font-semibold text-[var(--accent-primary)] hover:underline"
          >
            <Activity className="h-3.5 w-3.5" />
            <span>{t("sx.live.verify")}</span>
          </button>
          {state === "done" && (
            <span
              role="status"
              data-testid="reply-check-result"
              data-ok={result?.ok ?? false}
              className="inline-flex flex-wrap items-center gap-1.5 tabular-nums"
            >
              {result?.ok ? (
                <span className="inline-flex flex-wrap items-center gap-1.5 rounded-full border border-[var(--status-ok)]/35 bg-[var(--status-ok-soft)] px-2 py-0.5 text-[11px] text-[var(--status-ok)]">
                  <CheckCircle2 className="h-3.5 w-3.5" />
                  <span>{t("sx.live.probeOK")}</span>
                  {result.reply?.firstMs != null && (
                    <span>
                      · {t("sx.live.firstToken")} {result.reply.firstMs} ms
                    </span>
                  )}
                  <span>
                    · {t("sx.live.roundtrip")} {result.latencyMs} ms
                  </span>
                  {result.reply?.outputTokens != null && (
                    <span>
                      · {t("sx.live.output")} {result.reply.outputTokens} tokens
                    </span>
                  )}
                </span>
              ) : (
                <span className="inline-flex items-center gap-1.5 rounded-md border border-[var(--status-danger)]/35 bg-[var(--status-danger-soft)] px-2 py-0.5 text-[11px] text-[var(--status-danger)]">
                  <AlertCircle className="h-3.5 w-3.5 shrink-0" />
                  <span>{message}</span>
                </span>
              )}
            </span>
          )}
        </>
      )}
    </div>
  );
}
