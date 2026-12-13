/**
 * styles/index.ts —— 字幕样式编辑器（#10）对外的唯一出口。
 * ---------------------------------------------------------------------------
 * 两个入口都从这里拿，不在各自文件里写深层路径：
 *   · 设置页 Tab   -> SubtitleStyleSection（全局作用域）
 *   · 字幕页弹窗   -> StylesEditor（项目作用域，带 currentMs）
 *
 * 样式表也在这里 import 一次：组件用到哪，CSS 就跟到哪，不依赖 main.tsx
 * 的全局清单去记它（少一处“忘了加一行”的可能）。
 */
import "../../../styles/sub-style.css";

export { StylesEditor, type StylesEditorProps } from "./StylesEditor";
export { SubtitleStyleSection } from "./SubtitleStyleSection";
export { StylePreviewCanvas, type StylePreviewCanvasProps } from "./StylePreviewCanvas";
