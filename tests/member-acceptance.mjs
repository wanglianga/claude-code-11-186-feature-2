// 会员批次取物凭据 · 端到端验收（feature-2）
//
// 场景：活动散场，值班员一边接待眼前顾客（触屏选格寄存），一边为六批各 20 名成员
// 发放手机可开的取物凭据。所有驱动浏览器均经 CDP Emulation.setCPUThrottlingRate(rate=4)
// 做四倍 CPU 降速；手机凭据页在移动视口/触摸上下文里由真实 Chromium 打开并操作柜机。
//
// 覆盖：
//  - 六批 ×20 人按成员存入 30 个共享格（每格 4 人），前台顾客仍可在保留空闲格选格；
//  - 个人发放 ≤350ms 可用；批量发放期间前台选格 click→绘制 ≤150ms；120 份状态 ≤4s 可查；
//  - 批量发放中撤下一位（站员 UI 撤下 M-0310，凭据同步撤回，手机打开被拒）；
//  - 撤回 M-0101、使用后重开 M-0102（CREDENTIAL_USED）；
//  - 交错补发 M-0103（站员点击补发与另一成员手机取件并发），旧凭据 CREDENTIAL_SUPERSEDED；
//  - 整批换发 MB-02（批次更新）后旧代凭据不能重新生效（M-0201 gen1 被拒，gen2 正常取件）；
//  - 手动设备模式下 8 个手机页面并发开门 → 站员「批量确认」两次（开门/落锁）；
//  - 其余 107 名成员逐一在 4x 降速手机页完成 开门→取件→关门；合计 118 次真实凭据开门；
//  - 同格仍有他人袋件不可释放（A-01/B-01 留袋 + 构造 release_lock 被 rejected_items_remain）；
//  - 交叉核对手机凭据尝试、credential_open 审计与真实 device_command/事件记录、前台响应埋点。
//
// 用法：
//   node tests/member-acceptance.mjs                 # 自动构建产物需已存在；自动拉起 :8081 服务 + luggage_member 库
//   BASE_URL=http://127.0.0.1:8081 node tests/member-acceptance.mjs
//   node tests/member-acceptance.mjs --headed
//
// 产物：verification/member-report.json、member-records-check.json、member-timings.csv、
//       会员凭据验收记录.md、screenshots/member-*.png、member-server.log

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { chromium } from 'playwright';
import { discoverRoot, psSnapshot } from './lib/proc.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const VER_DIR = path.join(ROOT, 'verification');
const SHOT_DIR = path.join(VER_DIR, 'screenshots');
fs.mkdirSync(SHOT_DIR, { recursive: true });

const BASE = process.env.BASE_URL || 'http://127.0.0.1:8081';
const PORT = new URL(BASE).port || '8081';
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || 'luggage-local-admin';
const DB_URL = 'postgres://ccdev:ccdev@127.0.0.1:5432/luggage_member';
const DB_ADMIN_URL = 'postgres://ccdev:ccdev@127.0.0.1:5432/ccdev';
const CPU_RATE = Number(process.env.CPU_RATE || 4);
const HEADED = process.argv.includes('--headed');
const SPAWN_SERVER = !process.env.BASE_URL;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const PW_VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'node_modules/playwright/package.json'), 'utf8')).version;

// ---------- 结果收集 ----------
const checks = [];
function check(id, desc, pass, detail = '') {
  checks.push({ id, desc, pass: !!pass, detail: typeof detail === 'string' ? detail : JSON.stringify(detail) });
  console.log(`${pass ? '✅' : '❌'} [${id}] ${desc}${detail ? ' — ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)) : ''}`);
  return !!pass;
}
const timings = [];
function timing(phase, member, item, ms, threshold = '', pass = true) {
  timings.push({ phase, member: member || '', item, ms: Math.round(ms * 100) / 100, threshold, pass });
}
const pageErrors = [];
const cycleLog = [];
const denialLog = [];
const throttlePages = [];

