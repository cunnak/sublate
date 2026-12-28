/**
 * tests/unit/publish-gate.test.mjs — Batch B4 / Defect #5 unit & SSR tests:
 *   - gate-logic.ts blocker deduplication, target routing, confirm card states
 *   - Toolbar interactive primaryNote vs legacy plain span
 *   - PublishGateSection SSR hierarchy & data-state / data-attention / testid contracts
 */
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createServer } from "vite";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

const DESKTOP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
process.chdir(DESKTOP);

let ok = 0;
let red = 0;
const fails = [];

function check(group, name, cond, detail) {
  if (cond) {
    ok += 1;
    return;
  }
  red += 1;
  fails.push("[" + group + "] " + name + (detail === undefined ? "" : " :: " + JSON.stringify(detail)));
}

const server = await createServer({
  root: DESKTOP,
  logLevel: "error",
  server: { middlewareMode: true, hmr: false },
  appType: "custom",
});

function makeGate(id, status, items, reason = "") {
  return { id, label: id, status, reason, items };
}

const CONTENT_ONLY_CONFIRM = makeGate(
  "content",
  "todo",
  [
    { text: "标题 18 / 80 字", ok: true },
    { text: "正文 1200 / 20000 字", ok: true },
    { text: "已阅读并确认标题与正文", ok: false },
  ],
  "发布前要勾一下「我已阅读并确认」",
);

const CONTENT_OK = makeGate("content", "ok", [
  { text: "标题 18 / 80 字", ok: true },
  { text: "正文 1200 / 20000 字", ok: true },
  { text: "已阅读并确认标题与正文", ok: true },
]);

const CONTENT_EMPTY_TITLE = makeGate(
  "content",
  "blocked",
  [
    { text: "标题 0 / 80 字", ok: false },
    { text: "正文 1200 / 20000 字", ok: true },
    { text: "已阅读并确认标题与正文", ok: false },
  ],
  "标题或正文是空的",
);

const ACCOUNT_OK = makeGate("account", "ok", [
  { text: "视频 BV 号 BV1xx411c7mD", ok: true },
  { text: "登录状态：已登录", ok: true },
]);

const ACCOUNT_UNBOUND = makeGate(
  "account",
  "blocked",
  [
    { text: "视频 BV 号 （没有）", ok: false },
    { text: "草稿指向的是同一个视频", ok: false },
  ],
  "这个项目没有 BV 号",
);

const PACE_OK = makeGate("pace", "ok", [
  { text: "距上次发布：还没发过", ok: true },
  { text: "同一视频没有未撤回的笔记", ok: true },
]);

const PACE_DUPLICATE = makeGate(
  "pace",
  "blocked",
  [{ text: "同一视频已有笔记（note_1）", ok: false }],
  "这个视频已经发过笔记了",
);

