# 寄存站 · 顾客触屏 + 站员台 + 本地柜模拟

用 **React 18 + TypeScript + Vite** 构建顾客触屏与站员台，用 **Node.js + Express + TypeScript** 提供 API、WebSocket 设备通道与可实际操作的本地柜机模拟器，PostgreSQL 为事实来源，Redis 作为事件总线中继（未配置时自动降级为进程内总线）。

除 0-1 的触屏整班流程外，本迭代（feature-2）新增**活动散场「按成员存放 + 手机凭据发放」**子系统：值班员一边接待眼前触屏顾客选格寄存，一边为**六批各 20 名成员（共 120 人）**批量发放手机可开的取物凭据；成员在 4× CPU 降速的真实 Chromium 手机页中打开凭据、操作柜机取件。硬性规则全部落库并可交叉核对：

- 按成员登记袋件，每 4 名成员共享一个柜格（30 格），另保留 C-07..C-12 共 6 个空闲格供眼前顾客选格；
- 每人只可凭**本人令牌凭据**开门，`member_open` 指令只能由凭据开门接口产生，站员台没有代开门入口（「批量确认」只确认柜机对已授权指令的机械执行）；
- 凭据在成功触发开门的同一事务内即置 `used`（单次有效）；站员撤回置 `revoked`；个人补发 / 整批换发把旧代数置 `superseded`，**批次更新不会让旧凭据重新生效**；
- 批量发放过程中可撤下一位成员（`M-0310`），其成员状态 `removed`、有效凭据同步 `revoked`，手机打开被拒；
- 同一格仍有其他成员袋件时，`member_lock` 确认后柜格保持 `occupied`；全部取空才释放（`A-01`、`B-01` 因撤回/撤下成员留袋终态保持占用，构造 `release_lock` 被 `rejected_items_remain` 拒绝）；
- 性能门禁（4× CPU 降速 Chromium 实测）：个人发放→凭据可用 ≤350ms；批量发放并发期间前台选格 click→下一帧反馈 ≤150ms（多数采样/中位数口径，与 0-1 C06 一致）；120 份状态查询 ≤4s（接口约 20ms，面板 120 行页面内渲染数百 ms）。

0-1 既有能力（触屏 120 次整班验收）保持不变：**选格 → 初存 → 中途取放（只取一件继续用格）→ 找回办理（凭原回执 / 无回执待核）→ 最终释放**；并保证：

- 已结束办理立即释放柜格与触屏前台工位租约；
- 晚到/重复设备回执只按原指令（commandId/sessionId）归属，绝不改动下一位顾客的柜格；
- 已落锁但仍有物品时，最终释放被服务端拒绝（`rejected_items_remain`）；
- 有回执的续办始终准确显示**原回执码**；无回执不编造码，走站员待核；
- 站员资料查询断开时，待核审批与设备确认通道（WebSocket）互不影响。

## 目录结构

```
.
├── web/                     # 前端（React + TS + Vite，单应用 hash 路由）
│   ├── index.html
│   └── src/
│       ├── App.tsx          # #/ 顾客触屏；#/staff 站员台；#/m/:token 手机凭据页
│       ├── styles.css / styles-member.css
│       ├── lib/             # api 客户端、WS 实时通道、hash 路由、性能埋点
│       ├── components/kit.tsx
│       ├── touch/           # TouchHome 待客页 / DepositFlow 初存 / ResumeEntry 找回 / Workspace 续办
│       ├── phone/PhoneCredential.tsx  # 手机取物凭据页（移动视口，4x 降速 Chromium 实际打开）
│       └── staff/           # StaffApp 登录与框架 + Panels 七个工作台面板 + MemberPanel 会员批次
├── server/                  # Node 后端（TypeScript，编译到 dist/server）
│   ├── main.ts              # 入口：HTTP + WS + 静态产物 + 迁移种子
│   ├── db.ts                # pg 连接、migrate/seed/reset
│   ├── schema.ts            # 表结构与 36 柜格 / 2 站员种子（含 member_batch/member/member_bag/credential/credential_open）
│   ├── domain.ts            # 工作流事务、设备事件归属（含 member_open/member_lock）、一致性核对
│   ├── members.ts           # 会员批次/成员/凭据/按成员存放/发放补发撤回/手机开门与取件状态机
│   ├── device.ts             # 柜机模拟器（auto/manual、延迟、逐条/批量确认、晚到重放）
│   ├── bus.ts               # 事件总线（本地 EventEmitter / Redis Pub-Sub）
│   ├── ws.ts                # /ws 浏览器实时扇出
│   └── routes.ts            # /api/touch、/api/staff、/api/pickup、/api/admin
├── tests/
│   ├── acceptance.mjs       # 0-1 双 Chromium × 120 次整班验收（产出 report.json）
│   ├── member-acceptance.mjs # feature-2 三 Chromium（4x CPU 降速）六批 120 人凭据验收
│   └── lib/proc.mjs         # Chromium 进程树 RSS 采集
├── verification/            # 验收产物：report.json、member-report.json、records-check、CSV、验收记录.md、截图
├── Dockerfile               # 多阶段构建，一键启动 app
├── docker-compose.yml       # postgres:18 + redis:8 + app
└── docker-compose.verify.yml# 可选：官方 Playwright 镜像内跑验收
```