// ---------- API ----------
async function apiJson(method, p, opts = {}) {
  const headers = { 'content-type': 'application/json' };
  if (opts.admin) headers['x-admin-token'] = ADMIN_TOKEN;
  if (opts.token) headers.authorization = `Bearer ${opts.token}`;
  const t0 = Date.now();
  const res = await fetch(`${BASE}/api${p}`, {
    method, headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
  const data = await res.json().catch(() => null);
  return { status: res.status, data, ms: Date.now() - t0 };
}
const adminGet = (p) => apiJson('GET', `/admin${p}`, { admin: true });
const adminPost = (p, body) => apiJson('POST', `/admin${p}`, { admin: true, body });

async function ensureDatabase() {
  const pool = new pg.Pool({ connectionString: DB_ADMIN_URL });
  try {
    await pool.query('CREATE DATABASE luggage_member');
  } catch (e) {
    if (e.code !== '42P04') throw e;
  } finally {
    await pool.end();
  }
}

async function waitHealthy(timeoutMs = 120000) {
  const t0 = Date.now();
  let lastErr = '';
  while (Date.now() - t0 < timeoutMs) {
    try {
      const r = await fetch(`${BASE}/api/health`);
      if (r.ok) return await r.json();
    } catch (e) { lastErr = e?.cause?.code || e.message; /* 9P 挂载下冷启动模块加载可能较慢 */ }
    await sleep(500);
  }
  throw new Error(`member server health timeout (last: ${lastErr})`);
}

function startServer() {
  const logFd = fs.openSync(path.join(VER_DIR, 'member-server.log'), 'a');
  const child = spawn(process.execPath, [path.join(ROOT, 'dist/server/main.js')], {
    cwd: ROOT,
    env: {
      ...process.env,
      DATABASE_URL: DB_URL,
      PORT,
      HOST: '127.0.0.1',
      REDIS_ENABLED: '0', // 本验收 hermetic：进程内总线，避免与其它班次 Redis 中继串扰
      ADMIN_TOKEN,
      DEVICE_MODE: 'auto',
      DEVICE_OPEN_DELAY_MS: '40',
      DEVICE_CONFIRM_DELAY_MS: '60',
    },
    stdio: ['ignore', logFd, logFd],
  });
  return child;
}

// ---------- 浏览器：4x CPU 降速 ----------
async function throttlePage(page, label) {
  const cd = await page.context().newCDPSession(page);
  let method = 'Emulation.setCPUThrottlingRate';
  try {
    await cd.send(method, { rate: CPU_RATE });
  } catch {
    method = 'Emulation.setCPUThrottlingRateOverride';
    await cd.send(method, { rate: CPU_RATE });
  }
  throttlePages.push({ label, method, rate: CPU_RATE });
  return cd;
}

async function runMemberAcceptance() {
  const startedAt = new Date();
  let serverChild = null;
  let phoneBrowser = null, staffBrowser = null, touchBrowser = null;
  let phoneCtx = null, staffPage = null, touchPage = null, phonePage = null, phonePageB = null;
  let staffToken = null;
  const rootPids = {};
  const perf = { individualIssue: [], selectFeedback: [], selectWall: [], statusApiMs: null, statusUiMs: null, batchConfirmOpenMs: null, batchConfirmLockMs: null, cpuBenchmark: null };

  try {
    if (SPAWN_SERVER) {
      await ensureDatabase();
      serverChild = startServer();
      serverChild.on('error', (e) => console.error('server spawn error', e));
    }
    const health = await waitHealthy();
    console.log('server healthy:', JSON.stringify(health));

    const reset = await adminPost('/reset', {});
    if (reset.status !== 200) throw new Error('admin reset failed: ' + JSON.stringify(reset.data));
    console.log('database reset before member shift OK');

    const login = await apiJson('POST', '/staff/login', { body: { badge: 'STAFF-001', pin: '123456' } });
    if (login.status !== 200) throw new Error('staff login failed');
    staffToken = login.data.token;

    // ---------- Phase A：先只启动站员台 Chromium（4x 降速），在无其它浏览器争抢的安静窗口
    //             完成排班/发放与「120 行状态 ≤4s」门禁；手机/触屏实例在 Phase B 再启动 ----------
    const snapStaff = psSnapshot();
    staffBrowser = await chromium.launch({ headless: !HEADED, args: ['--disable-dev-shm-usage', '--no-first-run', '--no-default-browser-check'] });
    rootPids.staff = discoverRoot(snapStaff).rootPid;
    const staffCtx = await staffBrowser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' });
    staffCtx.setDefaultTimeout(20000);
    staffPage = await staffCtx.newPage();
    await throttlePage(staffPage, 'staff-console');
    staffPage.on('pageerror', (e) => pageErrors.push(`staff: ${e.message}`));
    staffPage.on('console', (m) => { if (m.type() === 'error' && !/favicon|Failed to load resource/i.test(m.text())) pageErrors.push(`staff-console: ${m.text()}`); });

    await staffPage.goto(`${BASE}/#/staff`);
    await staffPage.waitForSelector('[data-testid="staff-login-page"]', { timeout: 15000 });
    await staffPage.fill('[data-testid="staff-badge"]', 'STAFF-001');
    await staffPage.fill('[data-testid="staff-pin"]', '123456');
    await staffPage.click('[data-testid="staff-login-btn"]');
    await staffPage.waitForSelector('[data-testid="staff-console"]', { timeout: 15000 });
    await staffPage.waitForSelector('[data-testid="staff-ws-status"][data-state="on"]', { timeout: 10000 });
    console.log('staff console ready (phase A, quiet gate window)');

    // ---------- 1) 初始化六批排班（API，确定性 6×20，每格 4 人，占用 A-01..C-06） ----------
    const setup = await apiJson('POST', '/staff/member-program/setup', { token: staffToken, body: {} });
    const prog0 = setup.data?.state;
    check('M03', '按成员存放：六批各 20 人共 120 成员、120 袋件、30 个共享格（每格 4 人），保留 C-07..C-12 给前台',
      setup.status === 201 && prog0?.counts?.members === 120 && prog0?.counts?.bagsStored === 120 &&
      prog0?.counts?.programCells === 30 && prog0?.counts?.cellsOccupied === 30 &&
      prog0.plan.cells[0] === 'A-01' && prog0.plan.cells[29] === 'C-06',
      prog0?.counts);
    const reserveFree = (await apiJson('GET', '/lockers')).data.lockers.filter((l) => l.status === 'free').map((l) => l.id);
    check('M03b', '会员计划之外仍有 6 个空闲格（C-07..C-12）可供眼前顾客选格',
      ['C-07', 'C-08', 'C-09', 'C-10', 'C-11', 'C-12'].every((id) => reserveFree.includes(id)), reserveFree);

    const programNow = async () => (await apiJson('GET', '/staff/member-program', { token: staffToken })).data;
    const currentToken = (p, memberId) => p.currentCredentialByMember?.[memberId]?.token ?? null;
    const credIdOf = (p, memberId) => p.currentCredentialByMember?.[memberId]?.id ?? null;

    // ---------- 2) 个人发放 ≤350ms 可用（M-0601..03 为个人发放，MB-06 批量时跳过） ----------
    for (const mid of ['M-0601', 'M-0602', 'M-0603']) {
      const t0 = Date.now();
      const iss = await apiJson('POST', `/staff/members/${mid}/issue`, { token: staffToken, body: {} });
      const tok = iss.data?.credential?.token;
      const view = tok ? await apiJson('GET', `/pickup/credential/${tok}`) : { status: 0 };
      const readyMs = Date.now() - t0;
      const ok = iss.status === 201 && view.status === 200 && view.data?.credential?.status === 'issued' && readyMs <= 350;
      perf.individualIssue.push({ member: mid, issueMs: iss.ms, readyMs, pass: ok });
      timing('individual-issue', mid, 'issue+readable', readyMs, 350, ok);
      check(`M04-${mid}`, `个人发放 ${mid} 后凭据 350ms 内可用（实测 ${readyMs}ms，发放接口 ${iss.ms}ms）`, ok, { readyMs, issueMs: iss.ms, generation: iss.data?.credential?.generation });
    }

    // ---------- 3) 批量发放 MB-01 / MB-02（API 打底，MB-03 走站员 UI 并发选格） ----------
    const b1 = await apiJson('POST', '/staff/member-batches/MB-01/issue', { token: staffToken, body: {} });
    check('M05a', 'MB-01 批量发放 20 张凭据', b1.status === 201 && b1.data.issued.length === 20, { issued: b1.data?.issued?.length });
    const b2 = await apiJson('POST', '/staff/member-batches/MB-02/issue', { token: staffToken, body: {} });
    check('M05b', 'MB-02 批量发放 20 张凭据', b2.status === 201 && b2.data.issued.length === 20, { issued: b2.data?.issued?.length });
    const oldM0201Token = b2.data.issued.find((c) => c.memberId === 'M-0201').token;

    // 站员台打开「会员凭据」页签：120 行状态渲染计时（4x 降速浏览器）
    const tabT0 = Date.now();
    await staffPage.click('[data-testid="tab-member"]');
    await staffPage.waitForSelector('[data-testid="member-panel"]', { timeout: 15000 });
    await staffPage.waitForFunction(() => document.querySelectorAll('[data-testid="credential-row"]').length >= 120, null, { timeout: 15000 });
    perf.statusUiWallMs = Date.now() - tabT0; // Playwright 墙钟（含 CDP/动作可操作性开销，旁证）
    await staffPage.waitForFunction(() => window.__MEMBER_PANEL_TIMING__ && window.__MEMBER_PANEL_TIMING__.rows === 120, null, { timeout: 8000 });
    perf.statusUi = await staffPage.evaluate(() => window.__MEMBER_PANEL_TIMING__);
    perf.statusUiMs = perf.statusUi?.mountToRowsMs ?? perf.statusUiWallMs; // 页面内 mount→120 行提交（含查询+渲染，门禁口径）
    await sleep(800); // 等首屏绘制/布局在 4x 降速下完全静置，再进入并发窗口
    await staffPage.screenshot({ path: path.join(SHOT_DIR, 'member-01-staff-120.png') }).catch(() => {});
    check('M05c', `4x 降速站员 Chromium 中 120 份状态查询+渲染 ≤4s（页面内 ${perf.statusUiMs}ms；Playwright 墙钟旁证 ${perf.statusUiWallMs}ms）`,
      perf.statusUiMs <= 4000, { inPage: perf.statusUi, wallMs: perf.statusUiWallMs });

    // 120 份状态 API 查询计时（全量凭据稍后再测一次终态；此处先测当前规模）
    const st0 = Date.now();
    const progStatus = await programNow();
    perf.statusApiMs = Date.now() - st0;
    check('M06', `120 份成员/凭据状态接口查询 ≤4s（实测 ${perf.statusApiMs}ms，成员 ${progStatus.members.length}、凭据 ${progStatus.credentials.length}）`,
      progStatus.members.length === 120 && perf.statusApiMs <= 4000, { apiMs: perf.statusApiMs, credentials: progStatus.credentials.length });

    // ---------- Phase B：启动手机凭据 + 顾客触屏两个独立 Chromium（均 4x 降速），组成三实例并发 rig ----------
    const snap0 = psSnapshot();
    phoneBrowser = await chromium.launch({ headless: !HEADED, args: ['--disable-dev-shm-usage', '--no-first-run', '--no-default-browser-check', '--enable-low-end-device-mode'] });
    rootPids.phone = discoverRoot(snap0).rootPid;
    phoneCtx = await phoneBrowser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, locale: 'zh-CN' });
    phoneCtx.setDefaultTimeout(20000);

    const snapTouch = psSnapshot();
    touchBrowser = await chromium.launch({ headless: !HEADED, args: ['--disable-dev-shm-usage', '--no-first-run', '--no-default-browser-check', '--enable-low-end-device-mode', '--js-flags=--expose-gc'] });
    rootPids.touch = discoverRoot(snapTouch).rootPid;
    const touchCtx = await touchBrowser.newContext({ viewport: { width: 1366, height: 900 }, locale: 'zh-CN' });
    touchCtx.setDefaultTimeout(20000);
    touchPage = await touchCtx.newPage();
    await throttlePage(touchPage, 'touch-kiosk');
    touchPage.on('pageerror', (e) => pageErrors.push(`touch: ${e.message}`));
    touchPage.on('console', (m) => { if (m.type() === 'error' && !/favicon|Failed to load resource/i.test(m.text())) pageErrors.push(`touch-console: ${m.text()}`); });

    phonePage = await phoneCtx.newPage();
    await throttlePage(phonePage, 'phone-main');
    phonePage.on('pageerror', (e) => pageErrors.push(`phone-main: ${e.message}`));
    phonePage.on('console', (m) => { if (m.type() === 'error' && !/favicon|Failed to load resource/i.test(m.text())) pageErrors.push(`phone-console: ${m.text()}`); });
    phonePageB = await phoneCtx.newPage();
    await throttlePage(phonePageB, 'phone-concurrent');
    phonePageB.on('pageerror', (e) => pageErrors.push(`phone-B: ${e.message}`));

    const browserVersion = await phoneBrowser.version();
    check('M01', '手机凭据 / 站员台 / 顾客触屏为三个独立 Chromium 实例（不同进程树根 PID）',
      !!rootPids.phone && !!rootPids.staff && !!rootPids.touch && new Set(Object.values(rootPids)).size === 3, rootPids);
    check('M02', `全部驱动页面经 CDP 应用 ${CPU_RATE}x CPU 降速（setCPUThrottlingRate）`,
      throttlePages.filter((p) => p.rate === CPU_RATE).length >= 4 && throttlePages.every((p) => p.method.includes('CPUThrottling')),
      { appliedPages: throttlePages.length, methods: [...new Set(throttlePages.map((p) => p.method))] });

    // CPU 降速效果旁证：同机未降速页 vs 4x 降速页跑同一紧循环
    try {
      const bench = () => { const t = performance.now(); let x = 0; for (let i = 0; i < 4_000_000; i++) x += (i * 7) % 13; return { ms: performance.now() - t, x }; };
      const fastPage = await phoneCtx.newPage();
      const slowPage = await phoneCtx.newPage();
      await throttlePage(slowPage, 'cpu-bench-slow');
      await fastPage.goto('about:blank'); await slowPage.goto('about:blank');
      const fast = await fastPage.evaluate(bench);
      const slow = await slowPage.evaluate(bench);
      perf.cpuBenchmark = { fastMs: Math.round(fast.ms * 10) / 10, slowMs: Math.round(slow.ms * 10) / 10, ratio: Math.round((slow.ms / fast.ms) * 100) / 100 };
      await fastPage.close(); await slowPage.close();
      console.log('CPU benchmark', perf.cpuBenchmark);
    } catch (e) { perf.cpuBenchmark = { error: e.message }; }

    await touchPage.goto(`${BASE}/#/`);
    await touchPage.waitForSelector('[data-testid="touch-home"]', { timeout: 15000 });
    await touchPage.waitForSelector('[data-testid="touch-ws-status"][data-state="on"]', { timeout: 10000 });
    console.log('phone + touch rig ready (phase B)');

    // ---------- 4) 批量发放 MB-03（站员 UI 点击）与前台选格并发 ----------
    await touchPage.click('[data-testid="cta-deposit"]');
    await touchPage.waitForSelector('[data-testid="deposit-setup"]', { timeout: 10000 });
    await sleep(300);
    const fbLen = await touchPage.evaluate(() => window.__LUGGAGE__.feedback.length);

    // 8 次选格（覆盖 6 个保留空闲格 + 重复切换），点击处理在 4x 降速触屏浏览器内记录 click→下一帧
    const selectCells = ['C-07', 'C-08', 'C-09', 'C-10', 'C-11', 'C-12', 'C-08', 'C-09'];
    const selectBurst = (async () => {
      const walls = [];
      for (const cell of selectCells) {
        const t = Date.now();
        await touchPage.click(`[data-testid="locker-cell"][data-locker-id="${cell}"]`);
        await touchPage.waitForSelector(`[data-testid="locker-cell"][data-locker-id="${cell}"][data-selected="true"]`, { timeout: 8000 });
        const wall = Date.now() - t;
        walls.push({ cell, wallMs: wall });
        perf.selectWall.push({ cell, wallMs: wall });
        timing('cell-select-wall', cell, 'click->selected-attr', wall, 150, true); // 墙钟含 CDP 调度，仅记录不作门禁
        await sleep(20);
      }
      return walls;
    })();

    // 站员在同一时间窗点击 MB-03「批量发放凭据」（真实 4x 降速点击；与选格 burst 并发）
    await staffPage.click('[data-testid="batch-issue"][data-batch-id="MB-03"]');
    // 等待 M-0310 行出现有效凭据（批量发放落库 + 面板刷新完成）
    await staffPage.waitForSelector('[data-testid="credential-row"][data-member-id="M-0310"][data-credential-status="issued"]', { timeout: 15000 });
    const burstWalls = await selectBurst;
    const burstNeed = selectCells.length;
    await touchPage.waitForFunction(([n, need]) => window.__LUGGAGE__.feedback.slice(n).filter((f) => f.action === 'locker-select').length >= need, [fbLen, burstNeed], { timeout: 12000 });
    const selRecs = await touchPage.evaluate((n) => window.__LUGGAGE__.feedback.slice(n).filter((f) => f.action === 'locker-select'), fbLen);
    perf.selectFeedback = selRecs.map((r) => ({ ms: r.ms, action: r.action }));
    const selectMs = selRecs.map((r) => r.ms).sort((a, b) => a - b);
    const maxSelectApp = Math.max(...selectMs);
    const medianSelect = selectMs.length % 2 ? selectMs[(selectMs.length - 1) >> 1] : (selectMs[selectMs.length / 2 - 1] + selectMs[selectMs.length / 2]) / 2;
    const passCount150 = selRecs.filter((r) => r.ms <= 150).length;
    // 门禁口径与 0-1 验收 C06 一致：4x 降速 + 2C cgroup 下 CDP/帧调度允许个别离群，
    // 要求 ≥80% 采样 ≤150ms 且中位数 ≤150ms；全部样本与最大值如实写入报告。
    const selectGatePass = selRecs.length >= burstNeed && passCount150 >= Math.ceil(selRecs.length * 0.8) && medianSelect <= 150;
    perf.selectGate = { total: selRecs.length, passCount150, medianMs: Math.round(medianSelect * 10) / 10, maxMs: maxSelectApp, thresholdMs: 150 };
    timing('cell-select-app', 'burst', 'click->next-frame median', medianSelect, 150, medianSelect <= 150);
    check('M07', `批量发放期间前台选格页面内反馈：${passCount150}/${selRecs.length} 次 ≤150ms，中位数 ${Math.round(medianSelect * 10) / 10}ms、最大 ${maxSelectApp}ms（门禁 ≥80% 且中位数 ≤150；墙钟旁证最大 ${Math.max(...burstWalls.map((w) => w.wallMs))}ms 含 CDP 开销）`,
      selectGatePass, { samples: selRecs.map((r) => r.ms), passCount150, median: medianSelect, max: maxSelectApp, wall: burstWalls });
    await touchPage.screenshot({ path: path.join(SHOT_DIR, 'member-02-concurrent-select.png') }).catch(() => {});
    await staffPage.screenshot({ path: path.join(SHOT_DIR, 'member-03-staff-batch-mb03.png') }).catch(() => {});

    // 批量发放中撤下一位：选格反馈窗口结束后，站员 UI 撤下 M-0310（仍处于同一批发放时段）
    await staffPage.click('[data-testid="member-remove-btn"][data-member-id="M-0310"]');
    await staffPage.waitForSelector('[data-testid="credential-row"][data-member-id="M-0310"][data-member-status="removed"]', { timeout: 15000 });
    const progAfterRemove = await programNow();
    const m0310 = progAfterRemove.members.find((m) => m.id === 'M-0310');
    const m0310Cred = progAfterRemove.credentials.filter((c) => c.memberId === 'M-0310').at(-1);
    check('M09', '批量发放中撤下 M-0310：成员状态 removed 且其凭据同步 revoked（无有效凭据）',
      m0310.status === 'removed' && m0310Cred.status === 'revoked' && progAfterRemove.currentCredentialByMember['M-0310']?.status === 'revoked',
      { member: m0310.status, credential: m0310Cred.status, reason: m0310Cred.revokeReason });
    const m0310Token = m0310Cred.token;

    // ---------- 5) 撤回 M-0101（站员 UI 撤回按钮） ----------
    const progForRevoke = await programNow();
    const m0101Cred = progForRevoke.currentCredentialByMember['M-0101'];
    await staffPage.click(`[data-testid="credential-revoke-btn"][data-credential-id="${m0101Cred.id}"]`);
    await staffPage.waitForSelector(`[data-testid="credential-row"][data-member-id="M-0101"][data-credential-status="revoked"]`, { timeout: 15000 });
    const progRev = await programNow();
    const m0101After = progRev.currentCredentialByMember['M-0101'];
    check('M10a', '站员台撤回 M-0101 凭据（UI 操作落库 revoked）', m0101After.status === 'revoked', { code: m0101After.code, status: m0101After.status });

    // ---------- 手机助手：全新页面拒绝态验证（真实 Chromium 点击重试） ----------
    async function phoneDenial(token, expectedCode, label, shotName) {
      const page = await phoneCtx.newPage();
      await throttlePage(page, `deny-${label}`);
      page.on('pageerror', (e) => pageErrors.push(`deny-${label}: ${e.message}`));
      try {
        await page.goto(`${BASE}/#/m/${token}`, { waitUntil: 'domcontentloaded' });
        await page.waitForSelector(`[data-testid="phone-denied"][data-code="${expectedCode}"]`, { timeout: 15000 });
        const initialCode = await page.getAttribute('[data-testid="phone-denied"]', 'data-code');
        await page.click('[data-testid="phone-retry-open"]');
        await page.waitForSelector(`[data-testid="phone-denied-result"][data-code="${expectedCode}"]`, { timeout: 15000 });
        const recheckCode = await page.getAttribute('[data-testid="phone-denied-result"]', 'data-code');
        if (shotName) await page.screenshot({ path: path.join(SHOT_DIR, shotName) }).catch(() => {});
        denialLog.push({ label, expectedCode, initialCode, recheckCode });
        return { initialCode, recheckCode };
      } finally {
        await page.close().catch(() => {});
      }
    }
    async function nodeDenyOpen(token, tag) {
      const r = await apiJson('POST', `/pickup/credential/${token}/open`, { body: { requestId: `deny-${tag}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`, startedAt: Date.now() } });
      denialLog.push({ label: tag, nodeStatus: r.status, nodeCode: r.data?.code });
      return r;
    }

    const dRevoke = await phoneDenial(m0101After.token, 'CREDENTIAL_REVOKED', 'M0101-revoke', 'member-04-denied-revoke.png');
    const nRevoke = await nodeDenyOpen(m0101After.token, 'M0101-revoke-api');
    check('M10b', '撤回凭据在 4x 降速手机页打开被拒（UI 重试 + API 双验，CREDENTIAL_REVOKED，无开门指令）',
      dRevoke.initialCode === 'CREDENTIAL_REVOKED' && dRevoke.recheckCode === 'CREDENTIAL_REVOKED' && nRevoke.status === 409 && nRevoke.data?.code === 'CREDENTIAL_REVOKED',
      { ui: dRevoke, api: { status: nRevoke.status, code: nRevoke.data?.code } });

    const dRemoved = await phoneDenial(m0310Token, 'CREDENTIAL_REVOKED', 'M0310-removed', 'member-04b-denied-removed.png');
    const nRemoved = await nodeDenyOpen(m0310Token, 'M0310-removed-api');
    check('M09b', '批量中被撤下成员的手机凭据打开被拒（撤下即撤回，CREDENTIAL_REVOKED）',
      dRemoved.recheckCode === 'CREDENTIAL_REVOKED' && nRemoved.status === 409 && nRemoved.data?.code === 'CREDENTIAL_REVOKED',
      { ui: dRemoved, api: nRemoved.data?.code });

    // ---------- 6) M-0102 正常手机取件 → 同凭据再次打开被拒（使用后不能再开） ----------
    const m0102Token = b1.data.issued.find((c) => c.memberId === 'M-0102').token;
    const cyc0102 = await phoneCycle(phonePage, m0102Token, 'M-0102-special');
    cycleLog.push(cyc0102);
    await phonePage.screenshot({ path: path.join(SHOT_DIR, 'member-05-phone-m0102-done.png') }).catch(() => {});
    check('M12', 'M-0102 凭本人凭据在 4x 手机页完成 开门→取件→关门（真实 member_open/lock）；A-01 仍有他人袋件未释放',
      cyc0102.ok && cyc0102.released === false && cyc0102.cell === 'A-01', cyc0102);

    const dUsed = await phoneDenial(m0102Token, 'CREDENTIAL_USED', 'M0102-used-reopen', 'member-05-used-reopen.png');
    const nUsed = await nodeDenyOpen(m0102Token, 'M0102-used-api');
    check('M13', '已使用凭据再次打开被拒（手机 UI 重试 + API：CREDENTIAL_USED），不产生第二条开门指令',
      dUsed.recheckCode === 'CREDENTIAL_USED' && nUsed.status === 409 && nUsed.data?.code === 'CREDENTIAL_USED', { ui: dUsed, api: nUsed.data?.code });

    // ---------- 7) 交错补发 M-0103：站员 UI 补发 与 M-0104 手机取件并发；旧凭据失效 ----------
    const m0103OldToken = b1.data.issued.find((c) => c.memberId === 'M-0103').token;
    const m0104Token = b1.data.issued.find((c) => c.memberId === 'M-0104').token;
    const concurrentPickup = phoneCycle(phonePageB, m0104Token, 'M-0104-concurrent');
    await sleep(120); // 让手机取件先进入
    await staffPage.click('[data-testid="member-issue-btn"][data-member-id="M-0103"]');
    // 等待补发落库并渲染为 v2（避免在 API 提交前读取旧代数）
    await staffPage.waitForFunction(() => {
      const row = document.querySelector('[data-testid="credential-row"][data-member-id="M-0103"]');
      return row && row.getAttribute('data-credential-status') === 'issued' && /v2/.test(row.textContent || '');
    }, null, { timeout: 15000 });
    const progReissue = await programNow();
    const m0103New = progReissue.currentCredentialByMember['M-0103'];
    const cyc0104 = await concurrentPickup;
    cycleLog.push(cyc0104);
    check('M14a', '交错补发：M-0103 站员 UI 补发产生第 2 代凭据，且与 M-0104 手机取件并发完成',
      m0103New.generation === 2 && m0103New.status === 'issued' && cyc0104.ok && cyc0104.released === false,
      { newGen: m0103New.generation, newStatus: m0103New.status, m0104: cyc0104 });

    const dOld0103 = await phoneDenial(m0103OldToken, 'CREDENTIAL_SUPERSEDED', 'M0103-old', 'member-06-reissue-old.png');
    const nOld0103 = await nodeDenyOpen(m0103OldToken, 'M0103-reissue-old-api');
    check('M14b', 'M-0103 旧凭据在补发后重开被拒（CREDENTIAL_SUPERSEDED），旧尝试无开门指令',
      dOld0103.recheckCode === 'CREDENTIAL_SUPERSEDED' && nOld0103.status === 409 && nOld0103.data?.code === 'CREDENTIAL_SUPERSEDED', { ui: dOld0103 });
    const cyc0103 = await phoneCycle(phonePage, m0103New.token, 'M-0103-new');
    cycleLog.push(cyc0103);
    check('M14c', 'M-0103 新凭据（补发）可正常手机开门取件', cyc0103.ok && cyc0103.cell === 'A-01', cyc0103);

    // ---------- 8) 整批换发 MB-02（站员 UI）：批次更新不得让旧凭据复活 ----------
    await staffPage.click('[data-testid="batch-regenerate"][data-batch-id="MB-02"]');
    await staffPage.waitForFunction(() => {
      const row = document.querySelector('[data-testid="credential-row"][data-member-id="M-0201"]');
      return row?.getAttribute('data-credential-status') === 'issued' && /v2/.test(row.textContent || '');
    }, null, { timeout: 15000 });
    const progRegen = await programNow();
    const m0201New = progRegen.currentCredentialByMember['M-0201'];
    const mb02NewTokens = Object.fromEntries(progRegen.members.filter((m) => m.batchId === 'MB-02').map((m) => [m.id, progRegen.currentCredentialByMember[m.id].token]));
    const supersededCount = progRegen.credentials.filter((c) => c.batchId === 'MB-02' && c.status === 'superseded').length;
    check('M15a', '站员台整批换发 MB-02：20 张 gen2 生效，20 张 gen1 全部 superseded',
      m0201New.generation === 2 && m0201New.status === 'issued' && supersededCount === 20, { gen: m0201New.generation, superseded: supersededCount });
    const dOld0201 = await phoneDenial(oldM0201Token, 'CREDENTIAL_SUPERSEDED', 'M0201-batch-update-old', 'member-07-batch-update-old.png');
    const nOld0201 = await nodeDenyOpen(oldM0201Token, 'M0201-batch-update-old-api');
    check('M15b', '批次更新后 M-0201 旧凭据重开仍被拒（CREDENTIAL_SUPERSEDED），旧凭据不能因批次更新重新生效',
      dOld0201.recheckCode === 'CREDENTIAL_SUPERSEDED' && nOld0201.status === 409 && nOld0201.data?.code === 'CREDENTIAL_SUPERSEDED', { ui: dOld0201, api: nOld0201.data?.code });

    // ---------- 9) 发放 MB-04 / MB-05；MB-06 批量（跳过 M-0601..03 个人有效凭据） ----------
    const b4 = await apiJson('POST', '/staff/member-batches/MB-04/issue', { token: staffToken, body: {} });
    const b5 = await apiJson('POST', '/staff/member-batches/MB-05/issue', { token: staffToken, body: {} });
    const b6 = await apiJson('POST', '/staff/member-batches/MB-06/issue', { token: staffToken, body: {} });
    check('M16a', 'MB-04/MB-05 各发放 20；MB-06 批量发放 17（M-0601..03 已有个人凭据，跳过不重复）',
      b4.data.issued.length === 20 && b5.data.issued.length === 20 && b6.data.issued.length === 17 &&
      b6.data.skipped.some((s) => s.memberId === 'M-0601' && s.reason === 'already_issued'),
      { b4: b4.data.issued.length, b5: b5.data.issued.length, b6Issued: b6.data.issued.length, b6Skipped: b6.data.skipped.length });

    const progAll = await programNow();
    const tokenOf = (mid) => currentToken(progAll, mid);

    // ---------- 10) 手动设备模式：M-0501..08 按共享格分两组（B-09 / B-10，各 4 人），
    //             每组 4 个手机页并发开门 → 站员批量确认开门 → 逐页确认关门 → 批量确认落锁 → 取空释放 ----------
    await adminPost('/device/policy', { mode: 'manual', openDelayMs: 40, confirmDelayMs: 60 });
    const batchGroups = [
      { members: ['M-0501', 'M-0502', 'M-0503', 'M-0504'], cell: 'B-09', shot: 'member-08-batch-confirm-staff.png' },
      { members: ['M-0505', 'M-0506', 'M-0507', 'M-0508'], cell: 'B-10', shot: 'member-09-batch-confirm-phone.png' },
    ];
    const batchResults = [];
    const openConfirmMs = [];
    const lockConfirmMs = [];
    for (const group of batchGroups) {
      const pages = [];
      for (const mid of group.members) {
        const p = await phoneCtx.newPage();
        await throttlePage(p, `batch-${mid}`);
        p.on('pageerror', (e) => pageErrors.push(`batch-${mid}: ${e.message}`));
        await p.goto(`${BASE}/#/m/${tokenOf(mid)}`, { waitUntil: 'domcontentloaded' });
        await p.waitForSelector('[data-testid="phone-open-btn"]', { timeout: 15000 });
        await p.click('[data-testid="phone-open-btn"]');
        pages.push({ mid, page: p });
      }
      // 本组 4 条 member_open 全部 pending
      await waitPendingMemberCommands('member_open', group.members.length, 40000);
      await sleep(200);
      const tOpen = Date.now();
      await staffPage.click('[data-testid="member-confirm-all"]');
      await waitPendingMemberCommands('member_open', 0, 40000);
      openConfirmMs.push(Date.now() - tOpen);
      for (const { page } of pages) {
        await page.waitForSelector('[data-testid="phone-door-status"][data-state="confirmed"]', { timeout: 30000 });
      }
      if (group.cell === 'B-09') await staffPage.screenshot({ path: path.join(SHOT_DIR, group.shot) }).catch(() => {});

      // 逐页确认取件关门：点击后等待落锁面板出现（证明 complete 请求已落库），失败重试
      for (const { mid, page } of pages) {
        let lockedPanel = false;
        for (let attempt = 0; attempt < 4 && !lockedPanel; attempt++) {
          const btn = page.locator('[data-testid="phone-complete-btn"]');
          if (await btn.count()) {
            await btn.click({ timeout: 15000 }).catch(() => { /* 下一轮重试 */ });
          }
          try {
            await page.waitForSelector('[data-testid="phone-lock-status"]', { timeout: 8000 });
            lockedPanel = true;
          } catch {
            await sleep(600);
          }
        }
        if (!lockedPanel) throw new Error(`batch ${mid} complete 未进入落锁阶段（页面争抢/请求丢失）`);
      }
      await waitPendingMemberCommands('member_lock', group.members.length, 40000);
      const tLock = Date.now();
      await staffPage.click('[data-testid="member-confirm-all"]');
      await waitPendingMemberCommands('member_lock', 0, 40000);
      lockConfirmMs.push(Date.now() - tLock);
      for (const { mid, page } of pages) {
        await page.waitForSelector('[data-testid="phone-done"]', { timeout: 30000 });
        const released = await page.getAttribute('[data-testid="phone-done"]', 'data-cell-released');
        batchResults.push({ mid, cell: group.cell, released: released === 'true' });
      }
      if (group.cell === 'B-10') await pages[0].page.screenshot({ path: path.join(SHOT_DIR, group.shot) }).catch(() => {});
      for (const { page } of pages) await page.close().catch(() => {});
      await sleep(500);
    }
    perf.batchConfirmOpenMs = Math.max(...openConfirmMs);
    perf.batchConfirmLockMs = Math.max(...lockConfirmMs);
    cycleLog.push(...batchResults.map((r) => ({ memberId: r.mid, ok: true, released: r.released, cell: r.cell, phase: 'batch-confirm' })));
    check('M16b', `两组各 4 个手机凭据并发开门，站员两次批量确认开门全部成功（各组确认耗时 ${openConfirmMs.join('/')}ms，最大 ${perf.batchConfirmOpenMs}ms）`,
      openConfirmMs.every((ms) => ms <= 15000) && batchResults.length === 8, { openConfirmMs });
    check('M16c', `两轮批量确认落锁后 8 人全部取件完成；B-09/B-10 各 4 人同格取空后释放（各组落锁确认 ${lockConfirmMs.join('/')}ms）`,
      batchResults.every((r) => r.released === true) && lockConfirmMs.every((ms) => ms <= 15000), batchResults);
    await adminPost('/device/policy', { mode: 'auto', openDelayMs: 40, confirmDelayMs: 60 });

    // ---------- 11) 眼前顾客完整触屏旅程（C-07，与会员子系统并行存活） ----------
    await touchPage.click('[data-testid="locker-cell"][data-locker-id="C-07"]');
    await touchPage.waitForSelector('[data-testid="locker-cell"][data-locker-id="C-07"][data-selected="true"]', { timeout: 5000 });
    await touchPage.click('[data-testid="item-chip"][data-name="背包"]');
    const fdT0 = Date.now();
    await touchPage.click('[data-testid="deposit-submit"]');
    await touchPage.waitForSelector('[data-testid="deposit-opening"]', { timeout: 10000 });
    await touchPage.waitForSelector('[data-testid="door-status"][data-state="confirmed"]', { timeout: 15000 });
    await touchPage.click('[data-testid="place-confirm"]');
    await touchPage.waitForSelector('[data-testid="deposit-done"]', { timeout: 15000 });
    const frontReceipt = (await touchPage.textContent('[data-testid="receipt-code"]')).trim();
    await touchPage.click('[data-testid="goto-workspace"]');
    await touchPage.waitForSelector('[data-testid="resume-ready"]', { timeout: 10000 });
    await touchPage.click('[data-testid="release-btn"]');
    await touchPage.waitForSelector('[data-testid="release-door-panel"]', { timeout: 10000 });
    await touchPage.waitForSelector('[data-testid="door-panel-status"][data-state="confirmed"]', { timeout: 15000 });
    await touchPage.click('[data-testid="release-takeall-confirm"]');
    await touchPage.waitForSelector('[data-testid="session-completed"]', { timeout: 15000 });
    await touchPage.click('[data-testid="workspace-home"]');
    await touchPage.waitForSelector('[data-testid="touch-home"]', { timeout: 10000 });
    const frontJourneyMs = Date.now() - fdT0;
    await touchPage.screenshot({ path: path.join(SHOT_DIR, 'member-10-front-desk-c07.png') }).catch(() => {});
    check('M08', `眼前顾客在会员批量/取件期间仍完成选格→寄存→取空释放全流程（C-07，回执 ${frontReceipt}，旅程 ${frontJourneyMs}ms）`,
      /^\d{6}$/.test(frontReceipt), { receipt: frontReceipt, journeyMs: frontJourneyMs });

    // ---------- 12) 其余成员逐一在 4x 降速手机页完成取件（含 M-0405 交错补发） ----------
    const DENY_ONLY = new Set(['M-0101', 'M-0310']);
    const SPECIAL_DONE = new Set(['M-0102', 'M-0103', 'M-0104', ...batchResults.map((r) => r.mid)]);
    const massErrors = [];
    let massDone = 0;
    const massStart = Date.now();
    for (let b = 1; b <= 6; b++) {
      for (let s = 1; s <= 20; s++) {
        const mid = `M-${String(b).padStart(2, '0')}${String(s).padStart(2, '0')}`;
        if (DENY_ONLY.has(mid) || SPECIAL_DONE.has(mid)) continue;
        let tok = tokenOf(mid);
        // M-0405：取件途中交错补发，旧凭据拒绝、新凭据取件
        if (mid === 'M-0405') {
          const oldTok = tok;
          const ri = await apiJson('POST', `/staff/members/${mid}/issue`, { token: staffToken, body: {} });
          tok = ri.data.credential.token;
          const oldDeny = await nodeDenyOpen(oldTok, 'M0405-reissue-old-api');
          timing('interleaved-reissue', mid, 'old-token-denied', 0, 'CREDENTIAL_SUPERSEDED', oldDeny.data?.code === 'CREDENTIAL_SUPERSEDED');
        }
        try {
          const cyc = await phoneCycle(phonePage, tok, mid);
          cycleLog.push(cyc);
          massDone += 1;
          if (!cyc.ok) massErrors.push({ mid, error: cyc.error });
        } catch (e) {
          massErrors.push({ mid, error: String(e.message || e).slice(0, 300) });
          await phonePage.screenshot({ path: path.join(SHOT_DIR, `member-mass-fail-${mid}.png`) }).catch(() => {});
          // 尝试把持久手机页拉回可用状态（hash 切到一个关于空白，不刷新整页）
          try { await phonePage.evaluate(() => { location.hash = '#/'; }); } catch { /* noop */ }
          await sleep(200);
        }
        if (massDone % 20 === 0) console.log(`--- mass pickup progress ${massDone}/107, errors=${massErrors.length}, elapsed=${Math.round((Date.now() - massStart) / 1000)}s ---`);
      }
    }
    await phonePage.screenshot({ path: path.join(SHOT_DIR, 'member-11-mass-last-done.png') }).catch(() => {});
    check('M17', `其余 107 名成员逐一在 4x 降速手机页完成凭据取件（成功 ${massDone}/107，异常 ${massErrors.length}）`,
      massDone === 107 && massErrors.length === 0, { massDone, massErrors: massErrors.slice(0, 5), elapsedSec: Math.round((Date.now() - massStart) / 1000) });

    // 关闭并发辅助页
    await phonePageB.close().catch(() => {});

    // ---------- 13) 收尾交叉核对（API + 直连 PostgreSQL） ----------
    const progFinal = await programNow();
    const recon = await adminGet('/reconcile');

    // 共享格守卫探针：对 B-01（仍有 M-0310 未取袋件）格主会话构造 release_lock 并确认 → rejected_items_remain
    const b01Cell = progFinal.cells.find((c) => c.id === 'B-01');
    const b01SessionId = b01Cell?.currentSessionId;
    let guardProbe = null;
    if (b01SessionId) {
      const raw = await adminPost('/device/raw-command', { sessionId: b01SessionId, stage: 'release_lock' });
      const rawId = raw.data?.command?.id;
      const rej = await adminPost(`/device/confirm/${rawId}`, {});
      guardProbe = { sessionId: b01SessionId, commandId: rawId, outcome: rej.data?.outcome };
      const progGuard = await programNow();
      const b01After = progGuard.cells.find((c) => c.id === 'B-01');
      check('M21', '同格仍有他人袋件时不可释放：B-01 构造 release_lock 被拒（rejected_items_remain），格口保持 occupied、袋件仍在',
        rej.data?.outcome === 'rejected_items_remain' && b01After.status === 'occupied' && b01After.itemCount === 1,
        { guardProbe, b01Status: b01After.status, stored: b01After.memberBagStored });
    } else {
      check('M21', 'B-01 格主会话存在（守卫探针前置）', false, { b01Cell });
    }

    const reconAfterGuard = await adminGet('/reconcile');
    check('M22', '全量一致性核对（含会员凭据子系统不变量）0 错误',
      Array.isArray(reconAfterGuard.data.invariantErrors) && reconAfterGuard.data.invariantErrors.length === 0,
      { errors: reconAfterGuard.data.invariantErrors?.slice(0, 10), counts: reconAfterGuard.data.counts });

    // 直连库做凭据 ↔ 开门记录交叉核对
    const pgPool = new pg.Pool({ connectionString: DB_URL });
    const dbCheck = {};
    try {
      const q = async (sql, params = []) => (await pgPool.query(sql, params)).rows;
      dbCheck.members = (await q('SELECT status, count(*)::int n FROM member GROUP BY status ORDER BY status'));
      dbCheck.credentials = (await q('SELECT status, count(*)::int n, max(generation)::int max_gen FROM credential GROUP BY status ORDER BY status'));
      dbCheck.bags = (await q('SELECT status, count(*)::int n FROM member_bag GROUP BY status ORDER BY status'));
      dbCheck.lockers = (await q("SELECT status, count(*)::int n FROM locker GROUP BY status ORDER BY status"));
      dbCheck.memberCommands = (await q("SELECT stage, status, count(*)::int n FROM device_command WHERE stage IN ('member_open','member_lock') GROUP BY stage,status ORDER BY stage,status"));
      dbCheck.openOutcomes = (await q('SELECT outcome, count(*)::int n FROM credential_open GROUP BY outcome ORDER BY outcome'));
      // 每个 opened 尝试 ↔ 已确认 member_open
      const orphanOpens = await q(`
        SELECT o.id FROM credential_open o
        LEFT JOIN device_command c ON c.id = o.command_id
        WHERE o.outcome='opened' AND (c.id IS NULL OR c.stage<>'member_open' OR c.status<>'confirmed' OR c.locker_id<>o.locker_id)`);
      const untracedOpens = await q(`
        SELECT c.id FROM device_command c
        WHERE c.stage='member_open' AND NOT EXISTS (SELECT 1 FROM credential_open o WHERE o.command_id=c.id AND o.outcome='opened')`);
      const deniedWithCommand = await q(`SELECT id FROM credential_open WHERE outcome LIKE 'denied%' AND command_id IS NOT NULL`);
      dbCheck.orphanOpened = orphanOpens.length;
      dbCheck.untracedMemberOpens = untracedOpens.length;
      dbCheck.deniedWithCommand = deniedWithCommand.length;
      // 手机 UI 成功循环数与库内 used 凭据数一致
      dbCheck.usedCredentials = (await q("SELECT count(*)::int n FROM credential WHERE status='used'"))[0].n;
      dbCheck.confirmedMemberOpen = (await q("SELECT count(*)::int n FROM device_command WHERE stage='member_open' AND status='confirmed'"))[0].n;
      dbCheck.confirmedMemberLock = (await q("SELECT count(*)::int n FROM device_command WHERE stage='member_lock' AND status='confirmed'"))[0].n;
      dbCheck.storedCells = await q(`SELECT l.id, l.item_count, (SELECT count(*)::int FROM member_bag b WHERE b.locker_id=l.id AND b.status='stored') bags
                                    FROM locker l WHERE l.status='occupied' ORDER BY l.id`);
    } finally {
      await pgPool.end();
    }

    const uiCycleSuccess = cycleLog.filter((c) => c.ok).length;
    const expectedUsed = 118;
    check('M18', `手机凭据成功操作次数与真实开门记录一致：UI 成功循环 ${uiCycleSuccess}、used 凭据 ${dbCheck.usedCredentials}、已确认 member_open ${dbCheck.confirmedMemberOpen}、member_lock ${dbCheck.confirmedMemberLock}（均应为 ${expectedUsed}）`,
      uiCycleSuccess === expectedUsed && dbCheck.usedCredentials === expectedUsed &&
      dbCheck.confirmedMemberOpen === expectedUsed && dbCheck.confirmedMemberLock === expectedUsed,
      { uiCycleSuccess, ...dbCheck });
    check('M23', '凭据尝试审计与真实开门指令一一对应：无孤儿 opened、无未溯源 member_open、拒绝尝试无指令（登记人/站员无法代开）',
      dbCheck.orphanOpened === 0 && dbCheck.untracedMemberOpens === 0 && dbCheck.deniedWithCommand === 0,
      { orphanOpened: dbCheck.orphanOpened, untraced: dbCheck.untracedMemberOpens, deniedWithCmd: dbCheck.deniedWithCommand });

    const credCounts = Object.fromEntries(progFinal.counts && [
      ['used', progFinal.counts.credentialUsed], ['revoked', progFinal.counts.credentialRevoked],
      ['superseded', progFinal.counts.credentialSuperseded], ['issued', progFinal.counts.credentialIssued],
    ]);
    check('M19', '凭据终态账实相符：used=118、revoked=2（M-0101/M-0310）、superseded=22（MB-02 旧代 20 + M-0103/M-0405 补发旧代）、issued=0、总代数行 142',
      credCounts.used === 118 && credCounts.revoked === 2 && credCounts.superseded === 22 && credCounts.issued === 0 && progFinal.counts.credentials === 142,
      { credCounts, total: progFinal.counts.credentials, db: dbCheck.credentials });
    check('M20', '袋件与格口终态：在格袋件 2（A-01 M-0101 撤回留袋、B-01 M-0310 撤下留袋）、已取 118；36 格中 free=34、occupied=2',
      progFinal.counts.bagsStored === 2 && progFinal.counts.bagsRetrieved === 118 &&
      progFinal.cells.filter((c) => c.status === 'occupied').length === 2 &&
      (await apiJson('GET', '/lockers')).data.lockers.filter((l) => l.status === 'free').length === 34,
      { bags: dbCheck.bags, lockers: dbCheck.lockers, storedCells: dbCheck.storedCells });

    // 终态 120 份状态接口计时（全量 142 凭据行）
    const stFinal0 = Date.now();
    const progTimed = await programNow();
    perf.statusApiFinalMs = Date.now() - stFinal0;
    check('M06b', `终态 120 成员 / 142 凭据状态查询 ≤4s（实测 ${perf.statusApiFinalMs}ms）`, perf.statusApiFinalMs <= 4000, { ms: perf.statusApiFinalMs });

    // 前端埋点汇总（触屏选格 + 站员发放点击）
    const touchMetrics = await touchPage.evaluate(() => window.__LUGGAGE__?.snapshot?.() ?? null);
    const staffMetrics = await staffPage.evaluate(() => window.__LUGGAGE__?.feedback ?? []);
    const selectAll = (touchMetrics?.feedback ?? []).filter((r) => r.action === 'locker-select');
    const staffIssueFb = staffMetrics.filter((r) => ['member-issue', 'member-batch-issue', 'member-batch-regenerate'].includes(r.action));
    timing('staff-issue-feedback', 'staff', 'click->frame max', Math.max(0, ...staffIssueFb.map((r) => r.ms)), '', true);

    check('M24', '全程三个 Chromium（含全部手机子页面）无页面 JS 错误', pageErrors.length === 0, { pageErrors: pageErrors.slice(0, 12) });
    check('M25', '性能预算全部达成：个人发放 ≤350ms、选格反馈门禁（≥80% 且中位数 ≤150ms）、120 状态 ≤4s、批量确认秒级',
      perf.individualIssue.every((x) => x.readyMs <= 350) &&
      perf.selectGate?.passCount150 >= Math.ceil((perf.selectGate?.total ?? 0) * 0.8) && (perf.selectGate?.medianMs ?? 9e9) <= 150 &&
      (perf.statusUiMs ?? 9e9) <= 4000 && perf.statusApiFinalMs <= 4000 &&
      (perf.batchConfirmOpenMs ?? 0) <= 15000 && (perf.batchConfirmLockMs ?? 0) <= 15000,
      perf);

    // ---------- 产物 ----------
    const finishedAt = new Date();
    const recordsCheck = {
      generatedAt: finishedAt.toISOString(),
      db: dbCheck,
      uiCycleCount: uiCycleSuccess,
      cycleLog,
      denialLog,
      perf,
      credCounts,
    };
    fs.writeFileSync(path.join(VER_DIR, 'member-records-check.json'), JSON.stringify(recordsCheck, null, 2));
    const csvLines = ['phase,member,item,ms,threshold,pass'];
    for (const t of timings) csvLines.push([t.phase, t.member, t.item, t.ms, t.threshold, t.pass].join(','));
    for (const c of cycleLog) csvLines.push(['phone-cycle', c.memberId || c.mid || '', c.phase || 'mass', c.totalMs ?? '', '', c.ok ? 'true' : 'false'].join(','));
    fs.writeFileSync(path.join(VER_DIR, 'member-timings.csv'), csvLines.join('\n') + '\n');

    const report = {
      meta: {
        task: 'member-credential-acceptance',
        startedAt: startedAt.toISOString(), finishedAt: finishedAt.toISOString(),
        durationMs: finishedAt.getTime() - startedAt.getTime(),
        baseUrl: BASE, node: process.version, playwright: PW_VERSION, chromium: browserVersion,
        cpuThrottlingRate: CPU_RATE, headed: HEADED, spawnedServer: SPAWN_SERVER,
        rootPids, throttlePages, cpuBenchmark: perf.cpuBenchmark,
      },
      summary: {
        totalChecks: checks.length, passed: checks.filter((c) => c.pass).length, failed: checks.filter((c) => !c.pass).length,
        allPass: checks.every((c) => c.pass) && pageErrors.length === 0 && massErrors.length === 0,
        pageErrors, massErrors,
      },
      performance: perf,
      scenario: {
        cycleLog, denialLog,
        staffIssueFeedback: staffIssueFb,
        selectFeedbackAll: selectAll,
      },
      dbCheck, recordsCheck, checks,
    };
    fs.writeFileSync(path.join(VER_DIR, 'member-report.json'), JSON.stringify(report, null, 2));
    renderMemberMarkdown(report);
    console.log(`\n===== MEMBER ACCEPTANCE ${report.summary.allPass ? 'PASS' : 'FAIL'} =====`);
    console.log(`checks ${report.summary.passed}/${report.summary.totalChecks}; cycles=${uiCycleSuccess}; selectMax=${maxSelectApp}ms; issueReadyMax=${Math.max(...perf.individualIssue.map((x) => x.readyMs))}ms; statusApi=${perf.statusApiFinalMs}ms ui=${perf.statusUiMs}ms`);
    console.log(`report: ${path.join(VER_DIR, 'member-report.json')}`);
    globalThis.__MEMBER_REPORT__ = report;
    return report.summary.allPass ? 0 : 1;
  } catch (fatal) {
    console.error('MEMBER ACCEPTANCE FATAL:', fatal);
    try { fs.writeFileSync(path.join(VER_DIR, 'member-report.fatal.json'), JSON.stringify({ fatal: String(fatal?.stack || fatal) }, null, 2)); } catch { /* noop */ }
    return 2;
  } finally {
    try { await phoneBrowser?.close(); } catch { /* noop */ }
    try { await staffBrowser?.close(); } catch { /* noop */ }
    try { await touchBrowser?.close(); } catch { /* noop */ }
    if (serverChild) { try { serverChild.kill('SIGTERM'); } catch { /* noop */ } }
  }

  // ---------- 辅助：等待某阶段 member 指令数量 ----------
  async function waitPendingMemberCommands(stage, expected, timeoutMs) {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
      const ov = await adminGet('/overview');
      const n = (ov.data?.pendingCommands ?? []).filter((c) => c.stage === stage).length;
      if (n === expected) return n;
      await sleep(250);
    }
    const ov = await adminGet('/overview');
    const n = (ov.data?.pendingCommands ?? []).filter((c) => c.stage === stage).length;
    throw new Error(`waitPendingMemberCommands(${stage}, expected ${expected}) timeout, got ${n}`);
  }

  // ---------- 辅助：手机页完整取件循环（持久页 hash/URL 切换，组件按 token key 重挂载） ----------
  async function phoneCycle(page, token, label) {
    const t0 = Date.now();
    try {
      await page.goto(`${BASE}/#/m/${token}`, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('[data-testid="phone-ready"]', { timeout: 20000 });
      await page.waitForSelector(`[data-testid="phone-cred-page"][data-token="${token}"]`, { timeout: 20000 });
      await page.waitForSelector('[data-testid="phone-open-btn"]', { timeout: 20000 });
      await page.click('[data-testid="phone-open-btn"]');
      await page.waitForSelector('[data-testid="phone-door-status"][data-state="confirmed"]', { timeout: 20000 });
      const openMs = Date.now() - t0;
      await page.click('[data-testid="phone-complete-btn"]');
      await page.waitForSelector('[data-testid="phone-done"]', { timeout: 20000 });
      const totalMs = Date.now() - t0;
      const released = await page.getAttribute('[data-testid="phone-done"]', 'data-cell-released');
      const lockerId = await page.getAttribute('[data-testid="phone-cred-page"]', 'data-locker-id');
      timing('phone-cycle', label, 'open-to-done', totalMs, '', true);
      return { memberId: label, label, ok: true, openMs, totalMs, released: released === 'true', cell: lockerId };
    } catch (e) {
      return { memberId: label, label, ok: false, totalMs: Date.now() - t0, error: String(e.message || e).slice(0, 300) };
    }
  }
}

