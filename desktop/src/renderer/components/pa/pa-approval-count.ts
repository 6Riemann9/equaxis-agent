export function countNodeApprovals(
  nodeId: string,
  snapApprovals: readonly { id: string }[] | undefined,
  liveApprovalsByNode: Record<string, Record<string, unknown>>,
  recentlyResolvedApprovals: Record<string, number>
): number {
  const ids = new Set<string>();
  const nowMs = Date.now();
  for (const a of snapApprovals ?? []) {
    const resolvedAt = recentlyResolvedApprovals[a.id];
    if (!resolvedAt || nowMs - resolvedAt > 6_000) ids.add(a.id);
  }
  for (const a of Object.values(liveApprovalsByNode[nodeId] ?? {})) {
    const id = (a as { id?: string })?.id;
    if (!id) continue;
    const resolvedAt = recentlyResolvedApprovals[id];
    if (!resolvedAt || nowMs - resolvedAt > 6_000) ids.add(id);
  }
  return ids.size;
}