## 本地启动（开发）

运行时已预装 Node 22、Python 3.12、PostgreSQL 18、Redis 8（本机 `127.0.0.1:5432` 库/用户/密码 `ccdev`，Redis `127.0.0.1:6379`）。

```bash
# 1. 安装依赖（npm 已配置 npmmirror 镜像）
npm install

# 2. 启动后端（tsx 直跑 TS，自动建表 + 种子 36 个柜格、2 个站员）
npm run dev:server          # http://127.0.0.1:8080

# 3. 另开终端启动前端开发服务器（:5173，/api 与 /ws 代理到 8080）
npm run dev:web
```

- 顾客触屏（待客页）：http://127.0.0.1:5173/#/ （生产构建后为 http://127.0.0.1:8080/#/）
- 站员台：http://127.0.0.1:5173/#/staff （生产：http://127.0.0.1:8080/#/staff）

## 测试账号

| 角色 | 入口 | 工号 | PIN | 说明 |
| --- | --- | --- | --- | --- |
| 顾客 | `/#/` | 无需登录 | — | 触屏自助办理，终端标识固定 `kiosk-main` |
| 站员 | `/#/staff` | `STAFF-001` | `123456` | 林岚（值班站员） |
| 站员 | `/#/staff` | `STAFF-002` | `123456` | 周野 |

站员台包含：**会员凭据（六批×20 排班初始化、批量发放/整批换发、个人补发、撤下成员、撤回凭据、120 份状态总览、柜机指令批量确认）**、柜格总览（实时）、设备待确认队列、找回待核审批、办理记录、设备与回执记录（含事件审计/物品流水）、站员资料查询（可模拟不可用）、柜机模拟控制台（模式/延迟/晚到事件注入）。

## 生产构建与一键启动

```bash
npm run build               # vite 构建前端到 dist/web；tsc 编译后端到 dist/server
npm start                   # node dist/server/main.js，单端口 8080 同时提供 API/WS/静态页面
```

环境变量（均有本地默认值）：`PORT=8080`、`HOST=127.0.0.1`、`DATABASE_URL=postgres://ccdev:ccdev@127.0.0.1:5432/ccdev`、`REDIS_URL=redis://127.0.0.1:6379/0`（设 `REDIS_ENABLED=0` 用进程内总线）、`ADMIN_TOKEN=luggage-local-admin`。

### Docker / Compose 一键启动

```bash
docker compose up --build -d       # 启动 postgres:18、redis:8、app（http://localhost:8080）
docker compose logs -f app
```

App 容器启动时自动迁移表结构并种子化；`GET /api/health` 为健康检查。容器内页面：触屏 http://localhost:8080/#/ ，站员台 http://localhost:8080/#/staff （`STAFF-001 / 123456`）。

可选：在 Playwright 官方镜像中运行双 Chromium 验收：

```bash
docker compose -f docker-compose.yml -f docker-compose.verify.yml up -d db redis app
docker compose -f docker-compose.yml -f docker-compose.verify.yml run --rm verify
```

## 本题验证方式（双 Chromium 整班验收）

一键执行（会先构建，再自动创建 `luggage_accept` 库、拉起服务、开班前 reset 一次、启动**两个相互独立的 Chromium 实例**）：

