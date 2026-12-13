export function estimatedCost(usd: number): string {
  return usd < 0.000001 ? "<$0.000001" : "$" + usd.toFixed(usd < 0.01 ? 6 : 3);
}
