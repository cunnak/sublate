/**
 * library/asset-kind.ts —— 素材文件类型 → 中文。
 * ---------------------------------------------------------------------------
 * 从 LibraryPage.tsx 抽出来单独住一个文件，是因为 e2e 的 unit-checks
 * 直接把 LibraryPage.tsx 当纯模块 import 断言这张表；LibraryPage 一旦
 * 变重（含 RPC / window），那条断言就跑不起来。LibraryPage 仍 re-export
 * 同名函数，调用方与判据都不用改。
 */
import { localizeAssetKind } from "../../i18n/semantics";

/** 未知/空值统一回落「未知」，详情页不再透出裸英文 kind。 */
export function assetKindLabel(kind: string | null | undefined): string {
  return localizeAssetKind(String(kind ?? ""));
}