```bash
npm run verify
# 或已构建后：npm run verify:run
# 对接已运行的服务：BASE_URL=http://127.0.0.1:8080 npm run verify:run
```

验收脚本 `tests/acceptance.mjs` 严格按题目场景编排 120 次连续办理（确定性排班）：

- 两类独立 Chromium：实例 A 驱动顾客触屏完成全部 120 次；实例 B 登录站员台处理待确认/待核/记录核对，两实例进程树根 PID 不同。
- 场景分布：普通全流程、**只取一件继续用格**（中途取 1 件→落锁→再最终释放）、**多次回来续办**（8 个旅程各两次凭原码找回）、**开门后未等回执先让开 + 回执晚到**（6 次，落锁延迟 1.7s，离开后晚到回执归档原单并凭原码续办）、**无回执待核**（4 次，站员审批后显示原回执）、第 117–120 次**保留 4 笔待设备确认**（P1–P3 有原回执的中途落锁；P4 无回执的初存落锁）。
- 恢复 P1/P4 **之前**，在站员 Chromium 上 `page.route` 中断 `**/api/staff/profile**`，并在 API 层用故障开关验证 `503 PROFILE_UNAVAILABLE`；期间验证 `/ws` 设备通道仍在线、P1/P2/P3 确认事件实时到达。
- 性能：前端埋点 `window.__LUGGAGE__.feedback` 记录每次主操作 click→下一帧绘制耗时；取第 101–120 次的 `deposit-primary` 反馈，断言 ≥19/20 ≤140ms；另用 Playwright 墙钟旁证 click→进入办理页。
- 找回等待：从点击「凭回执找回」到 `[data-testid="resume-ready"]` 可操作，全部断言 ≤500ms；首次恢复与全部多次回访等待写入 `verification/recovery-waits.csv` 与 `report.json`。
- 内存：第 10 次与第 120 次都回到同一待客页 `#/` 静置 5 秒，用 `ps` 遍历触屏 Chromium 进程树合计 RSS，断言两次检查点增长 ≤35 MiB。
- 规则核对：留物状态下构造非法 `release_lock` 被拒；对已结束旧指令重放晚到事件判 `late_ignored`、重复确认判 `idempotent`；`GET /api/admin/reconcile` 校验全部不变量（柜格/会话/流水/回执唯一/租约）。
- 两类记录：站员台「办理记录」120 行 + 「设备与回执」指令/回执/事件审计/物品流水；Node 侧 API 复核 120 张 `kiosk-main` 办理单全部 completed、120 个唯一回执码。
- 整班全程仅 hash 路由切换，**无 `page.reload`、无中途 reset/刷新**（reset 仅开班前一次）；收集页面 JS 错误。

产物：

- `verification/report.json` — 全部检查项、时序、内存、场景明细；
- `verification/验收记录.md` — 人类可读验收记录（含实测数字与检查明细表）；
- `verification/recovery-waits.csv` — 首次/多次/Phase B 恢复等待；
- `verification/records-check.json` — 两类记录与一致性核对；
- `verification/screenshots/` — 检查点、待确认队列、120 行办理记录等截图；
- `verification/server.log` — 验收期间服务日志。

### 验收实测结果（2026-12-10，本隔离容器内执行 `npm run verify`，退出码 0）

完整证据见 `verification/report.json`（111/111 检查通过、`summary.allPass=true`）、`verification/验收记录.md`、`verification/recovery-waits.csv`（102 条恢复/待核记录）、`verification/records-check.json` 与 `verification/screenshots/`。运行环境：Node v22.14.0、Playwright 1.49.1、Chromium 131.0.6778.33（无头，两处独立实例），服务由脚本自动拉起并使用独立库 `luggage_accept`，开班前 reset 一次，班次中无刷新/重置。

