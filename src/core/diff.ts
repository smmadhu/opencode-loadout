/**
 * Small line-based diff used for previews before writing config/skill files.
 * Output lines are prefixed with `  ` (context), `- ` (removed) or `+ ` (added).
 */

interface Op {
  kind: "equal" | "delete" | "insert";
  text: string;
}

export function lineDiff(before: string, after: string, context = 2): string[] {
  if (before === after) return [];

  const beforeLines = before === "" ? [] : before.replace(/\r\n?/g, "\n").split("\n");
  const afterLines = after === "" ? [] : after.replace(/\r\n?/g, "\n").split("\n");

  // Drop a trailing empty element caused by a final newline so previews stay tidy.
  if (beforeLines.length > 0 && beforeLines[beforeLines.length - 1] === "") beforeLines.pop();
  if (afterLines.length > 0 && afterLines[afterLines.length - 1] === "") afterLines.pop();

  if (beforeLines.length === 0) return afterLines.map((line) => `+ ${line}`);
  if (afterLines.length === 0) return beforeLines.map((line) => `- ${line}`);

  // Trim common prefix/suffix to keep the LCS table small.
  let prefix = 0;
  while (
    prefix < beforeLines.length &&
    prefix < afterLines.length &&
    beforeLines[prefix] === afterLines[prefix]
  ) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < beforeLines.length - prefix &&
    suffix < afterLines.length - prefix &&
    beforeLines[beforeLines.length - 1 - suffix] === afterLines[afterLines.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const middleBefore = beforeLines.slice(prefix, beforeLines.length - suffix);
  const middleAfter = afterLines.slice(prefix, afterLines.length - suffix);

  const ops: Op[] = [];
  for (let i = 0; i < prefix; i += 1) ops.push({ kind: "equal", text: beforeLines[i]! });

  if (middleBefore.length * middleAfter.length > 250_000) {
    for (const line of middleBefore) ops.push({ kind: "delete", text: line });
    for (const line of middleAfter) ops.push({ kind: "insert", text: line });
  } else {
    ops.push(...lcsOps(middleBefore, middleAfter));
  }

  for (let i = beforeLines.length - suffix; i < beforeLines.length; i += 1) {
    ops.push({ kind: "equal", text: beforeLines[i]! });
  }

  return withContext(ops, context);
}

function lcsOps(a: readonly string[], b: readonly string[]): Op[] {
  const n = a.length;
  const m = b.length;
  // lengths[i][j] = LCS length of a[i..] and b[j..]
  const lengths: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      lengths[i]![j] =
        a[i] === b[j]
          ? lengths[i + 1]![j + 1]! + 1
          : Math.max(lengths[i + 1]![j]!, lengths[i]![j + 1]!);
    }
  }

  const ops: Op[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      ops.push({ kind: "equal", text: a[i]! });
      i += 1;
      j += 1;
    } else if (lengths[i + 1]![j]! >= lengths[i]![j + 1]!) {
      ops.push({ kind: "delete", text: a[i]! });
      i += 1;
    } else {
      ops.push({ kind: "insert", text: b[j]! });
      j += 1;
    }
  }
  while (i < n) {
    ops.push({ kind: "delete", text: a[i]! });
    i += 1;
  }
  while (j < m) {
    ops.push({ kind: "insert", text: b[j]! });
    j += 1;
  }
  return ops;
}

function withContext(ops: readonly Op[], context: number): string[] {
  const keep = new Array<boolean>(ops.length).fill(false);
  for (let i = 0; i < ops.length; i += 1) {
    if (ops[i]!.kind === "equal") continue;
    const from = Math.max(0, i - context);
    const to = Math.min(ops.length - 1, i + context);
    for (let j = from; j <= to; j += 1) keep[j] = true;
  }

  const out: string[] = [];
  let skipped = false;
  for (let i = 0; i < ops.length; i += 1) {
    if (!keep[i]) {
      skipped = true;
      continue;
    }
    if (skipped && out.length > 0) out.push("  …");
    skipped = false;
    const op = ops[i]!;
    const prefix = op.kind === "equal" ? "  " : op.kind === "delete" ? "- " : "+ ";
    out.push(prefix + op.text);
  }
  if (skipped && out.length > 0) out.push("  …");
  return out;
}
