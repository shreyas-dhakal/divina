import type { PromiseRecord } from "@getdivina/spec";

export const anchorLists = ["files", "symbols", "keys", "literals", "ignore"] as const;

function decimal(value: number): string {
  const [mantissa, exponent] = String(value).split("e");
  if (exponent === undefined) return mantissa!;
  const sign = value < 0 ? "-" : "";
  const [whole, fraction = ""] = mantissa!.slice(sign.length).split(".");
  const digits = whole! + fraction;
  const point = whole!.length + Number(exponent);
  if (point <= 0) return sign + "0." + "0".repeat(-point) + digits;
  if (point >= digits.length) return sign + digits + "0".repeat(point - digits.length);
  return sign + digits.slice(0, point) + "." + digits.slice(point);
}

function quoteItem(text: string): string {
  return text.includes(",") || text !== text.trim() ? "`" + text + "`" : text;
}

function renderMap(values: Record<string, string | number | boolean>): string {
  return Object.keys(values).sort().map((key) => {
    const value = values[key]!;
    const text = typeof value === "number" ? decimal(value) : String(value);
    return `${key} = ${quoteItem(text)}`;
  }).join(", ");
}

export function renderSection(record: PromiseRecord): string {
  const lines = [
    `## ${record.id}`,
    `- promise: ${record.promise}`,
    `- source: ${record.source}`,
    `- severity: ${record.severity}`,
  ];
  if (record.owner !== undefined) lines.push(`- owner: ${record.owner}`);
  if (record.enforce !== undefined) lines.push(`- enforce: ${record.enforce}`);
  if (record.value !== undefined) lines.push(`- value: ${renderMap(record.value)}`);
  if (record.scope !== undefined) lines.push(`- scope: ${renderMap(record.scope)}`);
  if (record.anchors !== undefined) {
    lines.push("- anchors:");
    for (const key of anchorLists) {
      const items = record.anchors[key];
      if (items !== undefined) lines.push(`  - ${key}: ${(key === "literals" ? items : items.map(quoteItem)).join(", ")}`);
    }
    if (record.anchors.confirmed !== undefined) lines.push(`  - confirmed: ${record.anchors.confirmed}`);
  }
  return lines.join("\n");
}

export function renderPromises(records: PromiseRecord[]): string {
  return ["# Promises", ...records.map(renderSection)].join("\n\n") + "\n";
}