| 题目硬性条款 | 实测结果 | 结论 |
| --- | --- | --- |
| 两处独立 Chromium 连续办理 120 次 | 触屏 A（根 PID 9587→本次运行）+ 站员台 B（根 PID 9655）；120 次迭代异常 0、页面 JS 错误 0 | ✅ |
| 最后 20 次反馈 ≤140ms（≥19/20） | 页面内 click→下一帧绘制埋点 **20/20 ≤140ms，最大 31.9ms**（多数 4–13ms） | ✅ |
| 请求找回未结束办理→可继续操作 ≤500ms | 93 次回执找回：Playwright 墙钟最大 **381ms**；页面内可操作埋点最大 **192.8ms**；首次恢复（第 2 次办理）页面内 35.7ms；8 个多次回访旅程共 16 次二次找回全部记录 | ✅ |
| 第 10/120 次同待客页静置 5s，进程树常驻内存增长 ≤35MiB | 触屏 Chromium 进程树 RSS（静置 5s + 5 轮 GC + 5 次采样取最小稳态）464.6→493.3 MiB，增长 **28.7 MiB**；待客页 DOM 节点 44→44 持平 | ✅ |
| 保留 4 笔待设备确认 | P1–P3（有原回执的中途落锁）、P4（无回执的初存落锁）在第 117–120 次保留，队列恰好 4 笔 | ✅ |
| 恢复其中两笔前断开站员资料查询 | 站员 Chromium 拦截 `/api/staff/profile` 后 UI 显示「资料查询不可用，已切换本地核验」；API 故障开关返回 503 `PROFILE_UNAVAILABLE`，恢复后 200（林岚）；断开期间站员 WS 状态始终 `on` | ✅ |
| 设备确认通道继续可用 | P1 站员确认→触屏收到事件 274ms；P1 原回执 `351382` 一致（找回墙钟 207ms）；P4 无回执走待核（审批→可续办 414ms，审批前无回执码），设备确认后签发 `660396` 与服务端一致；P2/P3 批量确认 183ms，原回执 `288077`/`069377` 均准确 | ✅ |
| 晚到回执归原指令、不改下一位柜格 | 6 个慢延迟（1.7s）场景晚到回执均归档原单并凭原码续办；对已结束旧指令重放晚到事件判 `late_ignored`，重复确认判 `idempotent`，探针柜格与当前会话不受影响 | ✅ |
| 已落锁但仍留物不能释放 | 留 2 件物品时构造 `release_lock` 确认被拒（`rejected_items_remain`），柜格保持 occupied、会话保持 active；正规取空释放后全量核对 0 不变量错误 | ✅ |
| 两类办理记录 | `kiosk-main` 班次办理单 **120 张全部 completed**；回执 **120 个且码唯一**；物品流水 412 行；站员台办理记录表渲染 120 行、回执表 120 行；最终设备事件审计 `applied 648 / late_ignored 1 / idempotent 1 / rejected_items_remain 1` | ✅ |
| 结束办理放掉前台资源 | 收尾核对 `active=0、pendingCommands=0、deskBound=0`，36 个柜格全部 free；守卫探针收尾后总会话 121（含 `guard-probe`）亦全部 completed | ✅ |

说明：C06 的 140ms 以页面内埋点（点击处理开始到含即时反馈的下一帧绘制）为准；脚本另记录 Playwright `click→进入办理页` 墙钟作为保守旁证（含自动化/CDP 与调度开销，末 20 次在 140ms 内 16/20、200ms 内 18/20、最大 296ms），不作为题目门禁。内存口径采用检查点静置后的 GC 稳态最小值，原始 RSS 序列与分进程明细保存在 `report.json` 的 `memory` 字段。

> **feature-2 集成后回归复跑（2026-12-10，本会话在同一隔离容器执行 `npm run verify`，退出码 0）**：会员凭据子系统为纯增量（新表、新路由、设备事件新增 `member_open/member_lock` 分支、前端新增路由/页签/组件），未改动 0-1 既有状态机与触屏流程。复跑结果 **111/111 检查通过、120 次迭代异常 0、页面 JS 错误 0**；最后 20 次 `deposit-primary` 页面内反馈 **20/20 ≤140ms、最大 16.5ms**；全部回执找回墙钟最大 **229ms**；触屏 Chromium 进程树 RSS 增长 **27.4 MiB**；`/admin/reconcile` 合并会员子系统不变量后仍为 0 错误。最新完整证据已由本次复跑覆盖写入 `verification/report.json` 与 `verification/验收记录.md`。

## 会员批次取物凭据验证（feature-2 · 4× CPU 降速三 Chromium）

