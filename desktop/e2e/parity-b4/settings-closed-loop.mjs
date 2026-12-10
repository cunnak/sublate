/**
 * settings-closed-loop.mjs —— 批次 4 #11「设置页 6 组全量对齐」真窗业务闭环。
 * ---------------------------------------------------------------------------
 * 为什么单独成文件：run.mjs 已经 1300 行，再塞 250 行会让「样式侧」与「设置侧」
 * 两套判据搅在一起。这里只吃 ctx 传进来的原语，不自己起窗口、不自己装 RPC 探针。
 *
 * 六组都必须是业务闭环（AGENTS.md 7.1 第 6 条：禁止停在「页面渲染 + 零 console error」）：
 *   1 术语表：UI 写入 -> 计数 > 0 -> glossary.get 回读命中 -> glossary.export_csv 落真 CSV
 *   2 字幕：并发数 / 缓存 TTL 经 UI 提交 -> app.settings.get 回读到新值；缓存与笔记统计有读数
 *   3 ASR：语种下拉选项数 > 10（证明后端 {code,label} 对象数组被解析，不再只剩「自动检测」）；
 *          计算精度经 UI 改后落盘
 *   4 LLM：把服务商 api_key 写成哨兵值 -> 改 max_tokens 与逐任务槽位 -> 回读新值，
 *          同时 providers[0].api_key 仍是哨兵（证明 settings.put 没把 providers 冲掉）
 *   5 下载 / 存储 / 关于：backends 探测有读数；codec 与并发落盘；subtitle_days 落盘；
 *          诊断包写出非空 zip；日志尾巴有真实文本
 *   6 存储页去重：五条路径仍只在 SettingsPage（settings-pick-* 恰 5 个 + 各自 reveal），
 *          保留天数区只渲染 5 个数字行、0 个路径按钮（同页不许两个 owner）
 *
 * 取值一律「先读现值，再挑一个不同的目标值」：写死「断言等于 5」在现值本来就是 5 时
 * 恒真，等于没牙（同 AGENTS.md 第七节：能永远绿的门和永远红的门一样没用）。
 *
 * 隔离：所有落盘只写 ctx.isolated.storage（%TEMP% 下的配置副本）。真实用户配置由 Z 组核 sha256。
 *
 * 一处**故意不点 UI 按钮**，理由写在对应断言里：
 *   存储路径的「选择目录」走 fs.pick，会弹系统文件对话框，自动化里关不掉 ——
 *   所以 S6 只数它的数量（同页两个 owner 是本次被打回的原始缺陷），不点它。
 * 另外两处点了按钮但要处理 GUI 副作用：术语表导出成功后自己调 fs.reveal 打开资源管理器、
 * 诊断包导出写 zip，两者都会抢前台，点完立刻 bringToFront / 等文件出现再继续。
 */

/** SettingsPage.tsx 的 STORAGE_ROWS 键名（五条路径的唯一 owner 在那一侧）。 */
const STORAGE_KEYS = ['media_root', 'cache_root', 'models_root', 'ffmpeg_dir', 'export_dir'];

/** Radix Select 没有逐项 testid，只能开下拉后数 portal 里的 [role=option]。 */
const OPTION_SEL = '[role="option"]';

const sel = (id) => '[data-testid="' + id + '"]';

function dig(root, dotted) {
  let cursor = root;
  for (const part of String(dotted).split('.')) {
    if (!cursor || typeof cursor !== 'object') return null;
    cursor = cursor[part];
  }
  return cursor === undefined ? null : cursor;
}

