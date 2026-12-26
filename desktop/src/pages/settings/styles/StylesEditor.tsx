/**
 * StylesEditor.tsx —— 字幕样式编辑器（#10）：预设管理 + 全套字段 + 双模式预览。
 * ---------------------------------------------------------------------------
 * 这个组件是**唯一**的样式状态 owner，两个入口共用同一份：
 *
 *   · 设置页「字幕样式」Tab  -> projectId = ""  => 写全局默认（subtitle.default_style_config）
 *   · 字幕页项目覆盖弹窗     -> projectId = 项目 => 写项目覆盖
 *
 * 三件容易做错的事，这里各有一个硬约定：
 *
 * 1. **自动保存必须串行 + 带乐观锁**。400ms 防抖，同一时刻只允许一个
 *    style.effective.put 在飞；飞行中再有改动就置 queued，回来再冲一次。
 *    每次请求带 revision，后端指纹不符就 CONFLICT —— 静默覆盖别人的改动比
 *    保存失败糟得多。序号（seq）用来丢弃乱序回来的旧响应：旧响应落地会把
 *    revision 拨回去，下一次保存就必然 CONFLICT。
 *
 * 2. **保存成功绝不重建表单**。重建会折叠所有高级分组、抢走焦点，用户正在
 *    调的那一项会自己弹回去。只更新 scope / revision / warnings 这类外围状态。
 *
 * 3. **失败保留草稿**。清掉草稿等于把用户刚打的字扔掉，比不保存更糟；
 *    本地预检不过时干脆不发请求（后端一定会拒），把问题逐条摆出来。
 *
 * 颜色一个都不写死：色块走原生取色器（用户数据），画布底色走
 * styles/tokens.css 的 --sub-preview-backdrop-*。
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Copy, Ellipsis, FileDown, FileUp, FolderOpen, HelpCircle, Image as ImageIcon, RotateCcw, Save, Trash2 } from "lucide-react";

import { Icon } from "../../../components/ui/Icon";
import { Popover } from "../../../components/ui/Popover";
import { Select } from "../../../components/ui/Select";
import { t, type I18nKey } from "../../../i18n";
import { resolveUnknownError } from "../../../i18n/error-message";
import { callRawRpc, hasDesktopBridge } from "../../../system/rpc";
import { resolvePickedPaths } from "../../../system/pick-result";
import {
  asRecord,
  asRows,
  ErrorLine,
  LoadingLine,
  pickNumber,
  pickString,
} from "../../business-shared";

import { StylePreviewCanvas } from "./StylePreviewCanvas";
import {
  ColorRow,
  EditorDetails,
  EditorGroup,
  EditorSubGroup,
  FontRow,
  NumberRow,
  SelectRow,
  ToggleRow,
} from "./StyleFieldRows";
import {
  ALIGNMENT_OPTIONS,
  BORDER_OPTIONS,
  FACE_BACKGROUND_NUMBERS,
  FACE_BASIC_NUMBERS,
  FACE_COLOR_FIELDS,
  FACE_PLACEMENT_NUMBERS,
  FACE_SHADOW_NUMBERS,
  FACE_TEXT_NUMBERS,
  FACE_TOGGLE_FIELDS,
  FACE_TRANSFORM_NUMBERS,
  LAYOUT_OPTIONS,
  MODE_OPTIONS,
  PREVIEW_BACKDROP_OPTIONS,
  PREVIEW_ORIENT_OPTIONS,
  PREVIEW_TEXT_OPTIONS,
  ROUNDED_BASIC_NUMBERS,
  ROUNDED_COLOR_FIELDS,
  ROUNDED_SPACING_NUMBERS,
  ROUNDED_TOGGLE_FIELDS,
  VERTICAL_GAP_FIELD,
  validateDraft,
  type StyleProblem,
} from "./style-logic";
import type {
  StyleActualFonts,
  StyleFaceV2,
  StyleRoundedV2,
  StyleScope,
  StyleV2,
} from "../../../../shared/ipc-contract";
import { localizeBuiltinStyleById, localizeBuiltinStyleName } from "../../../i18n/catalog-labels";

/**
 * 动态键入口：键名在运行时拼出来（下拉选项、字段表、标签元数据），
 * 编译期校验不到。静态键一律直接用 t()；只有拼接键走这里。
 * 它不是第二套 i18n，也不能被静态键借用。
 */
function tKey(key: string, vars?: Record<string, string | number>): string {
  return t(key as I18nKey, vars);
}

export interface StyleSaveSnapshot {
  pid: string;
  config: StyleV2;
  basePresetId: string;
  revision: string;
}

export function captureStyleSaveSnapshot(input: {
  closingProjectId: string;
  dirty: boolean;
  blocked: boolean;
  draft: StyleV2 | null;
  revision: string;
}): StyleSaveSnapshot | null {
  if (!input.dirty || input.blocked || !input.draft) return null;
  const config = input.draft;
  return {
    pid: input.closingProjectId,
    config,
    basePresetId: config.base_preset_id || "",
    revision: input.revision,
  };
}

export function shouldApplyStyleLoad(input: {
  ticket: number;
  latestTicket: number;
  pid: string;
  activeProjectId: string;
}): boolean {
  return input.ticket === input.latestTicket && input.pid === input.activeProjectId;
}

export function shouldApplyStyleSave(input: {
  seq: number;
  latestSeq: number;
  pid: string;
  activeProjectId: string;
}): boolean {
  return input.seq === input.latestSeq && input.pid === input.activeProjectId;
}

function postStyleSnapshot(snapshot: StyleSaveSnapshot): Promise<unknown> {
  return callRawRpc("style.effective.put", {
    project_id: snapshot.pid,
    config: snapshot.config,
    base_preset_id: snapshot.basePresetId,
    revision: snapshot.revision,
  });
}


/** 自动保存防抖窗口。与旧 web 实现（styles.js 的 AUTOSAVE_MS）保持一致。 */
const AUTOSAVE_MS = 400;

/** 本地 i18n 兜底：键没落字典就原样露出，便于抓漏翻。 */
/* ------------------------------------------------------------- 载荷投影 */

/**
 * 把 style.effective.get 的 config 认成 StyleV2。
 *
 * 不做字段级校验：形状的真源在 core/styles.py 的 normalize/validate，
 * 前端再抄一份只会多一处会漂的副本。这里只挡「明显不是一份样式」的情形，
 * 让界面报「读不到样式」而不是在渲染时炸在 undefined.size 上。
 */
function readStyle(value: unknown): StyleV2 | null {
  const obj = asRecord(value);
  if (!obj.primary || !obj.secondary || !obj.rounded || !obj.preview) return null;
  return value as StyleV2;
}

/** 字符串数组投影。不能用 asRows —— 它只留对象，字符串会被整批滤掉。 */
function readStrings(value: unknown): string[] {
  const list = Array.isArray(value) ? value : [];
  return list.map((item) => String(item ?? "").trim()).filter(Boolean);
}

