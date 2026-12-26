/**
 * pages/clip/TopicCompileDialog.tsx —— 「按主题聚合」弹窗（Batch 5）。
 * ---------------------------------------------------------------------------
 * 决策 #7：独立增量入口——输入主题后检索全片相关片段，拼成一条新的多段 segment
 * （origin="topic_compile"）追加到列表，不清空既有章节与高光。
 *
 * 三项输入都直接对应 clip.topic.compile 的三个参数：topic / max_duration_sec /
 * chapter_ids（空 = 全片检索）。本组件不发 RPC，只把选好的值交给上层。
 */
import * as DialogPrimitive from "@radix-ui/react-dialog";
import { useEffect, useState, type ReactNode } from "react";
import { Layers } from "lucide-react";

import { Icon } from "../../components/ui/Icon";
import { t } from "../../i18n";
import type { ClipCandidate } from "./clip-logic";

export interface TopicCompileDialogProps {
  /** 可被勾选限定的章节（只列 segment；专题聚合片也可以被点名）。 */
  chapters: readonly ClipCandidate[];
  /** 提交：上层补 projectId 后调 clip.topic.compile。 */
  onSubmit: (topic: string, maxDurationSec: number, chapterIds: string[] | null) => void;
  projectId?: string;
}

const DEFAULT_DURATION_SEC = 600;

export function TopicCompileDialog({ chapters, onSubmit, projectId }: TopicCompileDialogProps): ReactNode {
  const [open, setOpen] = useState<boolean>(false);
  const [topic, setTopic] = useState<string>("");
  const [durationSec, setDurationSec] = useState<number>(DEFAULT_DURATION_SEC);
  const [chapterIds, setChapterIds] = useState<string[]>([]);
  const [invalid, setInvalid] = useState<boolean>(false);

  useEffect(() => {
    setTopic("");
    setChapterIds([]);
    setInvalid(false);
  }, [projectId]);

  useEffect(() => {
    if (!open) {
      setChapterIds([]);
      setInvalid(false);
    }
  }, [open]);

  const handleOpenChange = (next: boolean): void => {
    if (!next) {
      setChapterIds([]);
      setInvalid(false);
    }
    setOpen(next);
  };

  const toggleChapter = (id: string): void => {
    setChapterIds((prev) => (prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]));
  };

  const submit = (): void => {
    const clean = topic.trim();
    if (!clean) {
      setInvalid(true);
      return;
    }
    setInvalid(false);
    setOpen(false);
    onSubmit(clean, Math.max(15, Math.round(durationSec)), chapterIds.length > 0 ? chapterIds : null);
    setTopic("");
    setChapterIds([]);
  };

  return (
    <DialogPrimitive.Root open={open} onOpenChange={handleOpenChange}>
      <DialogPrimitive.Trigger asChild>
        <button
          type="button"
          className="wb-button wb-button--secondary"
          data-testid="clip-topic-compile"
        >
          <Icon icon={Layers} size={15} />
          <span>{t("clip.topic.trigger")}</span>
        </button>
      </DialogPrimitive.Trigger>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="wb-dialog__overlay" />
        <DialogPrimitive.Content className="wb-dialog__content" data-testid="clip-topic-dialog">
          <div className="wb-dialog__header">
            <DialogPrimitive.Title className="wb-dialog__title">{t("clip.topic.title")}</DialogPrimitive.Title>
            <DialogPrimitive.Description className="wb-dialog__description">
              {t("clip.topic.desc")}
            </DialogPrimitive.Description>
          </div>
          <div className="wb-dialog__body">
            <label className="wb-field">
              <span className="wb-field__label">{t("clip.topic.field")}</span>
              <input
                className="wb-input"
                data-testid="clip-topic-input"
                value={topic}
                placeholder={t("clip.topic.placeholder")}
                onChange={(event) => {
                  setTopic(event.target.value);
                  if (invalid) setInvalid(false);
                }}
              />
            </label>
            {invalid ? (
              <p className="wb-clip-popover__hint" data-testid="clip-topic-invalid">{t("clip.topic.empty")}</p>
            ) : null}
            <label className="wb-field">
              <span className="wb-field__label">{t("clip.topic.duration")}</span>
              <input
                className="wb-input"
                type="number"
                min={15}
                step={15}
                data-testid="clip-topic-duration"
                value={durationSec}
                onChange={(event) => setDurationSec(Number(event.target.value) || DEFAULT_DURATION_SEC)}
              />
            </label>
            <div className="wb-field">
              <span className="wb-field__label">{t("clip.topic.chapters")}</span>
              <span className="wb-field__hint">{t("clip.topic.chaptersHint")}</span>
              {chapters.length === 0 ? (
                <p className="wb-clip-popover__hint" data-testid="clip-topic-no-chapters">
                  {t("clip.topic.noChapters")}
                </p>
              ) : (
                <ul className="wb-clip-topic-chapters" data-testid="clip-topic-chapters">
                  {chapters.map((chapter) => (
                    <li key={chapter.id}>
                      <label className="wb-clip-topic-chapters__item">
                        <input
                          type="checkbox"
                          data-testid="clip-topic-chapter"
                          data-chapter-id={chapter.id}
                          checked={chapterIds.includes(chapter.id)}
                          onChange={() => toggleChapter(chapter.id)}
                        />
                        <span>{chapter.title}</span>
                      </label>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
          <div className="wb-dialog__footer">
            <button
              type="button"
              className="wb-button wb-button--secondary"
              data-testid="clip-topic-cancel"
              onClick={() => setOpen(false)}
            >
              {t("clip.topic.cancel")}
            </button>
            <button
              type="button"
              className="wb-button wb-button--primary"
              data-testid="clip-topic-submit"
              onClick={submit}
            >
              {t("clip.topic.submit")}
            </button>
          </div>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}
