/**
 * pages/clip/CoverCopySection.tsx —— 封面与发布文案（#16）。
 * ---------------------------------------------------------------------------
 * 封面预览只在 mediaReady（app.info 已回、媒体根已授权）时才拼 wb-media 协议地址，
 * 否则主进程会回 403，界面只剩一个破图标 —— 宁可先不画。
 *
 * 上传封面必须用 fs.pick({ kind: "file" })：主进程 buildOpenDialogOptions 只认
 * files / audio / subtitle / file / dir，没有 image 这一档，写 image 会静默退化成「选目录」。
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";

import { t } from "../../i18n";
import { resolveUnknownError } from "../../i18n/error-message";
import { copyTextToClipboard } from "../../system/os-actions";
import { resolvePickedPaths } from "../../system/pick-result";
import { callRawRpc } from "../../system/rpc";
import { asRecord, asRows, formatTime, PageSection, pickNumber, pickString } from "../business-shared";
import { buildPublishCopy, joinTagList, parseTagList, type ClipCopy } from "./clip-logic";

interface CoverFrame {
  atMs: number;
  path: string;
}

function mediaUrlFor(path: string): string {
  if (!path) return "";
  const bridge = window.wbDesktop;
  return bridge && typeof bridge.mediaUrl === "function" ? bridge.mediaUrl(path) : "";
}

export interface ClipCoverSectionProps {
  candidateId: string;
  coverPath: string;
  mediaReady: boolean;
  onChanged: () => void;
  onMessage: (message: string) => void;
  onError: (message: string) => void;
}

export function ClipCoverSection({
  candidateId,
  coverPath,
  mediaReady,
  onChanged,
  onMessage,
  onError,
}: ClipCoverSectionProps): ReactNode {
  const [frames, setFrames] = useState<CoverFrame[]>([]);
  const [busy, setBusy] = useState<boolean>(false);
  const framesSeqRef = useRef(0);
  const candidateIdRef = useRef(candidateId);
  candidateIdRef.current = candidateId;

  useEffect(() => {
    framesSeqRef.current += 1;
    setFrames([]);
    setBusy(false);
  }, [candidateId]);

  const guard = useCallback(async (task: () => Promise<void>): Promise<void> => {
    setBusy(true);
    try {
      await task();
    } catch (caught: unknown) {
      onError(resolveUnknownError(caught));
    } finally {
      setBusy(false);
    }
  }, [onError]);

  const pullFrames = useCallback((): void => {
    const cid = candidateId;
    const seq = ++framesSeqRef.current;
    setBusy(true);
    void (async () => {
      try {
        const raw = asRecord(await callRawRpc("clip.cover.frames", { candidate_id: cid, count: 4 }));
        if (seq !== framesSeqRef.current || candidateIdRef.current !== cid) return;
        setFrames(
          asRows(raw.frames)
            .map((row) => ({ atMs: pickNumber(row, ["at_ms"]) ?? 0, path: pickString(row, ["path"]) }))
            .filter((frame) => Boolean(frame.path)),
        );
      } catch (caught: unknown) {
        if (seq !== framesSeqRef.current || candidateIdRef.current !== cid) return;
        onError(resolveUnknownError(caught));
      } finally {
        if (seq === framesSeqRef.current && candidateIdRef.current === cid) setBusy(false);
      }
    })();
  }, [candidateId, onError]);
  const useFrame = useCallback((atMs: number): void => {
    void guard(async () => {
      await callRawRpc("clip.cover", { candidate_id: candidateId, at_ms: atMs });
      onMessage(t("clip.cover.set"));
      onChanged();
    });
  }, [guard, candidateId, onMessage, onChanged]);

  const upload = useCallback((): void => {
    void guard(async () => {
      const [path] = resolvePickedPaths(await callRawRpc("fs.pick", { kind: "file" }));
      // 取消 = 空路径：什么都不做。
      if (!path) return;
      await callRawRpc("clip.cover.upload", { candidate_id: candidateId, path });
      onMessage(t("clip.cover.set"));
      onChanged();
    });
  }, [guard, candidateId, onMessage, onChanged]);

  const coverUrl = mediaReady ? mediaUrlFor(coverPath) : "";

  return (
    <PageSection title={t("clip.cover.title")} testId="clip-cover-section">
      <div className="wb-clip-stack">
        {busy ? <p className="wb-clip-hint">{t("clip.cover.busy")}</p> : null}
        {coverUrl ? (
          <img className="wb-clip-cover__preview" src={coverUrl} alt={t("clip.cover.title")} data-testid="clip-cover-preview" />
        ) : (
          <p className="wb-clip-hint" data-testid="clip-cover-empty">{t("clip.cover.empty")}</p>
        )}
        <div className="wb-clip-actions">
          <button
            type="button"
            className="wb-button wb-button--secondary"
            data-testid="clip-cover-frames"
            disabled={busy || !candidateId}
            onClick={pullFrames}
          >
            {t("clip.cover.frames")}
          </button>
          <button
            type="button"
            className="wb-button wb-button--ghost"
            data-testid="clip-cover-upload"
            disabled={busy || !candidateId}
            onClick={upload}
          >
            {t("clip.cover.upload")}
          </button>
        </div>
        {frames.length > 0 ? (
          <div className="wb-clip-cover__frames" data-testid="clip-cover-frame-list">
            {frames.map((frame) => {
              const url = mediaReady ? mediaUrlFor(frame.path) : "";
              return (
                <button
                  key={frame.path}
                  type="button"
                  className="wb-clip-cover__frame"
                  data-testid="clip-cover-frame"
                  disabled={busy}
                  title={t("clip.cover.pickFrame", { time: formatTime(frame.atMs) })}
                  onClick={() => useFrame(frame.atMs)}
                >
                  {url ? <img className="wb-clip-cover__image" src={url} alt="" /> : null}
                </button>
              );
            })}
          </div>
        ) : null}
      </div>
    </PageSection>
  );
}

export interface ClipCopySectionProps {
  candidateId: string;
  copy: ClipCopy;
  onJobSubmitted: (jobId: string) => void;
  onChanged: () => void;
  onMessage: (message: string) => void;
  onError: (message: string) => void;
}

export function ClipCopySection({
  candidateId,
  copy,
  onJobSubmitted,
  onChanged,
  onMessage,
  onError,
}: ClipCopySectionProps): ReactNode {
  const tagsJoined = joinTagList(copy.tags);
  const [titleText, setTitleText] = useState<string>(copy.title);
  const [descText, setDescText] = useState<string>(copy.description);
  const [tagsText, setTagsText] = useState<string>(tagsJoined);
  const [problems, setProblems] = useState<string[]>([]);
  const [busy, setBusy] = useState<boolean>(false);

  useEffect(() => {
    setTitleText(copy.title);
    setDescText(copy.description);
    setTagsText(tagsJoined);
    setProblems([]);
  }, [candidateId, copy.title, copy.description, tagsJoined]);

  const hasExisting = Boolean(copy.title || copy.description || copy.tags.length > 0);

  const guard = useCallback(async (task: () => Promise<void>): Promise<void> => {
    setBusy(true);
    try {
      await task();
    } catch (caught: unknown) {
      onError(resolveUnknownError(caught));
    } finally {
      setBusy(false);
    }
  }, [onError]);

  const generate = useCallback((): void => {
    void guard(async () => {
      const raw = asRecord(await callRawRpc("clip.copy", { candidate_id: candidateId, regenerate: hasExisting }));
      if (raw.reused === true) {
        onMessage(t("clip.copy.reused"));
        onChanged();
        return;
      }
      const jobId = pickString(asRecord(raw.job), ["id"]);
      if (jobId) onJobSubmitted(jobId);
      onMessage(t("clip.copy.generating"));
    });
  }, [guard, candidateId, hasExisting, onJobSubmitted, onMessage, onChanged]);

  const save = useCallback((): void => {
    void guard(async () => {
      const raw = asRecord(await callRawRpc("clip.copy.save", {
        candidate_id: candidateId,
        title: titleText,
        description: descText,
        tags: parseTagList(tagsText),
      }));
      setProblems(Array.isArray(raw.problems) ? raw.problems.filter((item): item is string => typeof item === "string") : []);
      onMessage(t("clip.copy.saved"));
      onChanged();
    });
  }, [guard, candidateId, titleText, descText, tagsText, onMessage, onChanged]);

  const publishText = buildPublishCopy(titleText, descText, parseTagList(tagsText));

  const copyToClipboard = useCallback((): void => {
    void guard(async () => {
      const result = await copyTextToClipboard(publishText);
      if (result.status === "ok") {
        onMessage(t("clip.copy.copied"));
        return;
      }
      onError(t("clip.copy.copyFailed", {
        message: result.status === "failed" ? result.message : result.status,
      }));
    });
  }, [guard, publishText, onMessage, onError]);

  return (
    <PageSection title={t("clip.copy.title")} info={t("clip.copy.hint")} testId="clip-copy-section">
      <div className="wb-clip-stack">
        <label className="wb-field">
          <span className="wb-field__label">{t("clip.copy.field.title")}</span>
          <input
            className="wb-input"
            data-testid="clip-copy-title"
            value={titleText}
            onChange={(event) => setTitleText(event.target.value)}
          />
        </label>
        <label className="wb-field">
          <span className="wb-field__label">{t("clip.copy.field.description")}</span>
          <textarea
            className="wb-input"
            data-testid="clip-copy-description"
            // 两行就够：1280×800 首屏要把下面的「生成文案 / 保存文案」完整放下，
            // 简介框占四行会把那两颗按钮顶到面板折叠线以下被裁掉一半。
            rows={2}
            value={descText}
            onChange={(event) => setDescText(event.target.value)}
          />
        </label>
        <label className="wb-field">
          <span className="wb-field__label">{t("clip.copy.field.tags")}</span>
          <input
            className="wb-input"
            data-testid="clip-copy-tags"
            placeholder={t("clip.copy.tagsPlaceholder")}
            value={tagsText}
            onChange={(event) => setTagsText(event.target.value)}
          />
        </label>
        {problems.length > 0 ? (
          <div data-testid="clip-copy-problems">
            <p className="wb-clip-hint">{t("clip.copy.problems")}</p>
            <ul className="wb-clip-copy__problems">
              {problems.map((problem) => (<li key={problem}>{problem}</li>))}
            </ul>
          </div>
        ) : null}
        <div className="wb-clip-actions">
          <button
            type="button"
            className="wb-button wb-button--secondary"
            data-testid="clip-copy-generate"
            disabled={busy || !candidateId}
            onClick={generate}
          >
            {hasExisting ? t("clip.copy.regenerate") : t("clip.copy.generate")}
          </button>
          <button
            type="button"
            className="wb-button wb-button--secondary"
            data-testid="clip-copy-save"
            disabled={busy || !candidateId}
            onClick={save}
          >
            {t("clip.copy.save")}
          </button>
          <button
            type="button"
            className="wb-button wb-button--ghost"
            data-testid="clip-copy-copy"
            disabled={busy || !publishText}
            onClick={copyToClipboard}
          >
            {t("clip.copy.copy")}
          </button>
        </div>
      </div>
    </PageSection>
  );
}