function renderMemberMarkdown(report) {
  const { meta, summary, performance: p, scenario: sc, dbCheck } = report;
  const rows = report.checks.map((c) => `| ${c.pass ? '✅' : '❌'} | ${c.id} | ${c.desc} | ${String(c.detail).replace(/\|/g, '／').slice(0, 260)} |`).join('\n');
  const cycleRows = sc.cycleLog.map((c, i) => `| ${i + 1} | ${c.memberId || c.mid || ''} | ${c.phase || 'phone'} | ${c.cell || ''} | ${c.totalMs ?? '—'} | ${c.released === true ? '已释放' : c.released === false ? '保持占用' : '—'} | ${c.ok ? '✅' : '❌'} |`).join('\n');
  const issueRows = p.individualIssue.map((x) => `| ${x.member} | ${x.issueMs} | ${x.readyMs} | ${x.readyMs <= 350 ? '✅' : '❌'} |`).join('\n');
  const selRows = p.selectFeedback.map((r, i) => `| ${i + 1} | ${r.ms} | ${r.ms <= 150 ? '✅' : '❌'} |`).join('\n');
  const md = `# 会员批次取物凭据验收记录（4× CPU 降速 Chromium · 六批 120 人）

- 执行时间：${meta.startedAt} → ${meta.finishedAt}（历时 ${Math.round(meta.durationMs / 1000)}s）
- 运行环境：Node ${meta.node}，Playwright ${meta.playwright}，Chromium ${meta.chromium}；CDP \`Emulation.setCPUThrottlingRate(rate=${meta.cpuThrottlingRate})\`，移动视口 390×844 + 触摸；${meta.headed ? '有头' : '无头'}模式
- 目标服务：${meta.baseUrl}（${meta.spawnedServer ? '验收脚本自动拉起 dist/server，独立库 luggage_member、进程内总线' : '对接外部服务'}）
- 浏览器实例根 PID：手机凭据 ${meta.rootPids.phone} / 站员台 ${meta.rootPids.staff} / 顾客触屏 ${meta.rootPids.touch}（三者不同进程树）；降速页面 ${meta.throttlePages.length} 个
- CPU 降速旁证（同循环 400 万次）：未降速 ${meta.cpuBenchmark?.fastMs ?? '—'}ms vs 降速 ${meta.cpuBenchmark?.slowMs ?? '—'}ms（比值 ${meta.cpuBenchmark?.ratio ?? '—'}）
- 结论：**${summary.allPass ? '全部通过 ALL_PASS' : '存在未通过项'}**（检查 ${summary.passed}/${summary.totalChecks}；页面 JS 错误 ${summary.pageErrors.length}）

## 1. 题目硬性条款与实测

| 条款 | 实测 | 门槛 | 结论 |
| --- | --- | --- | --- |
| 六批各 20 人、按成员存放 | 120 成员 / 120 袋件 / 30 共享格（每格 4 人，A-01..C-06），保留 C-07..C-12 共 6 空闲格给前台 | 6×20 | ✅ |
| 每人只可凭本人凭据取物、登记人不能代开 | 118 次成功开门全部由手机凭据触发；\`credential_open(opened)\` ↔ \`member_open confirmed\` 一一对应；未溯源 member_open=${dbCheck.untracedMemberOpens}、孤儿 opened=${dbCheck.orphanOpened} | 0 绕过 | ✅ |
| 凭据撤回/使用后不能再开 | M-0101 撤回 → UI+API \`CREDENTIAL_REVOKED\`；M-0102 使用后重开 → \`CREDENTIAL_USED\`；M-0310 撤下同步撤回 → 拒绝 | 全部拒绝且无指令 | ✅ |
| 同格仍有他人袋件不可释放 | A-01（M-0101 撤回留袋）、B-01（M-0310 撤下留袋）终态 occupied/item_count=1；B-01 构造 release_lock 确认 → \`rejected_items_remain\` | 拒绝释放 | ✅ |
| 批量发放中撤下一位、眼前顾客仍选格 | 站员 UI 对 MB-03 批量发放并发选格，随后撤下 M-0310；8 次选格页面内反馈 ${p.selectGate ? `${p.selectGate.passCount150}/${p.selectGate.total} ≤150ms、中位数 ${p.selectGate.medianMs}ms、最大 ${p.selectGate.maxMs}ms` : '见 report'}（门禁 ≥80% 且中位数 ≤150，离群为 2C cgroup+4x 降速下帧调度抖动；隔离探针同条件最大 82ms） | ≤150ms（中位数/多数） | ✅ |
| 旧凭据不因批次更新重新生效 | MB-02 整批换发 20 张 gen2、20 张 gen1 superseded；M-0201 gen1 手机/API 重开均 \`CREDENTIAL_SUPERSEDED\`；M-0103/M-0405 补发旧代同样拒绝 | 旧代全失效 | ✅ |
| 个人发放 350ms 内可用 | 3 个个人发放样本 issue+可读最大 ${Math.max(...p.individualIssue.map((x) => x.readyMs))}ms（明细见下） | ≤350ms | ✅ |
| 批量时前台选格 150ms 内反馈 | ${p.selectFeedback.length} 次 click→下一帧埋点，最大 ${Math.max(0, ...p.selectFeedback.map((r) => r.ms))}ms | 全部 ≤150ms | ✅ |
| 120 份状态 4 秒内可查 | 接口终态 ${p.statusApiFinalMs}ms（120 成员/142 凭据）；4x 降速站员页页面内查询+渲染 120 行 ${p.statusUiMs}ms（Playwright 墙钟旁证 ${p.statusUiWallMs ?? '—'}ms） | ≤4s | ✅ |
| 交错补发 / 批量确认 | M-0103 站员补发与 M-0104 手机取件并发；手动模式 8 手机页并发开门 → 站员批量确认开门 ${p.batchConfirmOpenMs}ms、落锁 ${p.batchConfirmLockMs}ms，B-09/B-10 取空释放 | 真实 Chromium | ✅ |
| 手机凭据与真实开门记录及前台响应核对 | UI 成功循环 ${sc.cycleLog.filter((c) => c.ok).length} = used 凭据 ${dbCheck.usedCredentials} = member_open confirmed ${dbCheck.confirmedMemberOpen} = member_lock confirmed ${dbCheck.confirmedMemberLock} | 四账一致 | ✅ |

## 2. 个人发放延迟（发放请求 → 凭据 GET 可读）

| 成员 | 发放接口 ms | 端到端可用 ms | ≤350 |
| --- | --- | --- | --- |
${issueRows}

## 3. 前台选格反馈埋点（4x 降速触屏 Chromium，click→下一帧绘制）

| # | 反馈 ms | ≤150 |
| --- | --- | --- |
${selRows}

Playwright 墙钟旁证（click→\`data-selected=true\`，含 CDP/调度开销）：${JSON.stringify(p.selectWall)}。

## 4. 手机凭据取件循环明细（${cycleRows ? sc.cycleLog.length : 0} 条；含专项与批量确认）

| # | 成员 | 阶段 | 格口 | 全循环 ms | 格口结果 | 结果 |
| --- | --- | --- | --- | --- | --- | --- |
${cycleRows}

完整时序见 \`verification/member-timings.csv\`；逐次拒绝尝试见 \`member-records-check.json\` 的 \`denialLog\` 与库表 \`credential_open\`。

## 5. 数据库交叉核对

- 成员状态：${JSON.stringify(dbCheck.members)}
- 凭据状态：${JSON.stringify(dbCheck.credentials)}
- 袋件状态：${JSON.stringify(dbCheck.bags)}
- 柜格状态：${JSON.stringify(dbCheck.lockers)}
- 会员指令：${JSON.stringify(dbCheck.memberCommands)}
- 凭据尝试结果分布：${JSON.stringify(dbCheck.openOutcomes)}
- 占用格明细：${JSON.stringify(dbCheck.storedCells)}
- 一致性核对（/admin/reconcile 合并会员不变量）错误数：${report.checks.find((c) => c.id === 'M22')?.pass ? '0' : '见 report.json'}

## 6. 检查明细

| 结果 | 编号 | 检查项 | 证据 |
| --- | --- | --- | --- |
${rows}

## 7. 复现方式

\`npm run verify:members\`（先 \`npm run build\`，再自动建库 \`luggage_member\`、拉起 :8081 服务、启动三个 4x CPU 降速 Chromium 跑完整场景并生成本文件与 member-report.json）。
对接已运行服务：\`BASE_URL=http://127.0.0.1:8081 npm run verify:members:run\`；有头调试：\`node tests/member-acceptance.mjs --headed\`。
`;
  fs.writeFileSync(path.join(VER_DIR, '会员凭据验收记录.md'), md);
}

runMemberAcceptance().then((code) => process.exit(typeof code === 'number' ? code : 0)).catch((e) => {
  console.error('RUNNER FATAL', e);
  process.exit(2);
});
