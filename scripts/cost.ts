export function estimate(input: {
  executions: number;
  requests: number;
  cpuMs: number;
  doRequests: number;
  doGbSeconds: number;
  sqlGB: number;
  rowsWritten: number;
  rowsRead: number;
  vectors: number;
  vectorQueries: number;
  embeddingTokens: number;
}) {
  const over = (used: number, included: number) => Math.max(0, used - included);
  const millionUnits = (used: number, included: number) =>
    Math.ceil(over(used, included) / 1e6);
  return {
    workersPlan: 5,
    dynamicWorkers: over(input.executions, 1000) * 0.002,
    workerRequests: (over(input.requests, 1e7) / 1e6) * 0.3,
    workerCPU: (over(input.cpuMs, 3e7) / 1e6) * 0.02,
    durableRequests: millionUnits(input.doRequests, 1e6) * 0.15,
    durableDuration: millionUnits(input.doGbSeconds, 400000) * 12.5,
    sqlStorage: over(input.sqlGB, 5) * 0.2,
    sqlWrites: over(input.rowsWritten, 5e7) / 1e6,
    sqlReads: (over(input.rowsRead, 25e9) / 1e6) * 0.001,
    vectorQueries:
      (over((input.vectors + input.vectorQueries) * 384, 5e7) / 1e6) * 0.01,
    vectorStorage: (over(input.vectors * 384, 1e7) / 1e8) * 0.05,
    embeddingsBeforeFreeAllowance: (input.embeddingTokens / 1e6) * 0.0202,
  };
}
if (import.meta.url === `file://${process.argv[1]}`) {
  const executions = Number(process.argv[2] ?? 3000);
  const costs = estimate({
    executions,
    requests: executions * 4,
    cpuMs: executions * 30,
    doRequests: executions * 6,
    doGbSeconds: executions * 0.01,
    sqlGB: 2,
    rowsWritten: 1e6,
    rowsRead: 1e8,
    vectors: 100000,
    vectorQueries: executions,
    embeddingTokens: 1e6,
  });
  console.log(
    JSON.stringify(
      { ...costs, total: Object.values(costs).reduce((a, b) => a + b, 0) },
      null,
      2,
    ),
  );
}
