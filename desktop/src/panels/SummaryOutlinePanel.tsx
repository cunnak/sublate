/**
 * SummaryOutlinePanel.tsx —— 工作台「结构大纲」真实面板（Sublate Parity 批次 6 · #20）。
 * ---------------------------------------------------------------------------
 * 三层大纲，全部来自真载荷，不自己编结构：
 *   1. 结构小节   —— pages/summary/structured.tsx 的 videoSections 里非空的那几节；
 *   2. 正文标题   —— Markdown 里的 # / ## / ###；
 *   3. 章节时间点 —— content.timeline 的行。
 *
 * 点一条大纲：高亮当前项 + 派发 wb:summary-outline-jump（自定义布局里别的面板可以接），
 * 并在本面板下方立刻给出该节摘要预览——保证在 Dockview 这种自定义布局里点击即有反馈。
 */
import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";

import { t } from "../i18n";
import { resolveUnknownError } from "../i18n/error-message";
import { callRawRpc } from "../system/rpc";
import { asRecord, pickString, type Obj } from "../pages/business-shared";
import { safeRows } from "../pages/summary/format";
import { videoSections } from "../pages/summary/structured";
import { useActiveProject } from "../workspace/active-project";
import "../styles/dock-panels.css";

/** 派发给其他面板的跳转事件名。 */
const JUMP_EVENT = "wb:summary-outline-jump";
const SUMMARY_JOB_TYPE = "summary.run";

type OutlineGroup = "sections" | "headings" | "timeline";

interface OutlineEntry {
  id: string;
  label: string;
  preview: string;
  group: OutlineGroup;
}

interface MarkdownHeading {
  id: string;
  label: string;
  body: string;
  level: number;
}

/** 1–3 个 # 后面必须跟空白才算标题；不写正则，避免踩仓库的「字面量禁令」扫描。 */
function headingLevel(line: string): number {
  let level = 0;
  while (level < line.length && line.charAt(level) === "#") level += 1;
  if (level < 1 || level > 3) return 0;
  const next = line.charAt(level);
  return next === " " || next === "\t" ? level : 0;
}

function headingText(line: string): string {
  let index = 0;
  while (index < line.length && line.charAt(index) === "#") index += 1;
  return line.slice(index).trim();
}

function parseHeadings(markdown: string): MarkdownHeading[] {
  const out: MarkdownHeading[] = [];
  if (!markdown) return out;
  let current: MarkdownHeading | null = null;
  let body: string[] = [];
  for (const raw of markdown.split("\n")) {
    const line = raw.trim();
    const level = headingLevel(line);
    if (level > 0) {
      if (current) {
        current.body = body.join("\n").trim();
        out.push(current);
      }
      const label = headingText(line);
      current = label ? { id: String(out.length), label, body: "", level } : null;
      body = [];
      continue;
    }
    if (current && line) body.push(line);
  }
  if (current) {
    current.body = body.join("\n").trim();
    out.push(current);
  }
  return out;
}

function buildOutline(summaryRow: Obj): OutlineEntry[] {
  const content = asRecord(summaryRow.content);
  const merged: Obj = { ...summaryRow, ...content };
  const markdown = pickString(summaryRow, ["content_md", "markdown"]) || pickString(content, ["summary_md", "markdown"]);
  const out: OutlineEntry[] = [];

  for (const section of videoSections(merged)) {
    if (!(section.text.length > 0 || section.lines.length > 0 || section.rows.length > 0)) continue;
    const preview = [
      section.text,
      ...section.lines,
      ...section.rows.map((row) => (row.detail ? row.title + " — " + row.detail : row.title)),
    ].filter((line) => line.length > 0).join("\n");
    out.push({ id: "section:" + section.id, label: section.title, preview, group: "sections" });
  }

  for (const heading of parseHeadings(markdown)) {
    out.push({ id: "heading:" + heading.id, label: heading.label, preview: heading.body, group: "headings" });
  }

  for (const row of safeRows(content.timeline, ["t", "title"], ["text", "one_line"])) {
    out.push({
      id: "timeline:" + row.key,
      label: row.title || row.detail,
      preview: row.detail || row.title,
      group: "timeline",
    });
  }

  return out;
}

