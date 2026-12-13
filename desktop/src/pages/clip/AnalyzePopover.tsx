/**
 * pages/clip/AnalyzePopover.tsx —— 「AI 分析」紧凑弹层（Batch 5）。
 * ---------------------------------------------------------------------------
 * 顶栏原来说一句话就发一次 clip.analyze；长录播改造后它有四个真实维度
 * （模式 / 执行范围 / 是否自动去水 / 去水档位），塞进工具条必然换行溢出，
 * 所以收进一个 Popover：触发器仍是一颗按钮，点开才展开。
 *
 * 提交只把**用户选的四项**交给上层，本组件不发 RPC、不持项目状态。
 * 档位文案复用 settings.clip.compactLevel.*，同一件事全站只说一遍。
 */
import * as PopoverPrimitive from "@radix-ui/react-popover";
import { useState, type ReactNode } from "react";
import { Sparkles } from "lucide-react";

import { Icon } from "../../components/ui/Icon";
import { Select } from "../../components/ui/Select";
import { t, type I18nKey } from "../../i18n";
import {
  ANALYZE_MODES,
  ANALYZE_STAGES,
  COMPACT_LEVELS,
  type AnalyzeMode,
  type AnalyzeRequest,
  type AnalyzeStage,
  type CompactLevel,
} from "./clip-longform-actions";

/** 显式列表才能过 I18nKey 的编译期校验（动态拼键会被 t() 拦下）。 */
const MODE_KEYS: Record<AnalyzeMode, I18nKey> = {
  auto: "clip.analyze.mode.auto",
  chunked: "clip.analyze.mode.chunked",
  single: "clip.analyze.mode.single",
};
const STAGE_KEYS: Record<AnalyzeStage, I18nKey> = {
  chapters: "clip.analyze.stage.chapters",
  full: "clip.analyze.stage.full",
};
const LEVEL_KEYS: Record<CompactLevel, I18nKey> = {
  light: "settings.clip.compactLevel.light",
  standard: "settings.clip.compactLevel.standard",
  aggressive: "settings.clip.compactLevel.aggressive",
};

export interface AnalyzePopoverProps {
  /** 有分析任务在跑时置灰。 */
  disabled?: boolean;
  /** 提交：上层补 projectId 后调 clip.analyze。 */
  onSubmit: (request: Omit<AnalyzeRequest, "projectId">) => void;
}

export function AnalyzePopover({ disabled = false, onSubmit }: AnalyzePopoverProps): ReactNode {
  const [open, setOpen] = useState<boolean>(false);
  const [mode, setMode] = useState<AnalyzeMode>("auto");
  const [stage, setStage] = useState<AnalyzeStage>("full");
  const [compact, setCompact] = useState<boolean>(false);
  const [level, setLevel] = useState<CompactLevel>("light");

  const compactAvailable = stage === "full";

  const submit = (): void => {
    setOpen(false);
    onSubmit({
      mode,
      stage,
      // 只分章阶段后端会直接报 VALIDATION，这里就地关掉，不让用户去撞墙。
      compact: compactAvailable && compact,
      compactLevel: level,
      kinds: ["highlight", "segment"],
    });
  };

  return (
    <PopoverPrimitive.Root open={open} onOpenChange={setOpen}>
      <PopoverPrimitive.Trigger asChild>
        <button
          type="button"
          className="wb-button wb-button--primary"
          data-testid="clip-analyze"
          disabled={disabled}
        >
          <Icon icon={Sparkles} size={15} />
          <span>{t("clip.analyze.trigger")}</span>
        </button>
      </PopoverPrimitive.Trigger>
      <PopoverPrimitive.Portal>
        <PopoverPrimitive.Content
          className="wb-popover__content wb-clip-popover"
          align="start"
          sideOffset={6}
          data-testid="clip-analyze-popover"
        >
          <label className="wb-clip-popover__row">
            <span className="wb-clip-popover__label">{t("clip.analyze.mode")}</span>
            <Select
              value={mode}
              onValueChange={(value) => setMode(value as AnalyzeMode)}
              options={ANALYZE_MODES.map((item) => ({ value: item, label: t(MODE_KEYS[item]) }))}
              ariaLabel={t("clip.analyze.mode")}
              triggerTestId="clip-analyze-mode"
            />
          </label>
          <label className="wb-clip-popover__row">
            <span className="wb-clip-popover__label">{t("clip.analyze.stage")}</span>
            <Select
              value={stage}
              onValueChange={(value) => setStage(value as AnalyzeStage)}
              options={ANALYZE_STAGES.map((item) => ({ value: item, label: t(STAGE_KEYS[item]) }))}
              ariaLabel={t("clip.analyze.stage")}
              triggerTestId="clip-analyze-stage"
            />
          </label>
          <label className="wb-clip-popover__row wb-clip-popover__row--check">
            <input
              type="checkbox"
              data-testid="clip-analyze-compact"
              checked={compactAvailable && compact}
              disabled={!compactAvailable}
              onChange={(event) => setCompact(event.target.checked)}
            />
            <span className="wb-clip-popover__label">{t("clip.analyze.compact")}</span>
          </label>
          {!compactAvailable ? (
            <p className="wb-clip-popover__hint" data-testid="clip-analyze-compact-hint">
              {t("clip.analyze.compactHint")}
            </p>
          ) : null}
          <label className="wb-clip-popover__row">
            <span className="wb-clip-popover__label">{t("clip.analyze.compactLevel")}</span>
            <Select
              value={level}
              onValueChange={(value) => setLevel(value as CompactLevel)}
              options={COMPACT_LEVELS.map((item) => ({ value: item, label: t(LEVEL_KEYS[item]) }))}
              ariaLabel={t("clip.analyze.compactLevel")}
              triggerTestId="clip-analyze-level"
              disabled={!compactAvailable || !compact}
            />
          </label>
          <div className="wb-clip-popover__actions">
            <button
              type="button"
              className="wb-button wb-button--primary"
              data-testid="clip-analyze-submit"
              onClick={submit}
            >
              {t("clip.analyze.submit")}
            </button>
          </div>
        </PopoverPrimitive.Content>
      </PopoverPrimitive.Portal>
    </PopoverPrimitive.Root>
  );
}