function slugOf(text) {
  const slug = String(text || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return slug || 'service';
}

function numOf(value) {
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

async function readSettings(ctx) {
  const res = await ctx.rpc(ctx.page, 'app.settings.get');
  return res && res.ok ? res.value || {} : null;
}

/**
 * 切到设置页某个分组。
 *
 * 为什么不能只改 hash：`SettingsPage.readInitialTab()` **只在挂载时读一次** hash
 * （SettingsPage.tsx 里那句注释写得很清楚：「页内跳转走 setTab，不靠改 hash」）。
 * 路由仍是 `settings` 时改 `?tab=` 不会让组件重挂，tab 根本不切 —— 只等 rootTestId
 * 的话第一组之后的每一组都会在上一组的 DOM 上等，等到超时或者更糟：等到同名的
 * 旧节点而误判成「切成功了」。所以第一次进设置页靠 hash（那时确实会挂载），
 * 之后一律真点导航按钮。
 */
async function openTab(ctx, tab, rootTestId) {
  const tabId = 'settings-tab-' + tab;
  const tabSel = sel(tabId);
  const tabExists = await ctx.hasTestId(ctx.page, tabId);
  if (!tabExists) {
    await ctx.gotoHash(ctx.page, '#/settings?tab=' + tab);
    await ctx.waitTestId(ctx.page, 'settings-page', 45000);
  }
  const clicked = await ctx.page
    .click(tabSel, { timeout: 8000 })
    .then(() => true)
    .catch(() => false);
  if (!clicked) return false;
  const ok = await ctx.waitTestId(ctx.page, rootTestId, 45000);
  await ctx.delay(400);
  return ok;
}

/** 草稿态数字框：点进去 -> fill -> Enter（Enter 先 commit 再 blur）。 */
async function commitNumber(ctx, testId, value) {
  const selector = sel(testId);
  const node = await ctx.page.$(selector);
  if (!node) return { ok: false, reason: 'testid 不存在: ' + testId };
  await node.click({ timeout: 8000 }).catch(() => undefined);
  await ctx.delay(150);
  await ctx.page.fill(selector, String(value)).catch(() => undefined);
  await ctx.page.press(selector, 'Enter').catch(() => undefined);
  await ctx.delay(1500);
  return { ok: true, typed: String(value) };
}

async function optionTexts(ctx) {
  return ctx.page.evaluate(
    (selector) => Array.from(document.querySelectorAll(selector)).map((el) => (el.textContent || "").trim()),
    OPTION_SEL,
  );
}

/** 开下拉 -> 按文案定位 -> 真点它。返回点中的文案，红的时候能看出选错了哪一项。 */
async function pickOption(ctx, triggerId, matcher) {
  const opened = await ctx.page
    .click(sel(triggerId), { timeout: 8000 })
    .then(() => true)
    .catch(() => false);
  if (!opened) return { ok: false, reason: 'trigger 不存在或点不动: ' + triggerId };
  await ctx.delay(500);
  const texts = await optionTexts(ctx);
  const index = texts.findIndex((text, at) => matcher(text, at));
  if (index < 0) {
    await ctx.page.keyboard.press('Escape').catch(() => undefined);
    return { ok: false, reason: '没有匹配的选项', texts };
  }
  const handles = await ctx.page.$$(OPTION_SEL);
  if (!handles[index]) {
    await ctx.page.keyboard.press('Escape').catch(() => undefined);
    return { ok: false, reason: '选项句柄缺失', index, texts };
  }
  await handles[index].click({ timeout: 8000 }).catch(() => undefined);
  await ctx.delay(1500);
  return { ok: true, picked: texts[index], index, texts };
}

/** 等文件出现（导出类断言靠它；固定 sleep 两边都不可靠）。 */
async function waitFile(ctx, file, tries) {
  for (let i = 0; i < (tries || 30); i += 1) {
    if (ctx.fs.existsSync(file)) return true;
    await ctx.delay(300);
  }
  return false;
}

export async function runSettingsClosedLoop(ctx) {
  const { page, tag, check, shot, delay } = ctx;
  const label = (name) => '[' + tag + '] ' + name;
  let stage = 'prepare';

  try {
    const settings0 = await readSettings(ctx);
    check('S', label('设置页 app.settings.get 可读（六组断言的前提）'), Boolean(settings0), { tag });
    if (!settings0) return;

    /* ============================================================ 组 1 术语表闭环 */
    stage = 'S1-glossary';
    const subOpened = await openTab(ctx, 'subtitle', 'settings-subtitle');
    const subIds = await ctx.probeTestIds(page, [
      'settings-glossary-count', 'settings-glossary-editor', 'settings-glossary-save',
      'settings-glossary-export', 'settings-subtitle-concurrency', 'settings-subtitle-cache-ttl',
      'settings-subtitle-cache-refresh', 'settings-subtitle-notes-refresh',
    ]);
    check('S', label('字幕 Tab 本组要用到的 testid 全部在位'),
      subOpened && subIds.missing.length === 0, { tag, subOpened, missing: subIds.missing });

    const countBefore = await ctx.readText(page, 'settings-glossary-count');
    const wantLine = 'API=接口';
    const glossaryText = wantLine + String.fromCharCode(10) + 'GPU=显卡';
    await page.fill(sel('settings-glossary-editor'), glossaryText).catch(() => undefined);
    await ctx.clickTestId(page, 'settings-glossary-save');
    await delay(2000);
    const countAfter = await ctx.readText(page, 'settings-glossary-count');
    const glossaryRead = await ctx.rpc(page, 'glossary.get');
    const glossaryEntries =
      glossaryRead && glossaryRead.ok && glossaryRead.value && Array.isArray(glossaryRead.value.entries)
        ? glossaryRead.value.entries
        : [];
    const glossaryHit = glossaryEntries.indexOf(wantLine) >= 0;
    check('S', label('术语表经 UI 写入后计数 > 0，且 glossary.get 回读命中 API=接口'),
      numOf(countAfter) !== null && numOf(countAfter) > 0 && glossaryHit,
      { tag, countBefore, countAfter, hit: glossaryHit, entries: glossaryEntries.slice(0, 6) });

    /* 导出走真按钮：它会调 glossary.export_csv 再 fs.reveal 打开目录。
       Explorer 会抢前台，所以点完立刻 bringToFront 把窗口收回来，否则后面的 fill 会打空。 */
    const csvPath = ctx.path.join(ctx.isolated.storage.media, 'glossary.csv');
    if (ctx.fs.existsSync(csvPath)) ctx.fs.rmSync(csvPath, { force: true });
    const exportClicked = await ctx.clickTestId(page, 'settings-glossary-export');
    const csvThere = await waitFile(ctx, csvPath, 40);
    await page.bringToFront().catch(() => undefined);
    await delay(500);
    const csvText = csvThere ? ctx.fs.readFileSync(csvPath, 'utf8') : null;
    const exportMessage = await ctx.readText(page, 'settings-subtitle-message');
    check('S', label('术语表导出按钮在隔离 media_root 写出真 CSV（含刚存的 API 行），界面同时给出导出提示'),
      exportClicked.ok && csvThere && Boolean(csvText) && csvText.indexOf('API') >= 0
        && Boolean(exportMessage) && exportMessage.length > 0,
      { tag, exportClicked, csv: ctx.rel(csvPath), head: csvText ? csvText.slice(0, 160) : null,
        exportMessage });

    /* ============================================================ 组 2 字幕并发 / 缓存 TTL */
    stage = 'S2-subtitle';
    const curConc = numOf(dig(settings0, 'subtitle.concurrency')) || 3;
    const nextConc = curConc === 5 ? 6 : 5;
    const curTtl = numOf(dig(settings0, 'subtitle.cache_ttl_days')) || 7;
    const nextTtl = curTtl === 11 ? 12 : 11;
    const typedConc = await commitNumber(ctx, 'settings-subtitle-concurrency', nextConc);
    const typedTtl = await commitNumber(ctx, 'settings-subtitle-cache-ttl', nextTtl);
    const afterSub = await readSettings(ctx);
    check('S', label('字幕并发数与缓存 TTL 经 UI 提交后 app.settings.get 回读到新值'),
      numOf(dig(afterSub, 'subtitle.concurrency')) === nextConc
        && numOf(dig(afterSub, 'subtitle.cache_ttl_days')) === nextTtl,
      { tag, typedConc, typedTtl,
        actual: { concurrency: dig(afterSub, 'subtitle.concurrency'), ttl: dig(afterSub, 'subtitle.cache_ttl_days') },
        expected: { nextConc, nextTtl } });

    const cacheStats = await ctx.rpc(page, 'subtitle.cache.stats');
    const notesStats = await ctx.rpc(page, 'summary.notes.stats');
    const cacheCardText = await page.evaluate((selector) => {
      const el = document.querySelector(selector);
      if (!el) return '';
      const card = el.closest('.styles__card');
      return card ? (card.textContent || '').replace(/[ ]+/g, ' ').trim().slice(0, 200) : '';
    }, sel('settings-subtitle-cache-refresh'));
    const notesCardText = await page.evaluate((selector) => {
      const el = document.querySelector(selector);
      if (!el) return '';
      const card = el.closest('.styles__card');
      return card ? (card.textContent || '').replace(/[ ]+/g, ' ').trim().slice(0, 200) : '';
    }, sel('settings-subtitle-notes-refresh'));
    check('S', label('字幕缓存与总结笔记统计拿到真实读数，并渲染进各自行的提示里'),
      Boolean(cacheStats && cacheStats.ok) && Boolean(notesStats && notesStats.ok)
        && cacheCardText.length > 0 && notesCardText.length > 0,
      { tag, cacheStats: cacheStats && cacheStats.ok ? cacheStats.value : cacheStats,
        notesStats: notesStats && notesStats.ok ? notesStats.value : notesStats,
        cacheCardText, notesCardText });

    /* ============================================================ 组 3 ASR 语种 + 计算精度 */
    stage = 'S3-asr';
    const modelOpened = await openTab(ctx, 'model', 'settings-model');
    const asrMounted = modelOpened ? await ctx.waitTestId(page, 'settings-asr', 45000) : false;
    check('S', label('模型 Tab 里 ASR 分区挂载'), modelOpened && asrMounted, { tag, modelOpened, asrMounted });

    await page.click(sel('settings-asr-language'), { timeout: 8000 }).catch(() => undefined);
    await delay(700);
    const languageTexts = await optionTexts(ctx);
    await page.keyboard.press('Escape').catch(() => undefined);
    await delay(400);
    check('S', label('ASR 语种下拉选项数 > 10（证明后端 {code,label} 对象数组被解析，不再只剩自动检测）'),
      languageTexts.length > 10,
      { tag, count: languageTexts.length, sample: languageTexts.slice(0, 8) });

    const curCompute = String(dig(settings0, 'transcribe.compute_type') || 'auto');
    const nextCompute = curCompute === 'int8' ? 'float32' : 'int8';
    const computeNeedle = nextCompute === 'int8' ? 'int8（' : 'float32';
    const computePick = await pickOption(ctx, 'settings-asr-compute', (text) => text.indexOf(computeNeedle) >= 0);
    const afterAsr = await readSettings(ctx);
    check('S', label('ASR 计算精度经 UI 改后回读到新值'),
      computePick.ok && String(dig(afterAsr, 'transcribe.compute_type')) === nextCompute,
      { tag, picked: computePick.picked, reason: computePick.reason,
        expected: nextCompute, actual: dig(afterAsr, 'transcribe.compute_type') });

    /* ============================================================ 组 4 LLM 哨兵密钥不被冲掉 */
    stage = 'S4-llm';
    const toolkitMounted = await ctx.waitTestId(page, 'llm-toolkit', 60000);
    check('S', label('模型 Tab 里服务商卡片挂载（llm-toolkit）'), toolkitMounted, { tag });

    let settingsNow = await readSettings(ctx);
    let providers = Array.isArray(dig(settingsNow, 'llm.providers')) ? dig(settingsNow, 'llm.providers') : [];
    if (providers.length === 0) {
      await ctx.clickTestId(page, 'llm-add-toggle');
      await delay(500);
      await ctx.clickTestId(page, 'llm-add-deepseek');
      await delay(3500);
      settingsNow = await readSettings(ctx);
      providers = Array.isArray(dig(settingsNow, 'llm.providers')) ? dig(settingsNow, 'llm.providers') : [];
    }
    const providerSlug = slugOf(dig(providers, '0.id') || dig(providers, '0.name'));
    check('S', label('至少有一张服务商卡，并拿到它的 slug 用于定位 testid'),
      providers.length > 0, { tag, providerSlug, count: providers.length });

    /*
     * 关键一步：新建服务商之后必须让「模型」这个 Tab 重挂一次。
     *
     * `LlmAdvancedSection` 有自己的 useAsyncData(app.settings.get)，它只在挂载时读一次；
     * SettingsPage 传给 toolkit 的 onProvidersChanged 只 reload 了页面自己那一份。
     * 不重挂的话，逐任务下拉的选项仍是空 providers 算出来的（只剩「跟随当前生效服务商」），
     * 下面那条 index > 0 的挑选会永远挑不到东西 —— 而这是测试自身的前提没搭好，
     * 不是产品缺陷。用户切走再切回来就是同一个动作，走的是产品自己的路径。
     */
    if (providers.length > 0) {
      await openTab(ctx, 'subtitle', 'settings-subtitle');
      await openTab(ctx, 'model', 'settings-model');
      await ctx.waitTestId(page, 'llm-toolkit', 60000);
      await delay(600);
    }

    /* 哨兵密钥：先经 UI 写进卡片并保存；后面所有 settings.put 都不许把它冲掉。 */
    const keyTestId = 'llm-api-key-' + providerSlug;
    const saveTestId = 'llm-provider-save-' + providerSlug;
    const keyInputSeen = await ctx.hasTestId(page, keyTestId);
    const saveBtnSeen = await ctx.hasTestId(page, saveTestId);
    if (keyInputSeen && saveBtnSeen) {
      await page.fill(sel(keyTestId), 'sk-sentinel-keep').catch(() => undefined);
      await ctx.clickTestId(page, saveTestId);
      await delay(3000);
    }
    const afterKey = await readSettings(ctx);
    const keyLanded = String(dig(afterKey, 'llm.providers.0.api_key') || '') === 'sk-sentinel-keep';
    check('S', label('服务商 api_key 经 UI 写成哨兵值后回读一致（后面用它验 providers 不被冲掉）'),
      keyInputSeen && saveBtnSeen && keyLanded,
      { tag, keyInputSeen, saveBtnSeen, keyLanded,
        got: String(dig(afterKey, 'llm.providers.0.api_key') || '').slice(0, 24) });

    await ctx.clickTestId(page, 'settings-llm-budget-toggle');
    await delay(700);
    const curMaxTokens = numOf(dig(settingsNow, 'llm.max_tokens')) || 32768;
    const nextMaxTokens = curMaxTokens === 40960 ? 45056 : 40960;
    const typedMaxTokens = await commitNumber(ctx, 'settings-llm-max-tokens', nextMaxTokens);

    /* 逐任务槽位：选项 0 是「跟随当前生效服务商」（值空串），所以要挑 index > 0 的真实条目。 */
    const curTask = String(dig(settingsNow, 'llm.tasks.summary') || '');
    const taskPick = await pickOption(ctx, 'settings-llm-task-summary', (text, index) => index > 0);
    const afterTask = await readSettings(ctx);
    const taskNow = String(dig(afterTask, 'llm.tasks.summary') || '');
    const taskModel = taskPick.picked ? String(taskPick.picked).split(' · ').pop() : '';
    check('S', label('逐任务槽位 llm.tasks.summary 经 UI 选中具体服务商/模型后落盘（值与选中项一致）'),
      taskPick.ok && taskNow.length > 0 && taskModel.length > 0 && taskNow.endsWith("/" + taskModel),
      { tag, picked: taskPick.picked, reason: taskPick.reason, curTask, taskNow, taskModel });

    const afterLlm = await readSettings(ctx);
    const maxTokensNow = numOf(dig(afterLlm, 'llm.max_tokens'));
    const keyAfterAll = String(dig(afterLlm, 'llm.providers.0.api_key') || '');
    check('S', label('LLM max_tokens 经 UI 改后回读到新值，且 providers[0].api_key 仍是哨兵（没被 settings.put 冲掉）'),
      maxTokensNow === nextMaxTokens && keyAfterAll === 'sk-sentinel-keep',
      { tag, typedMaxTokens, expected: nextMaxTokens, actual: maxTokensNow,
        keyAfterAll: keyAfterAll.slice(0, 24) });

    /* ============================================================ 组 5 下载 / 存储 / 关于 */
    stage = 'S5-download';
    const dlOpened = await openTab(ctx, 'download', 'settings-download');
    const dlMounted = dlOpened ? await ctx.waitTestId(page, 'settings-download-advanced', 45000) : false;
    check('S', label('下载 Tab 与高级分区挂载'), dlOpened && dlMounted, { tag, dlOpened, dlMounted });

    const backendsCardText = await page.evaluate((selector) => {
      const el = document.querySelector(selector);
      return el ? (el.textContent || '').replace(/[ ]+/g, ' ').trim().slice(0, 240) : null;
    }, sel('settings-download-backends'));
    const backendsRpc = await ctx.rpc(page, 'download.backends');
    check('S', label('download.backends 探测结果有读数，并渲染进「后端探测」卡片'),
      Boolean(backendsRpc && backendsRpc.ok) && Boolean(backendsCardText) && backendsCardText.length > 0,
      { tag, backendsRpc: backendsRpc && backendsRpc.ok ? backendsRpc.value : backendsRpc, backendsCardText });

    const curCodec = String(dig(settings0, 'download.codec') || 'h264');
    const nextCodec = curCodec === 'hevc' ? 'av1' : 'hevc';
    const codecNeedle = nextCodec === 'av1' ? 'AV1' : 'HEVC';
    const codecPick = await pickOption(ctx, 'settings-download-codec', (text) => text.indexOf(codecNeedle) >= 0);
    const curDlConc = numOf(dig(settings0, 'download.concurrency')) || 2;
    const nextDlConc = curDlConc === 3 ? 4 : 3;
    const typedDlConc = await commitNumber(ctx, 'settings-download-concurrency', nextDlConc);
    const afterDl = await readSettings(ctx);
    check('S', label('下载 codec 与并发数经 UI 改后回读到新值'),
      codecPick.ok && String(dig(afterDl, 'download.codec')) === nextCodec
        && numOf(dig(afterDl, 'download.concurrency')) === nextDlConc,
      { tag, picked: codecPick.picked, reason: codecPick.reason, typedDlConc,
        actual: { codec: dig(afterDl, 'download.codec'), concurrency: dig(afterDl, 'download.concurrency') },
        expected: { nextCodec, nextDlConc } });

    stage = 'S5-storage';
    const stOpened = await openTab(ctx, 'storage', 'settings-storage');
    const retMounted = stOpened ? await ctx.waitTestId(page, 'settings-storage-retention', 45000) : false;
    const curSubDays = numOf(dig(settings0, 'storage.retention.subtitle_days')) ?? 0;
    const nextSubDays = curSubDays === 30 ? 31 : 30;
    const typedSubDays = await commitNumber(ctx, 'settings-retention-subtitle_days', nextSubDays);
    const afterSt = await readSettings(ctx);
    check('S', label('存储保留天数 subtitle_days 经 UI 改后回读到新值'),
      stOpened && retMounted && typedSubDays.ok
        && numOf(dig(afterSt, 'storage.retention.subtitle_days')) === nextSubDays,
      { tag, retMounted, typedSubDays, expected: nextSubDays,
        actual: dig(afterSt, 'storage.retention.subtitle_days') });

    /* 组 6：同页两个 owner 正是这次被打回的原始缺陷，必须用「数量」钉住，不能靠肉眼。 */
    stage = 'S6-dedup';
    const dedup = await page.evaluate(() => {
      const picks = document.querySelectorAll('[data-testid^="settings-pick-"]');
      const reveals = document.querySelectorAll('[data-testid^="settings-reveal-"]');
      const retention = document.querySelector('[data-testid="settings-storage-retention"]');
      const inRetention = retention ? retention.querySelectorAll('[data-testid^="settings-pick-"]') : null;
      const retentionInputs = retention ? retention.querySelectorAll('input[type="number"]') : null;
      const retentionLabels = retention
        ? Array.from(retention.querySelectorAll('.styles__card-title')).map((el) => (el.textContent || '').trim())
        : [];
      return {
        picks: picks.length,
        reveals: reveals.length,
        pickKeys: Array.from(picks).map((el) => el.getAttribute('data-testid')),
        retentionPicks: inRetention ? inRetention.length : -1,
        retentionInputs: retentionInputs ? retentionInputs.length : -1,
        retentionLabels,
      };
    });
    /* 「打开目录」只在路径非空时渲染，所以期望数按真实配置里非空的路径算，不写死 5。 */
    const filledPaths = STORAGE_KEYS.filter((key) => String(dig(settings0, 'storage.' + key) || '').length > 0).length;
    check('S', label('五条存储路径只有一个 owner：settings-pick-* 恰 5 个，「打开目录」数等于非空路径数'),
      dedup.picks === 5 && dedup.reveals === filledPaths,
      { tag, picks: dedup.picks, reveals: dedup.reveals, filledPaths, pickKeys: dedup.pickKeys });
    check('S', label('保留天数区只渲染 5 个数字行、0 个路径按钮（不再重复渲染五条路径）'),
      dedup.retentionPicks === 0 && dedup.retentionInputs === 5,
      { tag, retentionPicks: dedup.retentionPicks, retentionInputs: dedup.retentionInputs,
        retentionLabels: dedup.retentionLabels });

    stage = 'S5-about';
    const abOpened = await openTab(ctx, 'about', 'about-section');
    const diagMounted = abOpened ? await ctx.waitTestId(page, 'settings-diagnostics', 45000) : false;
    const logTailSeen = diagMounted ? await ctx.waitTestId(page, 'settings-logs-tail', 45000) : false;
    const logTailText = logTailSeen ? await ctx.readText(page, 'settings-logs-tail') : null;
    const logTailRpc = await ctx.rpc(page, 'app.log_tail', { lines: 200 });
    const logRpcText = String(dig(logTailRpc && logTailRpc.value, 'text') || '');
    const logRows = numOf(dig(logTailRpc && logTailRpc.value, 'lines'));
    /**
     * 判据按后端真实读数分支，不写死「必须有日志」：
     *   - 后端 rows > 0 ⇒ 界面那段字必须能在后端读数里搜到（占位文案永远搜不到，
     *     所以这条有牙；只断言「有文字」的话占位也过，等于没牙）；
     *   - 后端 rows == 0 ⇒ 界面只显示占位，这时再要求「真日志」等于逼产品编日志。
     */
    const logShown = logTailText !== null && logTailText.length > 0;
    const logProbe = logRpcText.replace(/\s+/g, ' ').trim().slice(0, 40);
    const logIsReal = logProbe.length > 0 && Boolean(logTailText) && logTailText.indexOf(logProbe) >= 0;
    const logTailOk = Boolean(logTailRpc && logTailRpc.ok)
      && ((logRows !== null && logRows > 0) ? logIsReal : logShown);
    check('S', label('关于 Tab 的日志尾巴与 app.log_tail 一致（有行时界面文本必须来自后端真日志）'),
      diagMounted && logTailSeen && logTailOk,
      { tag, diagMounted, logTailSeen, logRows, rpcChars: logRpcText.length,
        logProbe, logIsReal, uiText: logTailText });

    const diagDir = ctx.path.join(ctx.isolated.storage.media, 'diagnostics');
    const zipsOf = (dir) => (ctx.fs.existsSync(dir)
      ? ctx.fs.readdirSync(dir).filter((name) => name.endsWith('.zip'))
      : []);
    const beforeZips = zipsOf(diagDir);
    const diagClicked = await ctx.clickTestId(page, 'settings-diagnostics-export');
    const zipAppeared = await (async () => {
      for (let i = 0; i < 60; i += 1) {
        if (zipsOf(diagDir).length > beforeZips.length) return true;
        await delay(300);
      }
      return false;
    })();
    const afterZips = zipsOf(diagDir);
    const newZips = afterZips.filter((name) => beforeZips.indexOf(name) < 0);
    const newZipPath = newZips.length > 0 ? ctx.path.join(diagDir, newZips[newZips.length - 1]) : '';
    const diagBytes = newZipPath ? ctx.fs.statSync(newZipPath).size : 0;
    const diagMessage = await ctx.readText(page, 'settings-diagnostics-message');
    check('S', label('导出诊断包按钮在隔离 media_root/diagnostics 下写出非空 zip，界面同时给出导出提示'),
      diagClicked.ok && zipAppeared && diagBytes > 0
        && Boolean(diagMessage) && diagMessage.length > 0,
      { tag, diagClicked, zip: newZipPath ? ctx.rel(newZipPath) : null, diagBytes,
        before: beforeZips.length, after: afterZips.length, diagMessage });

    /* ============================================================ 截图（4 页 + 覆盖弹窗） */
    stage = 'shots';
    const shots = {};
    await openTab(ctx, 'styles', 'settings-styles-section');
    await ctx.waitTestId(page, 'sub-style-form', 120000);
    await delay(600);
    shots.styles = await shot(page, 'parity-b4-settings-styles-page-' + tag + '.png');

    await openTab(ctx, 'subtitle', 'settings-subtitle');
    await delay(600);
    shots.subtitle = await shot(page, 'parity-b4-settings-subtitle-' + tag + '.png');

    await openTab(ctx, 'model', 'settings-model');
    await ctx.waitTestId(page, 'settings-asr', 45000);
    await delay(600);
    shots.model = await shot(page, 'parity-b4-settings-model-' + tag + '.png');

    await openTab(ctx, 'about', 'about-section');
    await delay(600);
    shots.about = await shot(page, 'parity-b4-settings-about-' + tag + '.png');

    /* 项目级样式覆盖弹窗：需要真实 project_id，走与 N 组同一条建项目路径。 */
    await ctx.gotoHash(page, '#/workbench');
    await ctx.waitTestId(page, 'wb-workbench', 120000);
    const lib = await ctx.gotoStage(page, 'library', 'library-page');
    if (lib) {
      if (await ctx.hasTestId(page, 'library-import-demo')) {
        await ctx.clickTestId(page, 'library-import-demo');
      }
      if (await ctx.waitTestId(page, 'library-set-active', 20000)) {
        await ctx.clickTestId(page, 'library-set-active');
        await delay(600);
      }
    }
    const subStage = lib ? await ctx.gotoStage(page, 'subtitle', 'subtitle-page') : false;
    const overrideBtnSeen = subStage ? await ctx.waitTestId(page, 'subtitle-style-override-open', 20000) : false;
    const dialogOpened = overrideBtnSeen ? await ctx.clickTestId(page, 'subtitle-style-override-open') : { ok: false };
    const dialogSeen = dialogOpened.ok ? await ctx.waitTestId(page, 'subtitle-style-override-dialog', 45000) : false;
    if (dialogSeen) {
      await ctx.waitTestId(page, 'sub-style-form', 120000);
      await delay(700);
      shots.override = await shot(page, 'parity-b4-settings-subtitle-override-' + tag + '.png');
      await page.keyboard.press('Escape').catch(() => undefined);
    }
    check('S', label('四页 + 项目级样式覆盖弹窗都截到图，且尺寸等于本视口'),
      Boolean(shots.styles && shots.subtitle && shots.model && shots.about)
        && shots.styles.width === ctx.viewport.width && shots.styles.height === ctx.viewport.height
        && Boolean(shots.override),
      { tag, shots: Object.fromEntries(Object.entries(shots).map(([k, v]) => [k, v && v.file])) });

  } catch (error) {
    check('S', label('设置页闭环在 ' + stage + ' 阶段抛出异常（该阶段之后的断言全部未执行）'), false, {
      tag,
      stage,
      error: String(error && error.message ? error.message : error),
    });
  }
}