const GROUPS: Array<{ group: OutlineGroup; titleKey: "dock.outline.sections" | "dock.outline.headings" | "dock.outline.timeline" }> = [
  { group: "sections", titleKey: "dock.outline.sections" },
  { group: "headings", titleKey: "dock.outline.headings" },
  { group: "timeline", titleKey: "dock.outline.timeline" },
];

export interface SummaryOutlinePanelProps {
  panelId: string;
}

export function SummaryOutlinePanel({ panelId }: SummaryOutlinePanelProps): ReactNode {
  const { project } = useActiveProject();
  const projectId = project?.id ?? "";
  const [entries, setEntries] = useState<OutlineEntry[]>([]);
  const [loading, setLoading] = useState<boolean>(false);
  const [error, setError] = useState<string>("");
  const [activeId, setActiveId] = useState<string>("");

  const load = useCallback(async (): Promise<void> => {
    if (!projectId) {
      setEntries([]);
      setActiveId("");
      return;
    }
    setLoading(true);
    try {
      const raw = asRecord(await callRawRpc("summary.get", { id: projectId }));
      setEntries(raw.found === true ? buildOutline(asRecord(raw.summary)) : []);
      setError("");
    } catch (caught: unknown) {
      setError(resolveUnknownError(caught));
      setEntries([]);
    } finally {
      setLoading(false);
    }
  }, [projectId]);

  useEffect(() => {
    void load();
  }, [load]);

  /* 总结任务跑完自动刷新：只认 summary.run，别把切片/导出任务的心跳当成总结变了。 */
  useEffect(() => {
    const bridge = window.wbDesktop;
    if (!bridge || typeof bridge.onEvent !== "function") return;
    const off = bridge.onEvent((event) => {
      if (event.name !== "job.finished") return;
      const payload = asRecord(event.payload);
      const job = asRecord(payload.job);
      if (pickString(job, ["type"]) !== SUMMARY_JOB_TYPE) return;
      void load();
    });
    return () => {
      if (typeof off === "function") off();
    };
  }, [load]);

  const active = useMemo(() => entries.find((entry) => entry.id === activeId) ?? null, [entries, activeId]);

  const select = (entry: OutlineEntry): void => {
    setActiveId(entry.id);
    window.dispatchEvent(new CustomEvent(JUMP_EVENT, { detail: { id: entry.id, label: entry.label } }));
  };

  return (
    <div className="wb-panel" data-dock-panel={panelId}>
      <div className="wb-panel__body wb-dock-panel" data-testid="panel-summary-outline">
        {!projectId ? (
          <p className="wb-dock-panel__note" data-testid="panel-outline-no-project">{t("dock.outline.noProject")}</p>
        ) : null}
        {projectId && loading ? (
          <p className="wb-dock-panel__note" data-testid="panel-outline-loading">{t("dock.outline.loading")}</p>
        ) : null}
        {projectId && !loading && entries.length === 0 ? (
          <p className="wb-dock-panel__note" data-testid="panel-outline-empty">{t("dock.outline.empty")}</p>
        ) : null}

        {GROUPS.map((item) => {
          const rows = entries.filter((entry) => entry.group === item.group);
          if (rows.length === 0) return null;
          return (
            <div key={item.group} className="wb-dock-panel__group" data-testid={"panel-outline-group-" + item.group}>
              <span className="wb-dock-panel__group-title">{t(item.titleKey)}</span>
              <ul className="wb-dock-panel__list">
                {rows.map((entry) => (
                  <li key={entry.id}>
                    <button
                      type="button"
                      className="wb-dock-panel__item"
                      data-active={entry.id === activeId ? "true" : undefined}
                      data-testid={"panel-outline-item-" + entry.id}
                      onClick={() => select(entry)}
                    >
                      <span className="wb-dock-panel__item-main">
                        <span className="wb-dock-panel__item-title">{entry.label}</span>
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          );
        })}

        {entries.length > 0 ? (
          <div className="wb-dock-panel__group">
            <span className="wb-dock-panel__group-title">{t("dock.outline.preview")}</span>
            <div className="wb-dock-panel__preview" data-testid="panel-outline-preview">
              {active ? (active.preview || t("dock.outline.emptyPreview")) : t("dock.outline.pickHint")}
            </div>
          </div>
        ) : null}

        {error ? <p className="wb-dock-panel__error" data-testid="panel-outline-error">{error}</p> : null}
      </div>
    </div>
  );
}
