import React, { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { DEFAULT_MASCOT, mascotSource, type MascotAction, type MascotOutfit, type MascotPose } from "@shared/mascot";
import { activityRemark, finishRemark, sessionGesture, type MascotSession } from "../../lib/mascot-activity";
import { useIsSessionAborting } from "../../lib/abort-state";
import { useDesktopStore } from "../../store/useDesktopStore";

const reducedQuery = "(prefers-reduced-motion: reduce)";
function subscribeMotion(notify: () => void) {
  const media = window.matchMedia(reducedQuery);
  media.addEventListener("change", notify);
  return () => media.removeEventListener("change", notify);
}
function subscribeVisibility(notify: () => void) {
  document.addEventListener("visibilitychange", notify);
  return () => document.removeEventListener("visibilitychange", notify);
}
export function useMascotReducedMotion() {
  const motion = useDesktopStore((s) => s.settings.appearance.motion);
  const reduced = useSyncExternalStore(subscribeMotion, () => window.matchMedia(reducedQuery).matches, () => true);
  return motion === "reduced" || (motion !== "full" && reduced);
}

export const MascotImage = React.memo(function MascotImage({
  outfit, pose
}: { outfit: MascotOutfit; pose: MascotPose }) {
  const animated = useDesktopStore((s) => s.settings.mascot?.animated ?? DEFAULT_MASCOT.animated);
  const reduced = useMascotReducedMotion();
  const visible = useSyncExternalStore(subscribeVisibility, () => !document.hidden, () => false);
  const play = animated && visible && !reduced;
  const src = mascotSource(outfit, pose, play);
  return (
    <img
      src={src}
      alt=""
      width={256}
      height={256}
      draggable={false}
      decoding="async"
      className="pointer-events-none block h-full w-full select-none object-contain"
    />
  );
});

function useSessionPose(session: MascotSession): MascotAction {
  const { running, stopping, messages, awaitingApproval } = session;
  const gesture = sessionGesture(session);
  const wasRunning = useRef(false);
  const [celebrating, setCelebrating] = useState(false);
  const [greeted, setGreeted] = useState(false);

  useEffect(() => {
    if (wasRunning.current && !running) {
      const result = finishRemark({ running, stopping, messages, awaitingApproval });
      setCelebrating(result === "done" || result === "review");
    } else if (running || stopping || awaitingApproval) {
      setCelebrating(false);
    }
    wasRunning.current = running && !stopping;
  }, [running, stopping, messages, awaitingApproval]);

  useEffect(() => {
    if (!celebrating) return;
    const timer = window.setTimeout(() => setCelebrating(false), 3200);
    return () => window.clearTimeout(timer);
  }, [celebrating]);

  useEffect(() => {
    if (gesture !== "wave") return;
    const timer = window.setTimeout(() => setGreeted(true), 6000);
    return () => window.clearTimeout(timer);
  }, [gesture]);

  if (gesture === "wave" && greeted) return "rest";
  return gesture === "rest" && celebrating && !stopping ? "cheer" : gesture;
}

const noMessages: MascotSession["messages"] = [];

// The separate desktop window receives only local cues, never the conversation.
function ActiveGesture({ sessionId }: { sessionId: string | null }) {
  const messages = useDesktopStore((s) => sessionId ? s.messagesBySession[sessionId] ?? noMessages : noMessages);
  const running = useDesktopStore((s) => Boolean(s.sessions.find((item) => item.id === sessionId)?.isRunning));
  const awaitingApproval = useDesktopStore((s) => Boolean(sessionId && s.approvals.some(
    (item) => !item.sessionId || item.sessionId === sessionId
  )));
  const stopping = useIsSessionAborting(sessionId);
  const session = { messages, running, stopping, awaitingApproval };
  const action = useSessionPose(session);
  const chatter = useDesktopStore((s) => s.settings.mascot?.chatter ?? DEFAULT_MASCOT.chatter);
  const cue = chatter === "off" ? null : activityRemark(session);
  const last = useRef<{ running: boolean; cue: typeof cue } | null>(null);
  useEffect(() => {
    void window.equaxis?.mascotGesture?.(action).catch(() => {
      // The desktop shell may already be shutting down or on an older build.
    });
  }, [action]);
  useEffect(() => {
    const previous = last.current;
    const active = running && !stopping && chatter !== "off";
    last.current = { running: active, cue };
    if (previous?.running === active && previous.cue === cue) return;
    const ended = previous?.running && !running && !stopping && chatter !== "off";
    const remark = cue ?? (ended ? finishRemark({ messages, running, stopping, awaitingApproval }) : null);
    void window.equaxis?.mascotRemark?.(remark).catch(() => {
      // The workbench can close while the last reply is being delivered.
    });
  }, [cue, chatter, running, stopping, messages, awaitingApproval]);
  return null;
}

export function MascotActivity() {
  const sessionId = useDesktopStore((s) => s.activeSessionId);
  const enabled = useDesktopStore((s) => s.settings.mascot?.enabled ?? DEFAULT_MASCOT.enabled);
  if (!enabled || !window.equaxis?.mascotGesture) return null;
  return <ActiveGesture key={sessionId} sessionId={sessionId} />;
}