function readActualFonts(raw: unknown): StyleActualFonts | null {
  const obj = asRecord(raw);
  if (!Object.keys(obj).length) return null;
  return {
    fonts: asRecord(obj.fonts) as Record<string, string>,
    missing: readStrings(obj.missing),
    fallback: pickString(obj, ["fallback"]),
    note: pickString(obj, ["note"]),
  };
}

/** 后端 WBError(detail={"fields": [...]}) 里那串字段问题。 */
function readFieldProblems(caught: unknown): string[] {
  const detail = asRecord((caught as { detail?: unknown } | null)?.detail);
  return readStrings(detail.fields);
}

/* ------------------------------------------------------------- 不可变改写 */

/** 单键写入：字段名由调用点给，编译期只校验值形状。 */
function setIn<T extends object>(target: T, key: string, value: unknown): T {
  return { ...target, [key]: value } as T;
}

/**
 * 把一条本地校验问题翻成可读文本。
 *
 * `StyleProblem.fieldKey` 是**字段名自己的 i18n 键**，而 `{field}` 只是模板里的
 * 占位符——`t()` 只替换出现在 `vars` 里的名字。不先把 fieldKey 翻成文案塞进
 * `vars.field`，用户看到的就是原样的 `{field}` 字面量，等于没告诉他哪个字段错了。
 */
function problemText(item: StyleProblem): string {
  const vars = item.fieldKey ? { ...item.vars, field: tKey(item.fieldKey) } : item.vars;
  return tKey(item.key, vars);
}

/* ------------------------------------------------------------------ 组件 */

export interface StylesEditorProps {
  /** 空串 = 全局默认（设置页）；非空 = 项目覆盖（字幕页弹窗）。 */
  projectId: string;
  /** 精确预览抽帧的时刻；undefined / -1 表示不带时刻。 */
  currentMs?: number;
  disabled?: boolean;
  onNotice?: (message: string) => void;
  /** 嵌在弹窗里时收掉外框，避免对话框里再套一张卡片。 */
  embedded?: boolean;
  /** Tab 级说明：收成顶栏里一颗 ? （悬停 + 读屏），不再在编辑器上方常驻成行。 */
  barInfo?: string;
}

type NameAction = "saveAs" | "rename";

