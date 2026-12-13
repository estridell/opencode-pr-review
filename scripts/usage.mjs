/**
 * @typedef {{
 *   steps: number,
 *   input: number,
 *   output: number,
 *   reasoning: number,
 *   cacheRead: number,
 *   cacheWrite: number,
 *   cost: number,
 *   tools: Record<string, number>,
 * }} Usage
 */

/**
 * @returns {Usage}
 */
export function emptyUsage() {
  return {
    steps: 0,
    input: 0,
    output: 0,
    reasoning: 0,
    cacheRead: 0,
    cacheWrite: 0,
    cost: 0,
    tools: {},
  };
}

/**
 * @param {unknown} value
 * @returns {number}
 */
function count(value) {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : 0;
}

/**
 * @param {Record<string, number>} tools
 * @param {unknown} name
 */
function countTool(tools, name) {
  if (typeof name !== "string" || !name) return;
  tools[name] = (tools[name] ?? 0) + 1;
}

/**
 * Sum token and cost fields from every step_finish event, and count tool
 * calls, including the ones a Code Mode program makes.
 * @param {string} stdout
 * @returns {Usage}
 */
export function parseUsage(stdout) {
  const usage = emptyUsage();
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (event?.type === "tool_use" && typeof event.part === "object") {
      countTool(usage.tools, event.part?.tool);
      const nested = event.part?.state?.metadata?.toolCalls;
      if (Array.isArray(nested))
        for (const call of nested) countTool(usage.tools, call?.tool);
      continue;
    }
    if (event?.type !== "step_finish" || typeof event.part !== "object")
      continue;
    const tokens = event.part?.tokens;
    usage.steps += 1;
    usage.cost += count(event.part?.cost);
    if (!tokens || typeof tokens !== "object") continue;
    usage.input += count(tokens.input);
    usage.output += count(tokens.output);
    usage.reasoning += count(tokens.reasoning);
    usage.cacheRead += count(tokens.cache?.read);
    usage.cacheWrite += count(tokens.cache?.write);
  }
  return usage;
}

/**
 * @param {Usage} usage
 * @param {number} [durationSeconds]
 * @returns {string}
 */
export function formatUsageLine(usage, durationSeconds) {
  const parts = [
    `${usage.input} input tokens`,
    `${usage.output} output tokens`,
    `${usage.reasoning} reasoning tokens`,
    `${usage.cacheRead} cache read`,
    `${usage.cacheWrite} cache write`,
  ];
  if (usage.cost > 0) parts.push(`cost ${usage.cost}`);
  parts.push(`${usage.steps} steps`, `tools ${formatTools(usage.tools)}`);
  if (durationSeconds !== undefined) parts.push(`${durationSeconds}s`);
  return `opencode-pr-review: usage: ${parts.join(", ")}`;
}

/**
 * @param {Record<string, number>} tools
 * @returns {string}
 */
export function formatTools(tools) {
  const entries = Object.entries(tools).sort(([a], [b]) => a.localeCompare(b));
  if (entries.length === 0) return "none";
  return entries.map(([name, calls]) => `${name}×${calls}`).join(" ");
}

/**
 * @param {{model: string, usage: Usage, durationSeconds: number}} options
 * @returns {string}
 */
export function renderUsageSummary(options) {
  const { usage } = options;
  const rows = [
    ["Model", options.model],
    ["Steps", usage.steps],
    ["Tool calls", formatTools(usage.tools)],
    ["Input tokens", usage.input],
    ["Output tokens", usage.output],
    ["Reasoning tokens", usage.reasoning],
    ["Cache read tokens", usage.cacheRead],
    ["Cache write tokens", usage.cacheWrite],
    ["Cost", usage.cost],
    ["Duration (seconds)", options.durationSeconds],
  ];
  return [
    "### OpenCode review usage",
    "",
    "| Metric | Value |",
    "| --- | --- |",
    ...rows.map(([name, value]) => `| ${name} | ${value} |`),
    "",
  ].join("\n");
}

/**
 * One line per step and tool call, with seconds since the first event, so a
 * slow review shows where its time went.
 * @param {string} stdout
 * @returns {string[]}
 */
export function formatTrace(stdout) {
  const lines = [];
  let start;
  for (const rawLine of stdout.split(/\r?\n/)) {
    let event;
    try {
      event = JSON.parse(rawLine);
    } catch {
      continue;
    }
    if (typeof event?.timestamp !== "number") continue;
    start ??= event.timestamp;
    const at = `+${Math.round((event.timestamp - start) / 1000)}s`;
    if (event.type === "step_finish") {
      const reasoning = count(event.part?.tokens?.reasoning);
      lines.push(`${at} step done, ${reasoning} reasoning tokens`);
    } else if (event.type === "tool_use") {
      const input = JSON.stringify(event.part?.state?.input ?? {});
      const status = event.part?.state?.status === "error" ? " (error)" : "";
      lines.push(
        `${at} ${event.part?.tool}${status} ${input.replace(/\s+/g, " ").slice(0, 160)}`,
      );
    }
  }
  return lines;
}