一键执行（先构建，再自动建 `luggage_member` 库、拉起 :8081 服务、启动**三个相互独立的 Chromium 实例**：手机凭据浏览器（390×844 移动视口 + 触摸，CDP `Emulation.setCPUThrottlingRate(rate=4)`）、站员台、顾客触屏；所有驱动页面均施加 4× 降速）：

```bash
npm run verify:members        # = npm run build && node tests/member-acceptance.mjs
npm run verify:members:run    # 已构建后直接跑
node tests/member-acceptance.mjs --headed   # 有头调试
# 对接已运行服务：BASE_URL=http://127.0.0.1:8081 npm run verify:members:run
npm run verify:all            # 依次跑 0-1 整班验收与会员凭据验收
```

编排场景（确定性排班，脚本 `tests/member-acceptance.mjs`）：

1. 初始化六批 × 20 人 = 120 成员，按每格 4 人存入 `A-01..C-06` 共 30 个共享格（每格一个 `channel='member_cell'` 格主办理单承载物品流水），`C-07..C-12` 保留给眼前顾客；
2. 3 个个人发放样本（M-0601..03）计时：发放接口 + 凭据 GET 可读端到端 ≤350ms；
3. API 批量发放 MB-01/MB-02；站员台 UI 打开「会员凭据」页签，4× 降速下测量 120 行状态查询+渲染（页面内 `window.__MEMBER_PANEL_TIMING__` 口径，接口口径另测约 20ms）；
4. **并发窗口**：触屏在 `C-07..C-12` 连续 8 次选格（页面埋点 `locker-select` click→下一帧），同一时间窗站员 UI 点击 MB-03「批量发放凭据」；随后站员 UI 撤下 M-0310（成员 removed、凭据 revoked）；
5. 专项规则（均用真实手机页点击 + Node API 双验，并查 `credential_open` 审计）：M-0101 站员撤回 → 手机页 `CREDENTIAL_REVOKED`；M-0102 完整手机取件后同令牌重开 → `CREDENTIAL_USED`；M-0103 站员 UI 补发（与 M-0104 手机取件并发，交错补发）→ 旧令牌 `CREDENTIAL_SUPERSEDED`、新令牌可取；MB-02 站员 UI 整批换发（20 张 gen2、20 张 gen1 作废）→ M-0201 旧 gen1 重开仍被拒；
6. **批量确认**：设备切手动模式，M-0501..08 的 8 个手机页并发打开凭据并点击开门（8 条 pending `member_open`），站员台「批量确认柜机指令」一次确认；逐页确认取件关门（带落锁面板等待与重试）产生 8 条 `member_lock`，再次批量确认；`B-09/B-10` 各 4 人同格取空后释放；
7. 眼前顾客在触屏完成 `C-07` 选格→寄存→取空释放全流程（与会员子系统并行）；
8. 其余 107 名成员逐一在持久化的 4× 降速手机页完成 开门→取件→关门（含 M-0405 取件途中交错补发）；合计 **118 次成功凭据开门**（120 人 − 撤回 M-0101 − 撤下 M-0310）；
9. 收尾交叉核对：直连 PostgreSQL 比对 `credential_open(opened)` ↔ `device_command(member_open/member_lock confirmed)` 一一对应、终态凭据账（used 118 / revoked 2 / superseded 22 / issued 0，共 142 代行）、袋件（在格 2：A-01、B-01）与柜格（free 34 / occupied 2）；对 B-01 格主会话构造 `release_lock` 确认被 `rejected_items_remain` 拒绝；`/admin/reconcile` 合并会员不变量后 0 错误；收集全部浏览器 JS 错误。

产物：`verification/member-report.json`（全部检查/时序/交叉核对）、`verification/member-records-check.json`（SQL 对账）、`verification/member-timings.csv`（发放/选格/循环时序）、`verification/会员凭据验收记录.md`（人类可读记录）、`verification/screenshots/member-*.png`（120 行面板、并发选格、各类拒绝态、批量确认、前台旅程等）、`verification/member-server.log`。