export function StylesEditor({
  projectId,
  currentMs,
  disabled = false,
  onNotice,
  embedded = false,
  barInfo,
}: StylesEditorProps): ReactNode {
  const [draft, setDraft] = useState<StyleV2 | null>(null);
  const [scope, setScope] = useState<StyleScope>("global");
  const [inherited, setInherited] = useState<boolean>(true);
  const [warnings, setWarnings] = useState<string[]>([]);
  const [actualFonts, setActualFonts] = useState<StyleActualFonts | null>(null);
  const [rows, setRows] = useState<{ id: string; name: string; builtin: boolean }[]>([]);
  const [fonts, setFonts] = useState<string[]>([]);
  const [fontsNote, setFontsNote] = useState<string>("");
  const [loading, setLoading] = useState<boolean>(true);
  const [saving, setSaving] = useState<boolean>(false);
  const [error, setError] = useState<string>("");
  const [fieldProblems, setFieldProblems] = useState<string[]>([]);
  const [note, setNote] = useState<string>("");
  const [problems, setProblems] = useState<StyleProblem[]>([]);
  const [softWarnings, setSoftWarnings] = useState<StyleProblem[]>([]);
  const [nameAction, setNameAction] = useState<NameAction | null>(null);
  const [nameValue, setNameValue] = useState<string>("");
  const [confirmDelete, setConfirmDelete] = useState<boolean>(false);
  const [openSections, setOpenSections] = useState<Record<string, boolean>>({});
  const [mediaReady, setMediaReady] = useState<boolean>(false);
  const [rendering, setRendering] = useState<boolean>(false);
  const [renderImage, setRenderImage] = useState<{ url: string } | null>(null);
  const [renderNote, setRenderNote] = useState<string>("");

  /** 自动保存的四个 ref：串行锁、排队标记、序号、待保存脏标记。 */
  const draftRef = useRef<StyleV2 | null>(null);
  const revisionRef = useRef<string>("");
  const projectRef = useRef<string>(projectId);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const inFlightRef = useRef<boolean>(false);
  const queuedRef = useRef<boolean>(false);
  const seqRef = useRef<number>(0);
  const loadSeqRef = useRef<number>(0);
  const dirtyRef = useRef<boolean>(false);
  const blockedRef = useRef<boolean>(false);
  /** 预设清单的镜像：`commitName` 是 useCallback，闭包里拿不到最新的 rows。 */
  const rowsRef = useRef<{ id: string; name: string; builtin: boolean }[]>([]);

  /**
   * 切项目必须重新读一次有效样式。
   *
   * 早先这里只同步 `projectRef.current`，没有任何 reload：从「全局默认」切到某个项目
   * 覆盖（或反过来）时，屏幕上还是上一个作用域的那份样式，用户一改就把它写进新作用域
   * ——静默串味。`projectRef.current` 要**同步**写（不能等 effect 队列），否则紧跟其后
   * 触发的 flush 会拿旧 project_id 提交。
   */
  const loadEffectiveRef = useRef<(() => Promise<void>) | null>(null);
  useEffect(() => {
    projectRef.current = projectId;
    draftRef.current = null;
    revisionRef.current = "";
    setDraft(null);
    dirtyRef.current = false;
    blockedRef.current = false;
    queuedRef.current = false;
    void loadEffectiveRef.current?.();
    return () => {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      seqRef.current += 1;
      loadSeqRef.current += 1;
      const snapshot = captureStyleSaveSnapshot({
        closingProjectId: projectId,
        dirty: dirtyRef.current,
        blocked: blockedRef.current,
        draft: draftRef.current,
        revision: revisionRef.current,
      });
      dirtyRef.current = false;
      if (snapshot) {
        void postStyleSnapshot(snapshot).catch(() => undefined);
      }
    };
  }, [projectId]);

  /**
   * 等 app.info 之后才允许显示 wb-media:// 图片。
   *
   * MediaProtocol.roots 要等主进程把 media_root 注册进去才认这个路径，
   * 提前渲染等于稳定 403。这里和 LibraryPage / ListTable 用的是同一条闸。
   */
  useEffect(() => {
    if (!hasDesktopBridge()) return undefined;
    let alive = true;
    void callRawRpc("app.info")
      .then(() => {
        if (alive) setMediaReady(true);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, []);

  /** 把本地预检结果落到界面与"要不要发请求"这个开关上。 */
  const applyCheck = useCallback((check: { problems: StyleProblem[]; warnings: StyleProblem[] }): void => {
    blockedRef.current = check.problems.length > 0;
    setProblems(check.problems);
    setSoftWarnings(check.warnings);
  }, []);

  /* ------------------------------------------------------------ 保存 */

  const flush = useCallback(async (): Promise<void> => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    const current = draftRef.current;
    if (!current || !dirtyRef.current) return;
    // 本地预检不过就不发：后端 validate() 一定会拒，发了只是把一条本地
    // 能说清的问题变成一次失败请求 + 一串后端字段错误。
    if (blockedRef.current) return;
    if (inFlightRef.current) {
      queuedRef.current = true;
      return;
    }
    const scopePid = projectRef.current;
    const snapshot = captureStyleSaveSnapshot({
      closingProjectId: scopePid,
      dirty: true,
      blocked: false,
      draft: current,
      revision: revisionRef.current,
    });
    if (!snapshot) return;
    inFlightRef.current = true;
    dirtyRef.current = false;
    setSaving(true);
    seqRef.current += 1;
    const mine = seqRef.current;
    const stillCurrentScope = (): boolean =>
      shouldApplyStyleSave({
        seq: mine,
        latestSeq: seqRef.current,
        pid: scopePid,
        activeProjectId: projectRef.current,
      });
    try {
      const raw = asRecord(await postStyleSnapshot(snapshot));
      // 乱序或跨项目回来的旧响应一律丢弃。
      if (stillCurrentScope()) {
        revisionRef.current = pickString(raw, ["revision"]) || revisionRef.current;
        const nextScope = pickString(raw, ["scope"]) as StyleScope;
        if (nextScope) setScope(nextScope);
        setInherited(raw.inherited === true);
        setWarnings(readStrings(raw.warnings));
        setError("");
        setFieldProblems([]);
        setNote(t("subtitle.style.note.saved"));
      }
    } catch (caught) {
      if (!stillCurrentScope()) return;
      // 失败保留草稿：清掉等于把用户刚打的字扔掉。
      dirtyRef.current = true;
      setError(resolveUnknownError(caught));
      setFieldProblems(readFieldProblems(caught));
      setNote("");
    } finally {
      inFlightRef.current = false;
      setSaving(false);
      if (queuedRef.current) {
        queuedRef.current = false;
        void flush();
      }
    }
  }, []);

  const schedule = useCallback((): void => {
    if (timerRef.current !== null) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      void flush();
    }, AUTOSAVE_MS);
  }, [flush]);

  /** 唯一的改值入口：写草稿 + 标脏 + 重算本地预检 + 排一次保存。 */
  const mutate = useCallback(
    (patch: (style: StyleV2) => StyleV2): void => {
      const current = draftRef.current;
      if (!current) return;
      const next = patch(current);
      draftRef.current = next;
      setDraft(next);
      applyCheck(validateDraft(next));
      dirtyRef.current = true;
      // 参数变了，上一张精确预览就不再代表当前样式——留着会变成假证据。
      setRenderImage(null);
      setRenderNote("");
      setNote("");
      schedule();
    },
    [applyCheck, schedule],
  );

  /* ------------------------------------------------------------ 读取 */

  const loadEffective = useCallback(async (): Promise<void> => {
    const pid = projectRef.current;
    const mine = ++loadSeqRef.current;
    const isCurrentLoad = (): boolean =>
      shouldApplyStyleLoad({
        ticket: mine,
        latestTicket: loadSeqRef.current,
        pid,
        activeProjectId: projectRef.current,
      });
    setLoading(true);
    try {
      const raw = asRecord(await callRawRpc("style.effective.get", { project_id: pid }));
      if (!isCurrentLoad()) return;
      const style = readStyle(raw.config);
      if (!style) {
        setError(t("subtitle.style.error.noStyle"));
        setDraft(null);
        draftRef.current = null;
        return;
      }
      draftRef.current = style;
      revisionRef.current = pickString(raw, ["revision"]);
      setDraft(style);
      setScope((pickString(raw, ["scope"]) as StyleScope) || "global");
      setInherited(raw.inherited === true);
      setWarnings(readStrings(raw.warnings));
      setActualFonts(readActualFonts(raw.actual_fonts));
      setError("");
      setFieldProblems([]);
      setNote("");
      setRenderImage(null);
      setRenderNote("");
      dirtyRef.current = false;
      applyCheck(validateDraft(style));
    } catch (caught) {
      if (!isCurrentLoad()) return;
      setError(resolveUnknownError(caught));
      setDraft(null);
      draftRef.current = null;
    } finally {
      if (isCurrentLoad()) setLoading(false);
    }
  }, [applyCheck]);

  /** rows 变化时同步镜像，供 `commitName` 判断「当前这份是不是内置」。 */
  useEffect(() => {
    rowsRef.current = rows;
  }, [rows]);

  /** 给「切项目」那个 effect 一个稳定的重读入口（effect 不能依赖 loadEffective，否则每次重建都重读）。 */
  useEffect(() => {
    loadEffectiveRef.current = loadEffective;
  }, [loadEffective]);

  const loadRows = useCallback(async (): Promise<void> => {
    try {
      // style.list 返回**裸数组**，不是 { items } 信封。
      const raw = asRows(await callRawRpc("style.list"));
      setRows(
        raw
          .map((item) => {
            const row = asRecord(item);
            return {
              id: pickString(row, ["id"]),
              name: pickString(row, ["name"]),
              builtin: row.builtin === true,
            };
          })
          .filter((item) => Boolean(item.id)),
      );
    } catch {
      // 预设清单取不到不影响编辑当前样式：不编造预设，也不清空已加载的草稿。
      setRows([]);
    }
  }, []);

  const loadFonts = useCallback(async (): Promise<void> => {
    try {
      const raw = asRecord(await callRawRpc("style.fonts"));
      setFonts(readStrings(raw.fonts));
      setFontsNote(pickString(raw, ["note"]));
    } catch {
      // 读不到字体列表时手填仍然可用（后端 style_fonts 的 note 也是这个口径）。
      setFonts([]);
      setFontsNote("");
    }
  }, []);

  useEffect(() => {
    void loadEffective();
    void loadRows();
    void loadFonts();
  }, [loadEffective, loadRows, loadFonts]);

  // 卸载前把待保存的改动冲出去：关弹窗 / 切页都不该丢最后一次编辑。
  useEffect(
    () => () => {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      void flush();
    },
    [flush],
  );

  /* ------------------------------------------------------------ 预设操作 */

  /** 切预设前必须先冲：改了没存就切走等于静默丢改动。 */
  const pickPreset = useCallback(
    (id: string): void => {
      if (!id) return;
      void (async () => {
        await flush();
        try {
          const raw = asRecord(await callRawRpc("style.get", { id }));
          const style = readStyle(raw.style);
          if (!style) {
            setError(t("subtitle.style.error.noStyle"));
            return;
          }
          // 预设只是模板：套进来之后没有任何「跟随预设」的引用关系，
          // base_preset_id 只记来源，方便下次另存时知道从哪来。
          const next: StyleV2 = { ...style, base_preset_id: style.id || id };
          draftRef.current = next;
          setDraft(next);
          dirtyRef.current = true;
          applyCheck(validateDraft(next));
          setRenderImage(null);
          setRenderNote("");
          setError("");
          setNote(t("subtitle.style.note.presetApplied", { name: localizeBuiltinStyleName(style, style.name || id) }));
          schedule();
        } catch (caught) {
          setError(resolveUnknownError(caught));
        }
      })();
    },
    [applyCheck, flush, schedule],
  );

  const beginName = useCallback((action: NameAction): void => {
    const current = draftRef.current;
    if (!current) return;
    const base = (current.name || t("subtitle.style.name.new")).replace(/\s+\d+$/, "");
    setNameValue(action === "saveAs" ? base + t("subtitle.style.name.suffix") : current.name || base);
    setNameAction(action);
    setConfirmDelete(false);
    setError("");
  }, []);

  /**
   * 另存为 / 重命名共用一个入口：style.save 的差别只在带不带 id。
   *
   * **内置样式不能走「重命名」。** 后端 `style_save` 见到 `row["builtin"]` 直接抛
   * `CONFLICT`（“内置样式不可修改，请先复制一份”），所以带 id 提交必然失败。
   * 这里把它降级成「另存为新副本」：用户想改名的那份内置样式保持不动，
   * 改动落到一份新 id 上，并在提示里说清楚「是另存为」，不假装重命名成功了。
   */
  const commitName = useCallback((): void => {
    const current = draftRef.current;
    const requested = nameAction;
    if (!current || !requested) return;
    const builtinTarget = rowsRef.current.some((item) => item.id === current.id && item.builtin);
    const downgraded = requested === "rename" && builtinTarget;
    const action: NameAction = downgraded ? "saveAs" : requested;
    const name = nameValue.trim();
    if (!name) {
      setError(t("subtitle.style.error.nameEmpty"));
      return;
    }
    if (action === "rename" && name === current.name) {
      setError(t("subtitle.style.error.nameSame"));
      return;
    }
    setNameAction(null);
    setError("");
    void (async () => {
      await flush();
      try {
        const params = action === "rename" ? { id: current.id, name, config: current } : { name, config: current };
        const raw = asRecord(await callRawRpc("style.save", params));
        const saved = asRecord(raw.style);
        const savedId = pickString(saved, ["id"]);
        const savedName = pickString(saved, ["name"]) || name;
        const renamed = raw.renamed === true;
        const base = draftRef.current as StyleV2;
        const next: StyleV2 = {
          ...base,
          id: savedId || base.id,
          name: savedName,
          base_preset_id: savedId || base.base_preset_id,
        };
        draftRef.current = next;
        setDraft(next);
        // 另存为**不**调 style.effective.put：那会把「继承全局」悄悄翻成
        // 「项目覆盖」。用户只是想存一份模板，不是想改作用域。
        // 三档提示，别混成一句：内置样式被降级成另存为时，用户按的是「重命名」，
        // 回一句「已重命名」就是骗他。
        setNote(
          t(
            downgraded
              ? "subtitle.style.note.builtinSaveAs"
              : renamed
                ? "subtitle.style.note.savedRenamed"
                : action === "rename"
                  ? "subtitle.style.note.renamed"
                  : "subtitle.style.note.savedAs",
            { name: savedName },
          ),
        );
        onNotice?.(t("subtitle.style.note.savedAs", { name: savedName }));
        await loadRows();
      } catch (caught) {
        setError(resolveUnknownError(caught));
        setFieldProblems(readFieldProblems(caught));
      }
    })();
  }, [flush, loadRows, nameAction, nameValue, onNotice]);

  const duplicatePreset = useCallback((): void => {
    const current = draftRef.current;
    if (!current) return;
    void (async () => {
      await flush();
      try {
        const name = (current.name || t("subtitle.style.name.new")) + t("subtitle.style.name.suffix");
        const raw = asRecord(await callRawRpc("style.save", { name, config: current }));
        const saved = asRecord(raw.style);
        const savedId = pickString(saved, ["id"]);
        const base = draftRef.current as StyleV2;
        const next: StyleV2 = {
          ...base,
          id: savedId || base.id,
          name: pickString(saved, ["name"]) || name,
          base_preset_id: savedId || base.base_preset_id,
        };
        draftRef.current = next;
        setDraft(next);
        setNote(t("subtitle.style.note.duplicated", { name: next.name }));
        await loadRows();
      } catch (caught) {
        setError(resolveUnknownError(caught));
      }
    })();
  }, [flush, loadRows]);

  const removePreset = useCallback((): void => {
    const current = draftRef.current;
    if (!current) return;
    const id = current.id;
    setConfirmDelete(false);
    if (!id) {
      setError(t("subtitle.style.error.notSaved"));
      return;
    }
    void (async () => {
      try {
        await callRawRpc("style.delete", { id });
        window.dispatchEvent(
          new CustomEvent("wb:style:changed", { detail: { id, deleted: true } }),
        );
        setNote(t("subtitle.style.note.deleted", { name: current.name || id }));
        await loadRows();
        // 删掉的是当前草稿的落库副本：重新读一份有效样式，避免草稿继续指向
        // 一个已经不存在的 id（再保存就会变成"新建一份同名"）。
        await loadEffective();
      } catch (caught) {
        setError(resolveUnknownError(caught));
      }
    })();
  }, [loadEffective, loadRows]);

  const importPreset = useCallback((): void => {
    void (async () => {
      try {
        const picked = resolvePickedPaths(await callRawRpc("fs.pick", { kind: "file" }));
        if (!picked.length) return; // 用户取消，不是错误
        const raw = asRecord(await callRawRpc("style.import", { path: picked[0] }));
        const saved = asRecord(raw.style);
        setNote(t("subtitle.style.note.imported", { name: pickString(saved, ["name"]) }));
        await loadRows();
      } catch (caught) {
        setError(resolveUnknownError(caught));
      }
    })();
  }, [loadRows]);

  /**
   * 导出：不传 path 让后端落到 <media_root>/styles/{id}.json，再拿回来的
   * 真实路径去 fs.reveal 打开目录。绝不 fs.reveal({path: ""}) —— 那会把
   * 用户丢进一个无意义的位置（后端对空 path 会拒绝，界面还报不清为什么）。
   */
  const exportPreset = useCallback((noticeToo: boolean): void => {
    const current = draftRef.current;
    if (!current) return;
    void (async () => {
      try {
        const raw = asRecord(await callRawRpc("style.export", { id: current.id, path: "" }));
        const path = pickString(raw, ["path"]);
        if (!path) {
          setError(t("subtitle.style.error.exportPath"));
          return;
        }
        await callRawRpc("fs.reveal", { path });
        if (noticeToo) setNote(t("subtitle.style.note.exported", { path }));
      } catch (caught) {
        setError(resolveUnknownError(caught));
      }
    })();
  }, []);

  /**
   * 打开当前样式所在的目录。
   *
   * 早先这个按钮直接调 `exportPreset(false)`：每点一次就往磁盘写一份 JSON 导出，
   * 用户只是想看一眼文件在哪，却在 media_root/styles 下攒出一堆同名副本——
   * 「打开目录」被实现成了「导出并打开」。
   *
   * 现在只做定位，不写盘。取路径的顺序：①`style.get` 的 `file`（当前样式真正落盘的位置）；
   * ②`app.info` 的 `media_root` + `/styles`；③`media_root`。三级都取不到才报错。
   * 之所以要降级：`fs.reveal` 的白名单只认 media_root / cache_root / models_root 这些根，
   * 且路径必须已存在，styles 目录在第一次导出之前并不存在。
   */
  const openStyleDir = useCallback((): void => {
    void (async () => {
      const id = draftRef.current?.id ?? "";
      const candidates: string[] = [];
      if (id) {
        try {
          const raw = asRecord(await callRawRpc("style.get", { id }));
          const file = pickString(raw, ["file"]);
          if (file) candidates.push(file);
        } catch {
          // 取不到样式文件不是错误：后面还有两级降级。
        }
      }
      try {
        const info = asRecord(await callRawRpc("app.info"));
        const root = pickString(info, ["media_root"]);
        if (root) {
          candidates.push(root + "/styles");
          candidates.push(root);
        }
      } catch {
        // app.info 不可用时只能靠上面那一级。
      }
      for (const path of candidates) {
        try {
          await callRawRpc("fs.reveal", { path });
          return;
        } catch {
          // 这个候选不存在或被白名单拒了，试下一个。
        }
      }
      setError(t("subtitle.style.error.openDir"));
    })();
  }, []);

  const resetScope = useCallback((): void => {
    void (async () => {
      await flush();
      try {
        const raw = asRecord(await callRawRpc("style.effective.reset", { project_id: projectRef.current }));
        const style = readStyle(raw.config);
        if (style) {
          draftRef.current = style;
          setDraft(style);
          applyCheck(validateDraft(style));
        }
        revisionRef.current = pickString(raw, ["revision"]);
        setScope((pickString(raw, ["scope"]) as StyleScope) || "global");
        setInherited(raw.inherited === true);
        setWarnings(readStrings(raw.warnings));
        dirtyRef.current = false;
        setError("");
        setFieldProblems([]);
        setRenderImage(null);
        setRenderNote("");
        setNote(t("subtitle.style.note.reset"));
      } catch (caught) {
        setError(resolveUnknownError(caught));
      }
    })();
  }, [applyCheck, flush]);

  /* ------------------------------------------------------------ 精确预览 */

  const renderPrecise = useCallback((): void => {
    const current = draftRef.current;
    if (!current) return;
    setRendering(true);
    setRenderNote("");
    void (async () => {
      try {
        const raw = asRecord(
          await callRawRpc("style.render", {
            id: current.id,
            config: current,
            text: "",
            project_id: projectRef.current,
            time_ms: typeof currentMs === "number" ? currentMs : -1,
          }),
        );
        const path = pickString(raw, ["path"]);
        const width = pickNumber(raw, ["width"]) ?? 0;
        const height = pickNumber(raw, ["height"]) ?? 0;
        const realFrame = raw.real_frame === true;
        const noteText = pickString(raw, ["note"]);
        if (!path) {
          // 渲染「成功」但没有图片不是成功，如实说。
          setRenderNote(noteText || t("subtitle.style.error.renderNoImage"));
          setRenderImage(null);
          return;
        }
        const bridge = typeof window !== "undefined" ? window.wbDesktop : undefined;
        const url = bridge && typeof bridge.mediaUrl === "function" ? bridge.mediaUrl(path) : "";
        if (!url) {
          setRenderImage(null);
          setRenderNote(t("subtitle.style.error.renderNoUrl"));
          return;
        }
        setRenderImage({ url });
        setRenderNote(
          t(realFrame ? "subtitle.style.render.realFrame" : "subtitle.style.render.demoBackdrop", { width, height }),
        );
      } catch (caught) {
        // 失败就说失败：不退回画布看着也行当成功，那是假报告。
        setRenderNote(t("subtitle.style.error.renderFailed", { message: resolveUnknownError(caught) }));
        setRenderImage(null);
      } finally {
        setRendering(false);
      }
    })();
  }, [currentMs]);

  /* ------------------------------------------------------------ 派生 */

  const isRounded = draft?.mode === "rounded";
  const scopeKey = !projectId
    ? "subtitle.style.scope.global"
    : inherited || scope !== "project"
      ? "subtitle.style.scope.inherited"
      : "subtitle.style.scope.project";
  const currentRow = useMemo(() => rows.find((item) => item.id === draft?.id) ?? null, [rows, draft?.id]);
  const presetOptions = useMemo(() => {
    const options = rows.map((item) => ({
      value: item.id,
      label: item.builtin ? localizeBuiltinStyleById(item.id, item.name || item.id) + t("subtitle.style.preset.builtinSuffix") : item.name || item.id,
    }));
    // 草稿的 id 可能还没落库（新建 / 导入前），补一条让它显示得出来而不是空白。
    if (draft?.id && !options.some((item) => item.value === draft.id)) {
      options.unshift({ value: draft.id, label: draft.name || draft.id });
    }
    return options.length ? options : [{ value: "", label: t("subtitle.style.preset.empty") }];
  }, [rows, draft?.id, draft?.name]);

  const toggleSection = useCallback((key: string): void => {
    setOpenSections((current) => ({ ...current, [key]: !current[key] }));
  }, []);

  const busy = disabled || saving;
  const missingFonts = actualFonts?.missing ?? [];

  /* ------------------------------------------------------------ 渲染 */

  if (loading) return <LoadingLine label={t("subtitle.style.loading")} />;
  if (!draft) {
    return (
      <div className="sub-style" data-testid="sub-style-editor">
        <ErrorLine message={error || t("subtitle.style.error.noStyle")} />
        <button
          type="button"
          className="wb-button wb-button--secondary"
          onClick={() => void loadEffective()}
          data-testid="sub-style-reload"
        >
          <Icon icon={RotateCcw} size={15} />
          <span>{t("subtitle.style.action.reload")}</span>
        </button>
      </div>
    );
  }

  const faceGroup = (faceKey: "primary" | "secondary"): ReactNode => {
    const face = draft[faceKey] as StyleFaceV2;
    const labelKey = faceKey === "primary" ? "subtitle.style.face.primary" : "subtitle.style.face.secondary";
    const hintKey = faceKey === "primary" ? "subtitle.style.face.primary.hint" : "subtitle.style.face.secondary.hint";
    const sectionKey = "face-" + faceKey;
    const patch = (key: string, value: unknown): void =>
      mutate((style) => ({ ...style, [faceKey]: setIn(style[faceKey], key, value) }));
    const advancedCount =
      FACE_TEXT_NUMBERS.length +
      FACE_SHADOW_NUMBERS.length +
      FACE_BACKGROUND_NUMBERS.length +
      FACE_PLACEMENT_NUMBERS.length +
      FACE_TRANSFORM_NUMBERS.length +
      FACE_TOGGLE_FIELDS.length +
      1;
    return (
      <EditorGroup title={t(labelKey)} hint={t(hintKey)} testId={"sub-style-group-" + faceKey}>
        <FontRow
          labelKey="subtitle.style.field.font"
          value={face.font}
          fonts={fonts}
          missingHintKey="subtitle.style.field.font.missing"
          missing={missingFonts.includes(face.font)}
          disabled={busy}
          tr={tKey}
          testId={"sub-style-" + faceKey + "-font"}
          onChange={(next) => patch("font", next)}
        />
        {FACE_BASIC_NUMBERS.map((spec) => (
          <NumberRow
            key={spec.key}
            spec={spec}
            value={Number(face[spec.key as keyof StyleFaceV2] ?? spec.defaultValue)}
            disabled={busy}
            tr={tKey}
            testId={"sub-style-" + faceKey + "-" + spec.key}
            onChange={(next) => patch(spec.key, next)}
          />
        ))}
        {FACE_COLOR_FIELDS.map((field) => (
          <ColorRow
            key={field.key}
            labelKey={field.labelKey}
            hintKey={field.hintKey}
            value={String(face[field.key as keyof StyleFaceV2] ?? "")}
            disabled={busy}
            tr={tKey}
            testId={"sub-style-" + faceKey + "-" + field.key}
            onChange={(next) => patch(field.key, next)}
          />
        ))}
        <EditorDetails
          summary={t("subtitle.style.section.advanced")}
          count={advancedCount}
          open={Boolean(openSections[sectionKey])}
          onToggle={() => toggleSection(sectionKey)}
          testId={"sub-style-" + faceKey + "-advanced"}
        >
          <EditorSubGroup title={t("subtitle.style.subgroup.text")}>
            {FACE_TOGGLE_FIELDS.map((field) => (
              <ToggleRow
                key={field.key}
                labelKey={field.labelKey}
                checked={Boolean(face[field.key as keyof StyleFaceV2])}
                disabled={busy}
                tr={tKey}
                testId={"sub-style-" + faceKey + "-" + field.key}
                onChange={(next) => patch(field.key, next)}
              />
            ))}
            {FACE_TEXT_NUMBERS.map((spec) => (
              <NumberRow
                key={spec.key}
                spec={spec}
                value={Number(face[spec.key as keyof StyleFaceV2] ?? spec.defaultValue)}
                disabled={busy}
                tr={tKey}
                testId={"sub-style-" + faceKey + "-" + spec.key}
                onChange={(next) => patch(spec.key, next)}
              />
            ))}
          </EditorSubGroup>
          <EditorSubGroup title={t("subtitle.style.subgroup.shadow")}>
            {FACE_SHADOW_NUMBERS.map((spec) => (
              <NumberRow
                key={spec.key}
                spec={spec}
                value={Number(face[spec.key as keyof StyleFaceV2] ?? spec.defaultValue)}
                disabled={busy}
                tr={tKey}
                testId={"sub-style-" + faceKey + "-" + spec.key}
                onChange={(next) => patch(spec.key, next)}
              />
            ))}
          </EditorSubGroup>
          <EditorSubGroup title={t("subtitle.style.subgroup.background")}>
            <SelectRow
              labelKey="subtitle.style.field.borderStyle"
              value={String(face.border_style)}
              options={BORDER_OPTIONS}
              disabled={busy}
              tr={tKey}
              testId={"sub-style-" + faceKey + "-border"}
              onChange={(next) => patch("border_style", Number(next) || 1)}
            />
            {FACE_BACKGROUND_NUMBERS.map((spec) => (
              <NumberRow
                key={spec.key}
                spec={spec}
                value={Number(face[spec.key as keyof StyleFaceV2] ?? spec.defaultValue)}
                disabled={busy}
                tr={tKey}
                testId={"sub-style-" + faceKey + "-" + spec.key}
                onChange={(next) => patch(spec.key, next)}
              />
            ))}
          </EditorSubGroup>
          <EditorSubGroup title={t("subtitle.style.subgroup.placement")}>
            <SelectRow
              labelKey="subtitle.style.field.alignment"
              value={String(face.alignment)}
              options={ALIGNMENT_OPTIONS}
              disabled={busy}
              tr={tKey}
              testId={"sub-style-" + faceKey + "-align"}
              onChange={(next) => patch("alignment", Number(next) || 2)}
            />
            {FACE_PLACEMENT_NUMBERS.map((spec) => (
              <NumberRow
                key={spec.key}
                spec={spec}
                value={Number(face[spec.key as keyof StyleFaceV2] ?? spec.defaultValue)}
                disabled={busy}
                tr={tKey}
                testId={"sub-style-" + faceKey + "-" + spec.key}
                onChange={(next) => patch(spec.key, next)}
              />
            ))}
          </EditorSubGroup>
          <EditorSubGroup title={t("subtitle.style.subgroup.transform")}>
            {FACE_TRANSFORM_NUMBERS.map((spec) => (
              <NumberRow
                key={spec.key}
                spec={spec}
                value={Number(face[spec.key as keyof StyleFaceV2] ?? spec.defaultValue)}
                disabled={busy}
                tr={tKey}
                testId={"sub-style-" + faceKey + "-" + spec.key}
                onChange={(next) => patch(spec.key, next)}
              />
            ))}
          </EditorSubGroup>
        </EditorDetails>
      </EditorGroup>
    );
  };

  const roundedGroup = (): ReactNode => {
    const rounded = draft.rounded as StyleRoundedV2;
    const patch = (key: string, value: unknown): void =>
      mutate((style) => ({ ...style, rounded: setIn(style.rounded, key, value) }));
    return (
      <EditorGroup title={t("subtitle.style.rounded")} hint={t("subtitle.style.rounded.hint")} testId="sub-style-group-rounded">
        <FontRow
          labelKey="subtitle.style.field.font"
          value={rounded.font}
          fonts={fonts}
          missingHintKey="subtitle.style.field.font.missing"
          missing={missingFonts.includes(rounded.font)}
          disabled={busy}
          tr={tKey}
          testId="sub-style-rounded-font"
          onChange={(next) => patch("font", next)}
        />
        {ROUNDED_BASIC_NUMBERS.map((spec) => (
          <NumberRow
            key={spec.key}
            spec={spec}
            value={Number(rounded[spec.key as keyof StyleRoundedV2] ?? spec.defaultValue)}
            disabled={busy}
            tr={tKey}
            testId={"sub-style-rounded-" + spec.key}
            onChange={(next) => patch(spec.key, next)}
          />
        ))}
        {ROUNDED_COLOR_FIELDS.map((field) => (
          <ColorRow
            key={field.key}
            labelKey={field.labelKey}
            hintKey={field.hintKey}
            value={String(rounded[field.key as keyof StyleRoundedV2] ?? "")}
            disabled={busy}
            tr={tKey}
            testId={"sub-style-rounded-" + field.key}
            onChange={(next) => patch(field.key, next)}
          />
        ))}
        <EditorDetails
          summary={t("subtitle.style.section.advanced")}
          count={ROUNDED_SPACING_NUMBERS.length + ROUNDED_TOGGLE_FIELDS.length}
          open={Boolean(openSections["rounded"])}
          onToggle={() => toggleSection("rounded")}
          testId="sub-style-rounded-advanced"
        >
          <EditorSubGroup title={t("subtitle.style.subgroup.spacing")}>
            {ROUNDED_SPACING_NUMBERS.map((spec) => (
              <NumberRow
                key={spec.key}
                spec={spec}
                value={Number(rounded[spec.key as keyof StyleRoundedV2] ?? spec.defaultValue)}
                disabled={busy}
                tr={tKey}
                testId={"sub-style-rounded-" + spec.key}
                onChange={(next) => patch(spec.key, next)}
              />
            ))}
          </EditorSubGroup>
          <EditorSubGroup title={t("subtitle.style.subgroup.backgroundScope")}>
            {ROUNDED_TOGGLE_FIELDS.map((field) => (
              <ToggleRow
                key={field.key}
                labelKey={field.labelKey}
                checked={Boolean(rounded[field.key as keyof StyleRoundedV2])}
                disabled={busy}
                tr={tKey}
                testId={"sub-style-rounded-" + field.key}
                onChange={(next) => patch(field.key, next)}
              />
            ))}
          </EditorSubGroup>
        </EditorDetails>
      </EditorGroup>
    );
  };

  return (
    <div className={["sub-style", embedded ? "sub-style--embedded" : ""].filter(Boolean).join(" ")} data-testid="sub-style-editor">
      <div className="sub-style__bar" data-testid="sub-style-bar">
        <div className="sub-style__bar-main">
          <Select
            value={draft.id}
            onValueChange={pickPreset}
            options={presetOptions}
            ariaLabel={t("subtitle.style.preset")}
            disabled={busy}
            triggerTestId="sub-style-preset"
          />
          {/* 作用域是中性事实（全局 / 继承 / 项目）：12px 灰字、无边框无底色，不再占一颗药丸。
              设置页恒为「全局默认」，那句裸字对谁都没有信息量 —— 只有继承 / 项目覆盖才值得说。 */}
          {scopeKey === "subtitle.style.scope.global" ? null : (
            <span className="sub-style__scope">{t(scopeKey)}</span>
          )}
          {barInfo ? (
            <span className="sub-style__info" role="img" aria-label={barInfo} title={barInfo}>
              <Icon icon={HelpCircle} size={13} />
            </span>
          ) : null}
          <span className="sub-style__save-state" data-testid="sub-style-save-state">
            {saving
              ? t("subtitle.style.state.saving")
              : problems.length
                ? t("subtitle.style.state.blocked")
                : note}
          </span>
        </div>
        <div className="sub-style__bar-actions">
          <button type="button" className="wb-button wb-button--secondary" disabled={busy} onClick={() => beginName("saveAs")} data-testid="sub-style-save-as">
            <Icon icon={Save} size={15} />
            <span>{t("subtitle.style.action.saveAs")}</span>
          </button>
          {/* 继承态（项目里还没有覆盖）没有「重置」可言：此时按下去是拿全局值覆盖一个不存在的覆盖层，
              后端会回一份与当前完全相同的样式，用户以为生效了。 */}
          <button type="button" className="wb-button wb-button--ghost" disabled={busy || (Boolean(projectId) && inherited)} onClick={resetScope} data-testid="sub-style-reset">
            <Icon icon={RotateCcw} size={15} />
            <span>{t(projectId ? "subtitle.style.action.resetProject" : "subtitle.style.action.resetGlobal")}</span>
          </button>
          {/* Batch C · C4：次要动作收进 `···`；data-testid 全部保留在菜单项上，脚本先点 trigger。 */}
          <Popover
            align="end"
            contentTestId="sub-style-more"
            trigger={
              <button
                type="button"
                className="wb-button wb-button--secondary wb-button--icon"
                aria-label={t("toolbar.more")}
                disabled={busy}
                data-testid="sub-style-more-trigger"
              >
                <Icon icon={Ellipsis} size={16} />
              </button>
            }
          >
            <div role="menu" aria-label={t("toolbar.more")}>
              <button type="button" role="menuitem" className="wb-popover__item" disabled={busy || !draft.id} onClick={() => beginName("rename")} data-testid="sub-style-rename">
                <span className="wb-popover__item-label">{t("subtitle.style.action.rename")}</span>
              </button>
              <button type="button" role="menuitem" className="wb-popover__item" disabled={busy} onClick={duplicatePreset} data-testid="sub-style-duplicate">
                <Icon icon={Copy} size={15} className="wb-popover__item-icon" />
                <span className="wb-popover__item-label">{t("subtitle.style.action.duplicate")}</span>
              </button>
              <button type="button" role="menuitem" className="wb-popover__item" disabled={busy || !draft.id} onClick={() => setConfirmDelete(true)} data-testid="sub-style-delete">
                <Icon icon={Trash2} size={15} className="wb-popover__item-icon" />
                <span className="wb-popover__item-label">{t("subtitle.style.action.delete")}</span>
              </button>
              <button type="button" role="menuitem" className="wb-popover__item" disabled={busy} onClick={importPreset} data-testid="sub-style-import">
                <Icon icon={FileUp} size={15} className="wb-popover__item-icon" />
                <span className="wb-popover__item-label">{t("subtitle.style.action.import")}</span>
              </button>
              <button type="button" role="menuitem" className="wb-popover__item" disabled={busy || !draft.id} onClick={() => exportPreset(true)} data-testid="sub-style-export">
                <Icon icon={FileDown} size={15} className="wb-popover__item-icon" />
                <span className="wb-popover__item-label">{t("subtitle.style.action.export")}</span>
              </button>
              <button type="button" role="menuitem" className="wb-popover__item" disabled={busy} onClick={openStyleDir} data-testid="sub-style-open-dir">
                <Icon icon={FolderOpen} size={15} className="wb-popover__item-icon" />
                <span className="wb-popover__item-label">{t("subtitle.style.action.openDir")}</span>
              </button>
            </div>
          </Popover>
        </div>
      </div>

      {/* 内联命名：不用浏览器原生弹框 —— 它会阻塞渲染进程，且无法校验、无法本地化。 */}
      {nameAction ? (
        <div className="sub-style__inline" data-testid="sub-style-name-inline">
          <span className="sub-style__inline-label">
            {t(nameAction === "saveAs" ? "subtitle.style.action.saveAs" : "subtitle.style.action.rename")}
          </span>
          <input
            className="wb-input"
            value={nameValue}
            aria-label={t("subtitle.style.name.label")}
            onChange={(event) => setNameValue(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") commitName();
              if (event.key === "Escape") setNameAction(null);
            }}
            data-testid="sub-style-name-input"
          />
          <span className="sub-style__row-hint">{t("subtitle.style.name.hint")}</span>
          <button type="button" className="wb-button wb-button--primary" onClick={commitName} data-testid="sub-style-name-confirm">
            {t("subtitle.style.action.confirm")}
          </button>
          <button type="button" className="wb-button wb-button--ghost" onClick={() => setNameAction(null)} data-testid="sub-style-name-cancel">
            {t("subtitle.style.action.cancel")}
          </button>
        </div>
      ) : null}

      {/* 内联删除确认：不用浏览器原生确认框 —— 同上，且内置预设要给出「先复制」的出路。 */}
      {confirmDelete ? (
        <div className="sub-style__inline" data-testid="sub-style-delete-inline">
          <span className="sub-style__inline-label">
            {t("subtitle.style.delete.question", { name: draft.name || draft.id || "—" })}
          </span>
          <button
            type="button"
            className="wb-button wb-button--primary"
            disabled={Boolean(currentRow?.builtin)}
            onClick={removePreset}
            data-testid="sub-style-delete-confirm"
          >
            {t("subtitle.style.delete.confirm")}
          </button>
          <button type="button" className="wb-button wb-button--ghost" onClick={() => setConfirmDelete(false)} data-testid="sub-style-delete-cancel">
            {t("subtitle.style.action.cancel")}
          </button>
          {currentRow?.builtin ? <span className="sub-style__row-hint">{t("subtitle.style.delete.builtin")}</span> : null}
        </div>
      ) : null}

      {error ? <ErrorLine message={error} /> : null}
      {fieldProblems.length ? (
        <ul className="sub-style__problems" data-testid="sub-style-field-problems">
          {fieldProblems.map((item) => (
            <li key={item}>{item}</li>
          ))}
        </ul>
      ) : null}
      {problems.length ? (
        <ul className="sub-style__problems" data-testid="sub-style-problems">
          {problems.map((item, index) => (
            <li key={item.key + index}>{problemText(item)}</li>
          ))}
        </ul>
      ) : null}
      {softWarnings.length ? (
        <ul className="sub-style__warnings" data-testid="sub-style-warnings">
          {softWarnings.map((item, index) => (
            <li key={item.key + index}>{problemText(item)}</li>
          ))}
        </ul>
      ) : null}
      {warnings.length ? (
        <ul className="sub-style__warnings" data-testid="sub-style-backend-warnings">
          {warnings.map((item) => (
            <li key={item}>{item}</li>
          ))}
        </ul>
      ) : null}
      {missingFonts.length ? (
        <p className="sub-style__row-hint" data-testid="sub-style-missing-fonts">
          {t("subtitle.style.field.font.missingList", {
            list: missingFonts.join(", "),
            fallback: actualFonts?.fallback || "",
          })}
        </p>
      ) : null}
      {fontsNote ? <p className="sub-style__row-hint">{fontsNote}</p> : null}

      <div className="sub-style__cols">
        <div className="sub-style__form" data-testid="sub-style-form">
          <EditorGroup title={t("subtitle.style.section.layout")} testId="sub-style-group-layout">
            <SelectRow
              labelKey="subtitle.style.field.mode"
              value={draft.mode}
              options={MODE_OPTIONS}
              disabled={busy}
              tr={tKey}
              testId="sub-style-mode"
              onChange={(next) => mutate((style) => ({ ...style, mode: next === "rounded" ? "rounded" : "ass" }))}
            />
            {isRounded ? null : (
              <>
                <SelectRow
                  labelKey="subtitle.style.field.layout"
                  value={draft.layout}
                  options={LAYOUT_OPTIONS}
                  disabled={busy}
                  tr={tKey}
                  testId="sub-style-layout"
                  onChange={(next) => mutate((style) => ({ ...style, layout: next as StyleV2["layout"] }))}
                />
                <NumberRow
                  spec={VERTICAL_GAP_FIELD}
                  value={draft.vertical_gap}
                  disabled={busy}
                  tr={tKey}
                  testId="sub-style-vertical-gap"
                  onChange={(next) => mutate((style) => ({ ...style, vertical_gap: next }))}
                />
              </>
            )}
          </EditorGroup>

          {isRounded ? roundedGroup() : faceGroup("primary")}
          {isRounded ? null : faceGroup("secondary")}

          <EditorGroup title={t("subtitle.style.section.preview")} testId="sub-style-group-preview">
            <SelectRow
              labelKey="subtitle.style.field.previewText"
              value={draft.preview.text_length}
              options={PREVIEW_TEXT_OPTIONS}
              disabled={busy}
              tr={tKey}
              testId="sub-style-preview-text"
              onChange={(next) => mutate((style) => ({ ...style, preview: setIn(style.preview, "text_length", next) }))}
            />
            <SelectRow
              labelKey="subtitle.style.field.previewOrient"
              value={draft.preview.orientation}
              options={PREVIEW_ORIENT_OPTIONS}
              disabled={busy}
              tr={tKey}
              testId="sub-style-preview-orient"
              onChange={(next) => mutate((style) => ({ ...style, preview: setIn(style.preview, "orientation", next) }))}
            />
            <SelectRow
              labelKey="subtitle.style.field.previewBackdrop"
              value={draft.preview.background}
              options={PREVIEW_BACKDROP_OPTIONS}
              disabled={busy}
              tr={tKey}
              testId="sub-style-preview-backdrop"
              onChange={(next) => mutate((style) => ({ ...style, preview: setIn(style.preview, "background", next) }))}
            />
          </EditorGroup>
        </div>

        <aside className="sub-style__preview" data-testid="sub-style-preview">
          <div className="sub-style__preview-head">
            <span className="sub-style__preview-title">{t("subtitle.style.preview.fast")}</span>
            <span className="sub-style__info" role="img" aria-label={t("subtitle.style.preview.fast.hint")} title={t("subtitle.style.preview.fast.hint")}>
              <Icon icon={HelpCircle} size={13} />
            </span>
          </div>
          <StylePreviewCanvas style={draft} testId="sub-style-canvas" />

          <div className="sub-style__preview-head">
            <span className="sub-style__preview-title">{t("subtitle.style.preview.precise")}</span>
            <button
              type="button"
              className="wb-button wb-button--secondary"
              disabled={busy || rendering}
              onClick={renderPrecise}
              data-testid="sub-style-render"
            >
              <Icon icon={ImageIcon} size={15} />
              <span>{t(rendering ? "subtitle.style.render.busy" : "subtitle.style.render.run")}</span>
            </button>
          </div>
          {renderImage && mediaReady ? (
            <img
              className="sub-style__render"
              src={renderImage.url}
              alt={t("subtitle.style.preview.precise")}
              data-testid="sub-style-render-image"
            />
          ) : null}
          {renderNote ? (
            <p className="sub-style__row-hint" data-testid="sub-style-render-note">
              {renderNote}
            </p>
          ) : null}
        </aside>
      </div>
    </div>
  );
}
