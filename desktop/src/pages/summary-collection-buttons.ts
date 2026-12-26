export type SummaryCollectionPrimaryButton = "generate" | "export";

/** 合集总览一屏只留一枚实心主按钮：未生成总览时主按钮是「生成总览」，生成后切到「导出」。 */
export function summaryCollectionPrimaryButton(hasOverview: boolean): SummaryCollectionPrimaryButton {
  return hasOverview ? "export" : "generate";
}

export function summaryCollectionButtonVariant(
  hasOverview: boolean,
  button: SummaryCollectionPrimaryButton,
): "wb-button--primary" | "wb-button--secondary" {
  return summaryCollectionPrimaryButton(hasOverview) === button ? "wb-button--primary" : "wb-button--secondary";
}
