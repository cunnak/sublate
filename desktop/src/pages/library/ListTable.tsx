/**
 * library/ListTable.tsx —— 素材库列表（缩略图 / 缺文件红标 / 归档与代理标记）。
 * ---------------------------------------------------------------------------
 * 列序是**契约**：checkbox / 标题 / 阶段 / 时长 / 大小 / 创建时间 ——
 * e2e 的截断判据读第 5、6 格（大小、创建时间），少一列就会把时长当大小。
 * 缩略图走 window.wbDesktop.mediaUrl()，只有 app.info 授权过 media_root 才显示；
 * 拿不到桥或加载失败一律回落图标，绝不出现破图。
 */
import { Film } from "lucide-react";
import type { ReactNode } from "react";

import { truncatePathMiddle } from "../../../shared/path-utils";
import { ContextMenu } from "../../components/ui/ContextMenu";
import { Icon } from "../../components/ui/Icon";
import { t } from "../../i18n";
import { tKey } from "../business-shared";
import { stageLabel } from "../library-logic";
import { durationText, formatCreatedAt, sizeText, type LibraryRow } from "./types";

/**
 * 缩略图地址：只有桥在、后端给了 thumb、且主进程已完成 media_root 授权时才返回。
 *
 * `mediaReady` 是首屏竞态的唯一闸：挂载时 library.list 与 app.info 并发，前者先回时
 * `MediaProtocol.roots` 还没登记 media_root，此时挂 <img> 必吃 403（真窗实测
 * `Failed to load resource: 403`）。等 app.info 的 promise 落定再放行，一次 403 都不会发。
 */
export function thumbUrl(row: LibraryRow, mediaReady: boolean): string | null {
  if (!mediaReady) return null;
  if (!row.hasThumb || !row.thumb) return null;
  const bridge = typeof window === "undefined" ? undefined : window.wbDesktop;
  if (!bridge || typeof bridge.mediaUrl !== "function") return null;
  try {
    const url = bridge.mediaUrl(row.thumb);
    return url || null;
  } catch {
    return null;
  }
}

export interface ListTableProps {
  rows: LibraryRow[];
  selectedId: string;
  checked: Set<string>;
  /** app.info 已返回、media_root 已进白名单；false 时一律用图标占位。 */
  mediaReady: boolean;
  onSelect: (id: string) => void;
  onChecked: (next: Set<string>) => void;
  menuFor: (row: LibraryRow) => Parameters<typeof ContextMenu>[0]["items"];
}

export function ListTable({ rows, selectedId, checked, mediaReady, onSelect, onChecked, menuFor }: ListTableProps): ReactNode {
  return (
    <table className="wb-table wb-table--clickable wb-table--library" data-testid="library-table">
      <thead>
        <tr>
          <th className="wb-table__check">
            <input
              type="checkbox"
              aria-label={t("library.selectAll")}
              checked={checked.size > 0 && checked.size === rows.length}
              onChange={(event) => onChecked(event.target.checked ? new Set(rows.map((row) => row.id)) : new Set())}
            />
          </th>
          <th>{t("library.col.title")}</th>
          <th>{t("library.col.stage")}</th>
          <th>{t("library.col.duration")}</th>
          <th>{t("library.col.size")}</th>
          <th>{t("library.col.created")}</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((row) => {
          const url = thumbUrl(row, mediaReady);
          return (
            <ContextMenu key={row.id} items={menuFor(row)} asChild contentTestId="library-context-menu" maxWidth={320}>
              <tr
                data-selected={selectedId === row.id ? "true" : undefined}
                data-testid={"library-row-" + row.id}
                onClick={() => onSelect(row.id)}
              >
                <td className="wb-table__check" onClick={(event) => event.stopPropagation()}>
                  <input
                    type="checkbox"
                    aria-label={row.title}
                    checked={checked.has(row.id)}
                    onChange={(event) => {
                      const next = new Set(checked);
                      if (event.target.checked) next.add(row.id);
                      else next.delete(row.id);
                      onChecked(next);
                    }}
                  />
                </td>
                <td title={row.title || row.rootDir}>
                  <span className="wb-table__title-cell">
                    <span className="wb-table__thumb">
                      {url ? (
                        <img
                          className="wb-thumb"
                          src={url}
                          alt={t("library.thumb.alt")}
                          loading="lazy"
                          onError={(event) => {
                            const node = event.currentTarget;
                            node.setAttribute("data-fallback", "true");
                            node.removeAttribute("src");
                          }}
                        />
                      ) : (
                        <span className="wb-thumb" data-fallback="true" title={t("library.thumb.fallback")}>
                          <Icon icon={Film} size={13} />
                        </span>
                      )}
                    </span>
                    <span className="wb-table__title">{row.title || truncatePathMiddle(row.rootDir, 48)}</span>
                    {row.upName ? <span className="wb-table__sub">{" · " + row.upName}</span> : null}
                    {row.missing.length > 0 ? (
                      <span
                        className="wb-missing-badge"
                        data-testid={"library-missing-" + row.id}
                        title={t("library.missing.hint", { paths: row.missing.join(" · ") })}
                      >
                        {t(row.missing.length === 1 ? "library.missing.badge.one" : "library.missing.badge", { count: row.missing.length })}
                      </span>
                    ) : null}
                  </span>
                </td>
                <td>
                  <span className="wb-status-pill" data-tone={row.stage === "published" ? "ok" : "muted"}>
                    {tKey(stageLabel(row.stage))}
                  </span>
                </td>
                <td className="wb-mono">{durationText(row)}</td>
                <td className="wb-mono">{sizeText(row)}</td>
                <td className="wb-mono">{formatCreatedAt(row.createdAt)}</td>
              </tr>
            </ContextMenu>
          );
        })}
      </tbody>
    </table>
  );
}
