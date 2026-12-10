/**
 * pages/summary/role-badge.tsx —— 角色徽标。
 * ---------------------------------------------------------------------------
 * 「已下线」和「压根不认识这个 key」是两件事：前者有名字、有历史版本可看，
 * 后者只可能是后端给了新键。徽标只挂在前者上，未知角色走 summary.unknownRole 文案。
 */
import type { ReactNode } from "react";

import { t } from "../../i18n";

/**
 * 永远只画**一层**：
 *   - 既没名字也没退役标记：什么都不画（普通版本行不该多出一个空边框药丸）；
 *   - 只有退役标记：单层徽标；
 *   - 有名字 + 退役：单层徽标里把两者合成一行，不套两层边框。
 */
export function RoleBadge({ label, retired }: { label: string; retired: boolean }): ReactNode {
  if (!label && !retired) return null;
  if (!retired) return <span className="wb-role-badge">{label}</span>;
  return (
    <span className="wb-role-badge wb-role-badge--retired" data-testid="summary-role-retired">
      {label ? label + " · " + t("summary.retired.badge") : t("summary.retired.badge")}
    </span>
  );
}
