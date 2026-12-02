/**
 * SummaryMarkdown.tsx —— 总结正文的安全 Markdown 渲染器。
 * 不产生 HTML 字符串，不用 dangerouslySetInnerHTML：只把受限语法映射成 React 元素。
 * 支持：`#` / `##` / `###`、无序/有序列表、引用、`---`、`**粗体**`、行内 `代码`。
 */
import type { ReactNode } from "react";

function renderInline(text: string, keyPrefix: string): ReactNode[] {
  const parts = text.split(/(\*\*[^*]+\*\*|`[^`]+`)/g);
  return parts
    .map((part, index) => {
      if (!part) return null;
      const key = keyPrefix + "-inline-" + index;
      if (part.startsWith("**") && part.endsWith("**") && part.length > 4) {
        return <strong key={key}>{part.slice(2, -2)}</strong>;
      }
      if (part.startsWith("`") && part.endsWith("`") && part.length > 2) {
        return <code key={key}>{part.slice(1, -1)}</code>;
      }
      return part;
    })
    .filter((part) => part !== null);
}

function isBlockStart(line: string): boolean {
  const trimmed = line.trim();
  return (
    /^(#{1,3})\s+/.test(trimmed) ||
    /^---+$/.test(trimmed) ||
    /^>\s?/.test(trimmed) ||
    /^\s*[-*+]\s+/.test(line) ||
    /^\s*\d+[.)]\s+/.test(line)
  );
}

export function SummaryMarkdown({ text }: { text: string }): ReactNode {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const blocks: ReactNode[] = [];
  let index = 0;
  let keySeed = 0;
  const nextKey = (prefix: string): string => prefix + "-" + keySeed++;

  while (index < lines.length) {
    const line = lines[index];
    if (!line.trim()) {
      index += 1;
      continue;
    }

    const heading = /^(#{1,3})\s+(.*)$/.exec(line.trim());
    if (heading) {
      const level = heading[1].length;
      const content = renderInline(heading[2], nextKey("heading"));
      const key = nextKey("heading-block");
      blocks.push(
        level === 1 ? <h1 key={key}>{content}</h1>
          : level === 2 ? <h2 key={key}>{content}</h2>
            : <h3 key={key}>{content}</h3>,
      );
      index += 1;
      continue;
    }

    if (/^---+$/.test(line.trim())) {
      blocks.push(<hr key={nextKey("rule")} />);
      index += 1;
      continue;
    }

    if (/^>\s?/.test(line.trim())) {
      const quote: string[] = [];
      while (index < lines.length && /^>\s?/.test(lines[index].trim())) {
        quote.push(lines[index].trim().replace(/^>\s?/, ""));
        index += 1;
      }
      blocks.push(
        <blockquote key={nextKey("quote")}>
          <p>{renderInline(quote.join(" "), nextKey("quote-inline"))}</p>
        </blockquote>,
      );
      continue;
    }

    if (/^\s*[-*+]\s+/.test(line)) {
      const items: ReactNode[] = [];
      while (index < lines.length && /^\s*[-*+]\s+/.test(lines[index])) {
        items.push(<li key={nextKey("ul-item")}>{renderInline(lines[index].replace(/^\s*[-*+]\s+/, ""), nextKey("ul-inline"))}</li>);
        index += 1;
      }
      blocks.push(<ul key={nextKey("ul")}>{items}</ul>);
      continue;
    }

    if (/^\s*\d+[.)]\s+/.test(line)) {
      const items: ReactNode[] = [];
      while (index < lines.length && /^\s*\d+[.)]\s+/.test(lines[index])) {
        items.push(<li key={nextKey("ol-item")}>{renderInline(lines[index].replace(/^\s*\d+[.)]\s+/, ""), nextKey("ol-inline"))}</li>);
        index += 1;
      }
      blocks.push(<ol key={nextKey("ol")}>{items}</ol>);
      continue;
    }

    const paragraph: string[] = [];
    while (index < lines.length && lines[index].trim() && !isBlockStart(lines[index])) {
      paragraph.push(lines[index].trim());
      index += 1;
    }
    blocks.push(<p key={nextKey("p")}>{renderInline(paragraph.join(" "), nextKey("p-inline"))}</p>);
  }

  if (blocks.length === 0) return null;
  return <div className="wb-markdown" data-testid="summary-content">{blocks}</div>;
}