try {
  const gateLogic = await server.ssrLoadModule("/src/pages/publish/gate-logic.ts");
  const gateSectionMod = await server.ssrLoadModule("/src/pages/publish/PublishGateSection.tsx");
  const toolbarMod = await server.ssrLoadModule("/src/components/ui/Toolbar.tsx");
  const i18n = await server.ssrLoadModule("/src/i18n/index.ts");
  const zh = (await server.ssrLoadModule("/src/i18n/zh-CN.ts")).zhCN;
  const en = (await server.ssrLoadModule("/src/i18n/en-US.ts")).enUS;

  const prevLocale = i18n.getLocale();
  try {
    // 1. i18n keys parity & no CJK in en-US
    const newKeys = [
      "publish.publish.blocked.confirmRight",
      "publish.blocker.jumpTitle",
      "publish.confirm.hint.highlight",
      "publish.confirm.hint.pending",
      "publish.confirm.hint.ready",
      "publish.confirm.hint.checkedBlocked",
      "publish.col.actions",
      "publish.binding.update",
      "publish.binding.boundTag",
      "publish.gates.details",
      "publish.gates.progress",
      "publish.gate.contentSummaryOk",
      "publish.gate.pendingConfirm",
      "publish.gate.confirmed",
    ];
    check(
      "B4-#5",
      "All new publish gate i18n keys exist in zh-CN & en-US with zero CJK in en-US",
      newKeys.every((k) => Boolean(zh[k]) && Boolean(en[k]) && !/[\u4e00-\u9fff]/.test(en[k])),
      newKeys.map((k) => ({ k, zh: zh[k], en: en[k] })),
    );

    // 2. Only confirmation missing -> deduplicated wording, onlyNeedsConfirm=true, target="confirm"
    i18n.setLocale("zh-CN");
    const onlyConfirm = gateLogic.computePublishBlockerGuidance({
      draftId: "draft_1",
      dirty: false,
      confirmed: false,
      publishing: false,
      gates: { ready: false, gates: [CONTENT_ONLY_CONFIRM, ACCOUNT_OK, PACE_OK] },
    });
    check(
      "B4-#5",
      "only confirmation missing deduplicates content gate and targets confirm (zh-CN)",
      onlyConfirm.onlyNeedsConfirm === true &&
        onlyConfirm.target === "confirm" &&
        onlyConfirm.note === "还差：勾选发布前确认框" &&
        !onlyConfirm.note.includes("已阅读并确认标题与正文") &&
        !onlyConfirm.note.includes("内容确认"),
      onlyConfirm,
    );

    i18n.setLocale("en-US");
    const onlyConfirmEn = gateLogic.computePublishBlockerGuidance({
      draftId: "draft_1",
      dirty: false,
      confirmed: false,
      publishing: false,
      gates: { ready: false, gates: [CONTENT_ONLY_CONFIRM, ACCOUNT_OK, PACE_OK] },
    });
    check(
      "B4-#5",
      "only confirmation missing works cleanly in en-US with zero CJK",
      onlyConfirmEn.onlyNeedsConfirm === true &&
        onlyConfirmEn.target === "confirm" &&
        onlyConfirmEn.note === "Missing: check the pre-publish confirmation" &&
        !/[\u4e00-\u9fff]/.test(onlyConfirmEn.note),
      onlyConfirmEn,
    );

    // 3. Dirty draft -> target="save", deduplicates confirm item
    i18n.setLocale("zh-CN");
    const dirtyRes = gateLogic.computePublishBlockerGuidance({
      draftId: "draft_1",
      dirty: true,
      confirmed: false,
      publishing: false,
      gates: { ready: false, gates: [CONTENT_ONLY_CONFIRM, ACCOUNT_OK, PACE_OK] },
    });
    check(
      "B4-#5",
      "dirty draft targets save and never duplicates confirmation wording",
      dirtyRes.target === "save" &&
        dirtyRes.onlyNeedsConfirm === false &&
        dirtyRes.note.includes(zh["publish.publish.blocked.dirty"]) &&
        dirtyRes.note.includes(zh["publish.publish.blocked.unconfirmed"]) &&
        !dirtyRes.note.includes("已阅读并确认标题与正文"),
      dirtyRes,
    );

    // 4. Unbound video / account gate blocked -> target="bind"
    const unboundRes = gateLogic.computePublishBlockerGuidance({
      draftId: "draft_1",
      dirty: false,
      confirmed: false,
      publishing: false,
      gates: { ready: false, gates: [CONTENT_ONLY_CONFIRM, ACCOUNT_UNBOUND, PACE_OK] },
    });
    check(
      "B4-#5",
      "unbound video / account gate blocked targets bind and deduplicates confirm",
      unboundRes.target === "bind" &&
        unboundRes.onlyNeedsConfirm === false &&
        unboundRes.note.includes("账号与视频") &&
        unboundRes.note.includes(zh["publish.publish.blocked.unconfirmed"]) &&
        !unboundRes.note.includes("已阅读并确认标题与正文"),
      unboundRes,
    );

    // 5. Other failed gates (pace duplicate or empty title) -> target="gates", still deduplicates confirm
    const paceRes = gateLogic.computePublishBlockerGuidance({
      draftId: "draft_1",
      dirty: false,
      confirmed: false,
      publishing: false,
      gates: { ready: false, gates: [CONTENT_ONLY_CONFIRM, ACCOUNT_OK, PACE_DUPLICATE] },
    });
    const titleBlockedRes = gateLogic.computePublishBlockerGuidance({
      draftId: "draft_1",
      dirty: false,
      confirmed: false,
      publishing: false,
      gates: { ready: false, gates: [CONTENT_EMPTY_TITLE, ACCOUNT_OK, PACE_OK] },
    });
    check(
      "B4-#5",
      "other failed gates target gates and strip duplicate confirm item from content gate",
      paceRes.target === "gates" &&
        paceRes.onlyNeedsConfirm === false &&
        titleBlockedRes.target === "gates" &&
        titleBlockedRes.note.includes("标题 0 / 80 字") &&
        titleBlockedRes.note.includes(zh["publish.publish.blocked.unconfirmed"]) &&
        !titleBlockedRes.note.includes("已阅读并确认标题与正文"),
      { paceRes, titleBlockedRes },
    );

    // 6. All passed & confirmed -> note="", target="none"
    const readyRes = gateLogic.computePublishBlockerGuidance({
      draftId: "draft_1",
      dirty: false,
      confirmed: true,
      publishing: false,
      gates: { ready: true, gates: [CONTENT_OK, ACCOUNT_OK, PACE_OK] },
    });
    check(
      "B4-#5",
      "all passed and confirmed returns empty note and target none",
      readyRes.note === "" && readyRes.target === "none" && readyRes.onlyNeedsConfirm === false,
      readyRes,
    );

    // 7. Toolbar renders interactive button when onPrimaryNoteClick provided, span otherwise
    const clickableToolbarHtml = renderToStaticMarkup(
      React.createElement(toolbarMod.Toolbar, {
        primaryNote: "还差：勾选右侧发布前确认",
        onPrimaryNoteClick: () => {},
        primaryNoteTestId: "publish-blocker-action",
        primaryNoteTitle: "点击定位到待处理项",
      }),
    );
    const staticToolbarHtml = renderToStaticMarkup(
      React.createElement(toolbarMod.Toolbar, {
        primaryNote: "还差：保存草稿",
      }),
    );
    check(
      "B4-#5",
      "Toolbar renders clickable button when onPrimaryNoteClick is set and plain span otherwise",
      clickableToolbarHtml.includes('<button type="button" class="wb-toolbar__note wb-toolbar__note--action"') &&
        clickableToolbarHtml.includes('data-testid="publish-blocker-action"') &&
        staticToolbarHtml.includes('<span class="wb-toolbar__note">还差：保存草稿</span>'),
      { clickableToolbarHtml, staticToolbarHtml },
    );

    // 8. PublishGateSection SSR: highlight state, header progress & details toggle, deduplicated content summary, bottom confirm + submit
    const highlightHtml = renderToStaticMarkup(
      React.createElement(gateSectionMod.PublishGateSection, {
        gates: { ready: false, gates: [CONTENT_ONLY_CONFIRM, ACCOUNT_OK, PACE_OK] },
        confirmed: false,
        canPublish: false,
        onlyNeedsConfirm: true,
        onPublish: () => {},
        confirmAttention: true,
        onConfirmedChange: () => {},
      }),
    );
    const progressPos = highlightHtml.indexOf('data-testid="publish-gate-progress"');
    const passedTogglePos = highlightHtml.indexOf('data-testid="publish-gates-passed-toggle"');
    const confirmCardPos = highlightHtml.indexOf('data-testid="publish-confirm-card"');
    const submitPos = highlightHtml.indexOf('data-testid="publish-submit"');
    check(
      "B4-#5",
      "PublishGateSection renders unified progress counter, deduplicated content summary, highlight confirm card, and bottom in-card submit",
      progressPos > 0 &&
        passedTogglePos > progressPos &&
        confirmCardPos > passedTogglePos &&
        submitPos > confirmCardPos &&
        highlightHtml.includes("3/4 已通过") &&
        highlightHtml.includes(zh["publish.gate.contentSummaryOk"]) &&
        !highlightHtml.includes("标题 18 / 80 字") &&
        highlightHtml.includes('data-state="highlight"') &&
        highlightHtml.includes('data-attention="true"') &&
        highlightHtml.includes('data-testid="publish-confirm"') &&
        highlightHtml.includes('data-testid="publish-gates"') &&
        !highlightHtml.includes("已阅读并确认标题与正文") &&
        highlightHtml.includes(zh["publish.confirm.hint.highlight"]),
      { progressPos, passedTogglePos, confirmCardPos, submitPos },
    );

    // 9. PublishGateSection SSR: ready, pending, and checked-blocked states
    const readyHtml = renderToStaticMarkup(
      React.createElement(gateSectionMod.PublishGateSection, {
        gates: { ready: true, gates: [CONTENT_OK, ACCOUNT_OK, PACE_OK] },
        confirmed: true,
        canPublish: true,
        onlyNeedsConfirm: false,
        onConfirmedChange: () => {},
      }),
    );
    const pendingHtml = renderToStaticMarkup(
      React.createElement(gateSectionMod.PublishGateSection, {
        gates: { ready: false, gates: [CONTENT_ONLY_CONFIRM, ACCOUNT_UNBOUND, PACE_OK] },
        confirmed: false,
        canPublish: false,
        onlyNeedsConfirm: false,
        onConfirmedChange: () => {},
      }),
    );
    const checkedBlockedHtml = renderToStaticMarkup(
      React.createElement(gateSectionMod.PublishGateSection, {
        gates: { ready: false, gates: [CONTENT_OK, ACCOUNT_UNBOUND, PACE_OK] },
        confirmed: true,
        canPublish: false,
        onlyNeedsConfirm: false,
        onConfirmedChange: () => {},
      }),
    );
    check(
      "B4-#5",
      "PublishGateSection renders ready (4/4), pending, and checked-blocked states with matching hints",
      readyHtml.includes('data-state="ready"') &&
        readyHtml.includes("4/4 已通过") &&
        readyHtml.includes(zh["publish.confirm.hint.ready"]) &&
        pendingHtml.includes('data-state="pending"') &&
        pendingHtml.includes("2/4 已通过") &&
        pendingHtml.includes(zh["publish.confirm.hint.pending"]) &&
        checkedBlockedHtml.includes('data-state="checked-blocked"') &&
        checkedBlockedHtml.includes(zh["publish.confirm.hint.checkedBlocked"]),
      {
        ready: readyHtml.includes('data-state="ready"'),
        pending: pendingHtml.includes('data-state="pending"'),
        checkedBlocked: checkedBlockedHtml.includes('data-state="checked-blocked"'),
      },
    );
  } finally {
    i18n.setLocale(prevLocale);
  }
} finally {
  await server.close();
}

console.log("ok=" + ok + " red=" + red);
if (fails.length) {
  console.log(fails.join("\n"));
  process.exitCode = 1;
}
