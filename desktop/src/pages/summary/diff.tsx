/**
 * pages/summary/diff.tsx —— 版本对比面板。
 * ---------------------------------------------------------------------------
 * 后端只给「当前版」与「正在查看的那一版」的全文，两版逐行 LCS 比一遍，
 * 产出 added / removed / changed 三类行。整段替换（删一行紧跟加一行）合成 changed，
 * 免得同一处改动在面板上刷成两行。
 */
import type { ReactNode } from "react";

import { t } from "../../i18n";

export type DiffKind = "added" | "removed" | "changed";

export interface DiffRow {
  kind: DiffKind;
  text: string;
  key: string;
}

/** 两行数相乘超过这个量级就不做 LCS 了，退化成整段替换。 */
const MAX_CELLS = 2_000_000;

function splitLines(text: string): string[] {
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

function mergeReplacements(rows: DiffRow[]): DiffRow[] {
  const out: DiffRow[] = [];
  let index = 0;
  while (index < rows.length) {
    const current = rows[index];
    const next = rows[index + 1];
    if (current.kind === "removed" && next && next.kind === "added") {
      out.push({ kind: "changed", text: current.text + " → " + next.text, key: "c" + index });
      index += 2;
      continue;
    }
    out.push(current);
    index += 1;
  }
  return out;
}

export function diffLines(fromText: string, toText: string): DiffRow[] {
  const a = splitLines(fromText);
  const b = splitLines(toText);
  const n = a.length;
  const m = b.length;
  if (n === 0 && m === 0) return [];
  if (n * m > MAX_CELLS) {
    const coarse: DiffRow[] = [];
    a.forEach((line, index) => coarse.push({ kind: "removed", text: line, key: "r" + index }));
    b.forEach((line, index) => coarse.push({ kind: "added", text: line, key: "a" + index }));
    return mergeReplacements(coarse);
  }
  const table: number[][] = [];
  for (let i = 0; i <= n; i += 1) table.push(new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      table[i][j] = a[i] === b[j] ? table[i + 1][j + 1] + 1 : Math.max(table[i + 1][j], table[i][j + 1]);
    }
  }
  const rows: DiffRow[] = [];
  let i = 0;
  let j = 0;
  let seed = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      i += 1;
      j += 1;
      continue;
    }
    if (table[i + 1][j] >= table[i][j + 1]) {
      rows.push({ kind: "removed", text: a[i], key: "r" + seed });
      seed += 1;
      i += 1;
    } else {
      rows.push({ kind: "added", text: b[j], key: "a" + seed });
      seed += 1;
      j += 1;
    }
  }
  while (i < n) {
    rows.push({ kind: "removed", text: a[i], key: "r" + seed });
    seed += 1;
    i += 1;
  }
  while (j < m) {
    rows.push({ kind: "added", text: b[j], key: "a" + seed });
    seed += 1;
    j += 1;
  }
  return mergeReplacements(rows);
}

function kindLabel(kind: DiffKind): string {
  if (kind === "added") return t("summary.diff.added");
  if (kind === "removed") return t("summary.diff.removed");
  return t("summary.diff.changed");
}

function rowClass(kind: DiffKind): string {
  if (kind === "added") return "wb-summary-diff__row wb-summary-diff__row--added";
  if (kind === "removed") return "wb-summary-diff__row wb-summary-diff__row--removed";
  return "wb-summary-diff__row wb-summary-diff__row--changed";
}

export function SummaryDiffPanel({
  fromVersion,
  toVersion,
  fromText,
  toText,
}: {
  fromVersion: number;
  toVersion: number;
  fromText: string;
  toText: string;
}): ReactNode {
  const rows = diffLines(fromText, toText);
  return (
    <div className="wb-summary-diff" data-testid="summary-diff">
      <div className="wb-summary-diff__head">
        <span>{t("summary.diff.title", { from: fromVersion, to: toVersion })}</span>
        <span>{rows.length === 0 ? t("summary.diff.empty") : String(rows.length)}</span>
      </div>
      <div data-testid="summary-diff-rows">
        {rows.map((row) => (
          <div key={row.key} className={rowClass(row.kind)}>
            <span className="wb-summary-diff__gutter">{kindLabel(row.kind)}</span>
            <span>{row.text}</span>
          </div>
        ))}
      </div>
    </div>
  );
}
