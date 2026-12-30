/**
 * pages/summary/structured.tsx —— 总结 / 合集总览的 5 小节结构化视图。
 * ---------------------------------------------------------------------------
 * 消费后端已经算好的结构字段（one_line / key_points / timeline / caution /
 * theme / conclusions / watch_order / items），不自己解析 markdown。
 * 一条结构都拆不出来时回落 SummaryMarkdown（保留 data-testid="summary-content"）。
 */
import type { ReactNode } from "react";

import { t } from "../../i18n";
import { SummaryMarkdown } from "../SummaryMarkdown";
import type { Obj } from "../business-shared";
import { safeHttpHref, safeLines, safeRows, safeText, type StructuredRow } from "./format";

export interface StructuredSection {
  id: string;
  testId: string;
  title: string;
  text: string;
  lines: string[];
  rows: StructuredRow[];
}

function section(
  id: string,
  testId: string,
  title: string,
  text: string,
  lines: string[],
  rows: StructuredRow[],
): StructuredSection {
  return { id, testId, title, text, lines, rows };
}

/** 单集总结的 5 小节：核心结论 / 推荐观看顺序 / 要点 / 章节时间线 / 待解问题。 */
export function videoSections(content: Obj): StructuredSection[] {
  return [
    section(
      "core-conclusion",
      "summary-structured-core-conclusion",
      t("summary.structured.coreConclusion"),
      safeText(content.one_line),
      safeLines(content.conclusions),
      [],
    ),
    section(
      "watch-order",
      "summary-structured-watch-order",
      t("summary.structured.watchOrder"),
      "",
      [],
      safeRows(content.watch_order, ["title"], ["reason"]),
    ),
    section(
      "key-points",
      "summary-structured-key-points",
      t("summary.structured.keyPoints"),
      "",
      safeLines(content.key_points),
      [],
    ),
    section(
      "chapters",
      "summary-structured-chapters",
      t("summary.structured.chapters"),
      "",
      [],
      safeRows(content.timeline, ["t", "title"], ["text", "one_line"]),
    ),
    section(
      "questions",
      "summary-structured-questions",
      t("summary.structured.questions"),
      safeText(content.caution),
      [],
      [],
    ),
  ];
}

/** 合集总览的 5 小节：主题与结论 / 推荐观看顺序 / 分集条目 / 时间线 / 备注。 */
export function collectionSections(content: Obj): StructuredSection[] {
  return [
    section(
      "core-conclusion",
      "summary-structured-core-conclusion",
      t("summary.structured.coreConclusion"),
      safeText(content.theme),
      safeLines(content.conclusions),
      [],
    ),
    section(
      "watch-order",
      "summary-structured-watch-order",
      t("summary.collection.overview.watchOrder"),
      "",
      [],
      safeRows(content.watch_order, ["title"], ["reason"]),
    ),
    section(
      "key-points",
      "summary-structured-key-points",
      t("summary.structured.keyPoints"),
      "",
      [],
      safeRows(content.items, ["title"], ["one_line"]),
    ),
    section(
      "chapters",
      "summary-structured-chapters",
      t("summary.structured.chapters"),
      "",
      [],
      safeRows(content.timeline, ["title", "t"], ["one_line", "text"]),
    ),
    section(
      "questions",
      "summary-structured-questions",
      t("summary.structured.questions"),
      "",
      safeLines(content.notes),
      [],
    ),
  ];
}

export function hasStructuredData(sections: StructuredSection[]): boolean {
  return sections.some((item) => item.text.length > 0 || item.lines.length > 0 || item.rows.length > 0);
}

function SectionBody({ item }: { item: StructuredSection }): ReactNode {
  return (
    <div className="wb-summary-structured__body">
      {item.text ? <p>{item.text}</p> : null}
      {item.lines.length > 0 ? (
        <ul>
          {item.lines.map((line, index) => (
            <li key={item.id + "-line-" + index}>{line}</li>
          ))}
        </ul>
      ) : null}
      {item.rows.length > 0 ? (
        <ol>
          {item.rows.map((row) => {
            const safeHref = safeHttpHref(row.href);
            return (
              <li key={item.id + "-row-" + row.key}>
                <strong>{row.title}</strong>
                {row.detail ? <> — <span>{row.detail}</span></> : null}
                {safeHref ? (
                  <>
                    {" "}
                    <a href={safeHref} target="_blank" rel="noopener noreferrer">
                      {safeHref}
                    </a>
                  </>
                ) : null}
              </li>
            );
          })}
        </ol>
      ) : null}
    </div>
  );
}

/**
 * 结构化视图 + 正文。data-testid="summary-content" 由 SummaryMarkdown 提供；
 * 正文为空但结构在场时用一个空锚点补位，保证这个锚点永远只有一个在场。
 */
export function SummaryStructuredView({
  sections,
  markdown,
}: {
  sections: StructuredSection[];
  markdown: string;
}): ReactNode {
  if (!hasStructuredData(sections)) {
    return (
      <>
        <div className="wb-page__notice">{t("summary.structured.empty")}</div>
        <SummaryMarkdown text={markdown} />
      </>
    );
  }
  return (
    <div className="wb-summary-structured" data-testid="summary-structured" aria-label={t("summary.structured.title")}>
      {sections.filter((item) => item.text.length > 0 || item.lines.length > 0 || item.rows.length > 0).map((item) => (
        <section key={item.id} className="wb-summary-structured__section" data-testid={item.testId}>
          <h4 className="wb-summary-structured__title">{item.title}</h4>
          <SectionBody item={item} />
        </section>
      ))}
      {markdown ? <SummaryMarkdown text={markdown} /> : <div className="wb-summary-structured__body" data-testid="summary-content" />}
    </div>
  );
}
