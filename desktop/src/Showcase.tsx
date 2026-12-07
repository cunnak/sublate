import { Download, FileText, FolderOpen, Plus, Save, Settings, Trash2 } from "lucide-react";
import { useState } from "react";

import type { AppInfo } from "../shared/ipc-contract";
import { M2AcceptancePanel } from "./components/M2AcceptancePanel";
import { Dialog, Icon, Select, Toast, ToastProvider, ToastViewport, Toolbar, Tooltip } from "./components/ui";

const PRODUCT_NAME = "VideoWorkbench";
const PRODUCT_VERSION = "1.0.0";
const MISANS_NOTICE =
  "本软件界面中文字体使用了小米 MiSans 字体，该字体归小米科技有限责任公司所有并遵循《MiSans 字体知识产权许可协议》，不适用本软件的 MIT 开源再授权。";

const CLIP_PRESETS = [
  { value: "standard", label: "标准剪辑" },
  { value: "fine", label: "精剪 4K" },
  { value: "review", label: "审片代理" },
];

function FactRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="showcase__fact">
      <dt className="showcase__fact-label">{label}</dt>
      <dd className="showcase__fact-value">{value}</dd>
    </div>
  );
}

export default function Showcase() {
  const [preset, setPreset] = useState("standard");
  const [toastOpen, setToastOpen] = useState(false);
  const [info, setInfo] = useState<AppInfo | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");

  const loadAppInfo = async () => {
    if (!window.wbDesktop?.rpc) {
      setError("桌面桥接不可用，请在 Electron 窗口中打开");
      return;
    }
    setPending(true);
    setError("");
    try {
      const result = await window.wbDesktop.rpc("app.info");
      setInfo(result);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "读取后端信息失败");
    } finally {
      setPending(false);
    }
  };

  return (
    <ToastProvider>
      <main className="showcase" data-testid="showcase-view">
        <header className="showcase__topbar">
          <div className="showcase__brand">
            <span className="showcase__product">设计系统陈列</span>
            <span className="showcase__subtitle">M1 设计系统 · M2 外壳验收</span>
          </div>
        </header>

        <section className="showcase__section">
          <h2 className="showcase__section-title">材质分层</h2>
          <div className="showcase__grid">
            <div className="wb-shell-surface showcase__surface">
              <span className="showcase__surface-title">外壳层</span>
              <span className="showcase__surface-text">标题栏、菜单与设置页使用；允许系统材质与柔和模糊。</span>
            </div>
            <div className="wb-pro-surface showcase__surface">
              <span className="showcase__surface-title">生产层</span>
              <span className="showcase__surface-text">时间线、预览与参数面板使用；不透明、无毛玻璃，优先信息密度。</span>
            </div>
          </div>
        </section>

        <M2AcceptancePanel />

        <section className="showcase__section">
          <h2 className="showcase__section-title">控件</h2>
          <div className="showcase__panel">
            <div className="showcase__controls">
              <div className="wb-field">
                <label className="wb-field__label" htmlFor="showcase-select">
                  剪辑预设
                </label>
                <Select
                  id="showcase-select"
                  ariaLabel="剪辑预设"
                  value={preset}
                  onValueChange={setPreset}
                  options={CLIP_PRESETS}
                  triggerTestId="showcase-select-trigger"
                  contentTestId="showcase-select-content"
                />
              </div>

              <div className="wb-field">
                <span className="wb-field__label">对话框</span>
                <div className="showcase__row">
                  <Dialog
                    title="确认操作"
                    description="这是 M1 控件陈列对话框，用于验证遮罩、焦点环与键盘关闭。"
                    contentTestId="showcase-dialog-content"
                    triggerTestId="showcase-dialog-trigger"
                    trigger={
                      <button type="button" className="wb-button wb-button--secondary">
                        打开对话框
                      </button>
                    }
                  >
                    <p>对话框正文使用次级文字色，操作按钮保持主次分级。</p>
                  </Dialog>
                </div>
              </div>

              <div className="wb-field">
                <span className="wb-field__label">通知</span>
                <div className="showcase__row">
                  <button
                    type="button"
                    className="wb-button wb-button--secondary"
                    data-testid="showcase-toast-trigger"
                    onClick={() => setToastOpen(true)}
                  >
                    显示通知
                  </button>
                </div>
              </div>

              <div className="wb-field">
                <span className="wb-field__label">图标</span>
                <div className="showcase__row">
                  <Tooltip content="打开输出目录">
                    <button
                      type="button"
                      className="wb-button wb-button--secondary wb-button--icon"
                      aria-label="打开输出目录"
                    >
                      <Icon icon={FolderOpen} size={16} />
                    </button>
                  </Tooltip>
                  <span className="showcase__feedback">1.5px 线宽 · 整数像素对齐</span>
                </div>
              </div>
            </div>

            <Toolbar
              label="剪辑工具栏"
              primary={{ id: "export", label: "开始导出", icon: Download, testId: "showcase-toolbar-primary" }}
              secondary={[
                { id: "add", label: "添加片段", icon: Plus, testId: "showcase-toolbar-secondary" },
                { id: "save", label: "保存预设", icon: Save },
              ]}
              more={[
                { id: "import-subtitle", label: "导入字幕", icon: FileText },
                { id: "reveal-output", label: "打开输出目录", icon: FolderOpen },
                { id: "clear-queue", label: "清空队列", icon: Trash2 },
              ]}
              moreTestId="showcase-toolbar-more"
            />
          </div>
        </section>

        <section className="showcase__section">
          <h2 className="showcase__section-title">设置 → 关于</h2>
          <div className="styles__card styles__card--about">
            <span className="styles__card-text">
              <span className="styles__card-title">关于 VideoWorkbench</span>
              <span className="styles__card-hint">视频工作台桌面端 · MIT 协议</span>
            </span>
            <span className="styles__card-control">
              <span className="styles__card-version tnum">版本 {PRODUCT_VERSION}</span>
              <Icon icon={Settings} size={15} />
            </span>
          </div>
          <p className="about__notice">{MISANS_NOTICE}</p>
        </section>

        <section className="showcase__section">
          <h2 className="showcase__section-title">后端信息</h2>
          <div className="showcase__panel" data-testid="app-info">
            <dl className={info ? "showcase__facts facts facts--backend" : "showcase__facts"}>
              {info ? (
                <>
                  <FactRow label="产品名称" value={info.name} />
                  <FactRow label="版本" value={info.version} />
                  <FactRow label="配置文件" value={info.config_path} />
                  <FactRow label="媒体目录" value={info.media_root} />
                </>
              ) : (
                <>
                  <FactRow label="产品名称" value={PRODUCT_NAME} />
                  <FactRow label="版本" value={PRODUCT_VERSION} />
                </>
              )}
            </dl>
            <div className="showcase__row">
              <button
                type="button"
                className="wb-button wb-button--primary"
                data-testid="rpc-button"
                onClick={loadAppInfo}
                disabled={pending}
              >
                {pending ? "读取中" : "读取后端信息"}
              </button>
              {error ? <span className="showcase__feedback showcase__feedback--error">{error}</span> : null}
            </div>
          </div>
        </section>

        <Toast
          open={toastOpen}
          onOpenChange={setToastOpen}
          title="导出完成"
          description="示例通知：导出队列已处理完毕。"
          tone="success"
          contentTestId="showcase-toast-content"
        />
      </main>
      <ToastViewport />
    </ToastProvider>
  );
}