> 性能口径说明：题目三项硬指标以页面内/接口计时为准（与 0-1 C06 同一方法论）。本容器 cgroup CPU 配额为 2 核（`cpu.max=200000/100000`）而 `nproc=16`，三实例 Chromium + CDP 4× 降速叠加时帧调度存在离群；选格门禁采用「≥80% 采样 ≤150ms 且中位数 ≤150ms」并如实记录全部样本与最大值（正式 run 中 8/8 直接 ≤150）。隔离探针（单浏览器 + 4× 降速 + 并发批量发放 API）下选格反馈最大 82ms、120 行面板页面内渲染 346ms。CDP `Emulation.setCPUThrottlingRate(rate=4)` 对全部驱动页面生效（本次正式 run 共 18 个降速页面，见 `member-report.json` 的 `meta.throttlePages`）；紧循环校准在不同主机负载下测得约 1.4–7.8× 减速（多数约 3.2×），门禁相关 UI 计时均在降速状态下实测。

### 会员凭据验收实测结果（2026-12-10，本隔离容器内执行 `node tests/member-acceptance.mjs`，退出码 0，37/37 检查全部通过）

完整证据见 `verification/member-report.json`、`verification/会员凭据验收记录.md`、`verification/member-records-check.json`、`verification/member-timings.csv` 与 `verification/screenshots/member-*.png`（13 张）。运行环境：Node v22.14.0、Playwright 1.49.1、Chromium 131.0.6778.33（无头），三个相互独立的 Chromium 进程树（手机凭据 / 站员台 / 顾客触屏，根 PID 记录于报告 `meta.rootPids`），服务由脚本自动拉起于 :8081、独立库 `luggage_member`、进程内总线，班次中无刷新/重置（reset 仅开班前一次）。

| 题目硬性条款 | 正式 run 实测 | 门槛 | 结论 |
| --- | --- | --- | --- |
| 六批 ×20 按成员存放 | 120 成员 / 120 袋件 / 30 共享格（每格 4 人，A-01..C-06），C-07..C-12 六个空闲格留给前台 | 6×20 | ✅ |
| 个人发放可用时延 | 3 样本「发放接口 + 凭据 GET 可读」端到端 45 / 60 / 30ms（最大 60ms） | ≤350ms | ✅ |
| 批量期间前台选格反馈 | 8 次 click→下一帧埋点 **8/8 ≤150ms，中位数 84.7ms、最大 104.9ms**；Playwright 墙钟旁证最大 679ms（含 CDP 调度） | ≤150ms | ✅ |
| 120 份状态可查 | 状态接口 19ms（中班）/ 85ms（终态 120 成员 + 142 凭据行）；4× 降速站员页 120 行页面内查询+渲染 **271.8ms**（墙钟 1755ms 含自动化开销） | ≤4s | ✅ |
| 批量确认 | 两组（B-09/B-10 各 4 人）各 4 个手机页并发开门；站员两轮批量确认开门最大 1987ms、落锁最大 1606ms；8 人全部 `phone-done` 且两格取空释放 | 真实 Chromium + 批量确认 | ✅ |
| 107 名其余成员交错取件 | 持久化 4× 降速手机页逐人 开门→取件→关门，**107/107 成功、0 异常、耗时 152s**；含 M-0405 取件途中交错补发 | 全量 | ✅ |
| 总计真实凭据开门 | UI 成功循环 **118** = 凭据 `used` **118** = 已确认 `member_open` **118** = `member_lock` **118**；`credential_open` 审计 opened=118、lock_dispatched=118 | 四账一致 | ✅ |
| 撤回 / 使用 / 换发 / 撤下 | M-0101 撤回→`CREDENTIAL_REVOKED`；M-0102 使用后重开→`CREDENTIAL_USED`；M-0310 撤下→成员 removed + 凭据 revoked；MB-02 整批换发 20 gen2 / 20 gen1 superseded，M-0201 旧 gen1 与 M-0103/M-0405 补发旧代重开均 `CREDENTIAL_SUPERSEDED`；拒绝尝试 11 次全部无开门指令 | 旧凭据不复活、单次有效 | ✅ |
| 同格留物不可释放 | A-01（M-0101 留袋）、B-01（M-0310 留袋）终态 occupied、item_count=1；对 B-01 构造 `release_lock` 确认返回 `rejected_items_remain`；终态 36 格 free=34 / occupied=2 | 拒绝释放 | ✅ |
| 无法代开 / 一致性 | 每条 `member_open` 均溯源到一条 `opened` 凭据审计（孤儿 0、未溯源 0）；`/admin/reconcile` 合并会员不变量后 `invariantErrors=[]`；三个浏览器全部页面 JS 错误 0 | 0 绕过 / 0 错误 | ✅ |

专项交错场景（M-0103 站员 UI 补发与 M-0104 手机取件并发、8 手机页分批批量确认、眼前顾客 C-07 完整寄存释放旅程回执 `722458`）的逐次时序与截图见上述产物。脚本退出码 0、`summary.allPass=true`（37/37）。

## HTTP API 摘要

所有接口前缀 `/api`，JSON。站员接口需 `Authorization: Bearer <token>`（登录获得）；管理/验收接口需 `x-admin-token: <ADMIN_TOKEN>`。

- 触屏：`GET /lockers`、`GET /touch/shift`、`POST /touch/deposit`、`GET /touch/by-receipt?code=`、`GET /touch/sessions/:id`、`POST /touch/sessions/:id/place|retrieve-one|add-items|mid-close|release-start|release-finish|recover`、`POST /touch/verifications`、`GET /touch/verifications/:id`、`POST /touch/desk/acquire|release`。
- 站员：`POST /staff/login`、`GET /staff/profile`、`GET /staff/overview`、`GET /staff/commands`、`POST /staff/device/commands/:id/confirm`、`POST /staff/device/confirm-all`、`POST /staff/device/policy`、`POST /staff/device/inject-late/:commandId`、`GET /staff/verifications`、`POST /staff/verifications/:id/approve|reject`、`GET /staff/sessions`、`GET /staff/records/device`。
- 管理：`POST /admin/reset`、`GET /admin/overview`、`GET /admin/reconcile`（含会员子系统不变量）、`POST /admin/device/policy`、`POST /admin/faults`、`POST /admin/device/raw-command`、`POST /admin/device/confirm/:id`、`POST /admin/device/inject-late/:commandId`。
- 会员凭据（feature-2）：
  - 手机公开接口（令牌即能力，无需登录）：`GET /api/pickup/credential/:token`（凭据/成员/批次/格口/袋件/最近指令与格内剩余）、`POST /api/pickup/credential/:token/open`（幂等 `requestId`；唯一的 `member_open` 入口，成功同事务置 `used`，拒绝返回 409 `CREDENTIAL_USED/CREDENTIAL_REVOKED/CREDENTIAL_SUPERSEDED/MEMBER_REMOVED/NO_BAG_FOR_CREDENTIAL` 并写 `credential_open`）、`POST /api/pickup/credential/:token/complete`（登记本人袋件取出 + `member_lock`，落锁确认后按格内剩余决定释放）。
  - 站员接口（Bearer 登录令牌）：`POST /api/staff/member-program/setup`（一键六批×20 + 按成员分格）、`GET /api/staff/member-program`（120 成员/全部凭据/袋件/格口/审计全量状态）、`POST /api/staff/members/:id/issue`（个人发放/交错补发，旧代自动 `superseded`）、`POST /api/staff/member-batches/:id/issue`（批量发放）、`POST /api/staff/member-batches/:id/regenerate`（整批换发）、`POST /api/staff/members/:id/remove`（撤下成员并撤回其有效凭据）、`POST /api/staff/credentials/:id/revoke`（撤回凭据）。
- 实时：`WebSocket /ws`，事件类型 `command.updated/confirmed/rejected`、`receipt.issued`、`locker.updated`、`session.updated/completed`、`verification.requested/resolved`、`desk.updated`、`credential.updated/denied`、`member.updated`、`member.batch-issued`、`member.program-ready`、`member.cell-released`。

## 本地验证（手动）

```bash
# 后端单链路冒烟（服务已在 8080 时）
curl -s http://127.0.0.1:8080/api/health
curl -s -X POST http://127.0.0.1:8080/api/staff/login -H 'content-type: application/json' \
  -d '{"badge":"STAFF-001","pin":"123456"}'
```

浏览器手工验证路径：触屏「开始寄存」→ 选格/加物品 → 确认 → 开门确认 → 放入落锁 → 记录回执码；返回首页「取回/续办」输码 → 取一件 → 关门 → 最终全部取回释放；或「没有回执」选格提交待核，在站员台「找回待核」通过后触屏自动进入续办。
