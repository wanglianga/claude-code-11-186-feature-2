// 数据库结构与种子数据。所有状态以 PostgreSQL 为事实来源；
// 设备指令/回执/物品流水全部落表，保证晚到回执可按原指令归属、两类办理记录可核对。

export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS staff (
  badge      TEXT PRIMARY KEY,
  name       TEXT NOT NULL,
  role       TEXT NOT NULL DEFAULT 'station_agent',
  pin_sha    TEXT NOT NULL,
  shift      TEXT NOT NULL DEFAULT 'day',
  active     BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS locker (
  id                 TEXT PRIMARY KEY,          -- 柜格编号，如 A-01
  zone               TEXT NOT NULL,
  size               TEXT NOT NULL CHECK (size IN ('S','M','L')),
  status             TEXT NOT NULL DEFAULT 'free'
                     CHECK (status IN ('free','occupied','maintenance')),
  door_state         TEXT NOT NULL DEFAULT 'closed' CHECK (door_state IN ('open','closed')),
  lock_state         TEXT NOT NULL DEFAULT 'locked' CHECK (lock_state IN ('locked','unlocked')),
  item_count         INTEGER NOT NULL DEFAULT 0 CHECK (item_count >= 0),
  current_session_id TEXT,
  version            INTEGER NOT NULL DEFAULT 0,
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_locker_status ON locker(status);

CREATE SEQUENCE IF NOT EXISTS session_seq START 1;

CREATE TABLE IF NOT EXISTS session (
  id                  TEXT PRIMARY KEY,         -- 办理单号 LS-YYYYMMDD-####
  seq                 INTEGER NOT NULL DEFAULT nextval('session_seq'),
  touch_id            TEXT NOT NULL,            -- 发起办理的触屏终端
  channel             TEXT NOT NULL DEFAULT 'touch',
  locker_id           TEXT NOT NULL REFERENCES locker(id),
  status              TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','completed')),
  receipt_code        TEXT UNIQUE,              -- 原回执码；无回执时为 NULL（走待核）
  receipt_state       TEXT NOT NULL DEFAULT 'none' CHECK (receipt_state IN ('none','issued')),
  item_count          INTEGER NOT NULL DEFAULT 0,
  visit_count         INTEGER NOT NULL DEFAULT 1,
  resume_count        INTEGER NOT NULL DEFAULT 0,
  first_recovered_at  TIMESTAMPTZ,
  client_request_id   TEXT UNIQUE,
  note                TEXT NOT NULL DEFAULT '',
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at        TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_session_status ON session(status);
CREATE INDEX IF NOT EXISTS idx_session_touch  ON session(touch_id);
CREATE INDEX IF NOT EXISTS idx_session_locker ON session(locker_id);

CREATE TABLE IF NOT EXISTS device_command (
  id                TEXT PRIMARY KEY,            -- 指令 id（UUID）
  client_request_id TEXT NOT NULL UNIQUE,       -- 客户端幂等键
  session_id        TEXT NOT NULL REFERENCES session(id),
  locker_id         TEXT NOT NULL REFERENCES locker(id),
  seq               INTEGER NOT NULL,            -- 同一办理单内单调递增
  stage             TEXT NOT NULL,              -- deposit_open/deposit_lock/mid_open/mid_lock/release_open/release_lock
  kind              TEXT NOT NULL CHECK (kind IN ('OPEN','LOCK')),
  status            TEXT NOT NULL DEFAULT 'pending'
                    CHECK (status IN ('pending','confirmed','rejected')),
  result            JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  confirmed_at      TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_cmd_session  ON device_command(session_id);
CREATE INDEX IF NOT EXISTS idx_cmd_pending  ON device_command(status) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS idx_cmd_locker   ON device_command(locker_id);

CREATE TABLE IF NOT EXISTS receipt (
  id         TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES session(id),
  command_id TEXT REFERENCES device_command(id),
  code       TEXT NOT NULL UNIQUE,              -- 回执/取件码
  kind       TEXT NOT NULL DEFAULT 'deposit' CHECK (kind IN ('deposit')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_receipt_session ON receipt(session_id);

CREATE TABLE IF NOT EXISTS item_ledger (
  id          BIGSERIAL PRIMARY KEY,
  session_id  TEXT NOT NULL REFERENCES session(id),
  seq         INTEGER NOT NULL,
  action      TEXT NOT NULL CHECK (action IN ('deposit','retrieve_one','add','retrieve_all')),
  item_name   TEXT NOT NULL,
  qty         INTEGER NOT NULL CHECK (qty > 0),
  qty_after   INTEGER NOT NULL CHECK (qty_after >= 0),
  operator    TEXT NOT NULL DEFAULT 'customer',
  command_id  TEXT REFERENCES device_command(id),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_ledger_session ON item_ledger(session_id);

CREATE TABLE IF NOT EXISTS verification_request (
  id           TEXT PRIMARY KEY,                -- VR-xxxx
  session_id   TEXT NOT NULL REFERENCES session(id),
  touch_id     TEXT NOT NULL,
  locker_id    TEXT NOT NULL REFERENCES locker(id),
  hint         TEXT NOT NULL DEFAULT '',
  status       TEXT NOT NULL DEFAULT 'pending'
               CHECK (status IN ('pending','approved','rejected')),
  handled_by   TEXT,
  handled_note TEXT NOT NULL DEFAULT '',
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  handled_at   TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_verify_status ON verification_request(status);

-- 前台工位资源租约：触屏离开/办理结束即释放，未结束办理仍可被找回
CREATE TABLE IF NOT EXISTS desk_lease (
  touch_id       TEXT PRIMARY KEY,
  session_id     TEXT,
  acquired_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  released_at    TIMESTAMPTZ,
  release_reason TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS desk_event (
  id         BIGSERIAL PRIMARY KEY,
  touch_id   TEXT NOT NULL,
  session_id TEXT,
  event      TEXT NOT NULL CHECK (event IN ('acquire','release')),
  reason     TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS staff_token (
  token      TEXT PRIMARY KEY,
  badge      TEXT NOT NULL REFERENCES staff(badge),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL DEFAULT now() + interval '12 hours'
);

-- 设备通道全部入站事件审计：晚到/重复回执的归属判定依据
CREATE TABLE IF NOT EXISTS device_event_log (
  id         BIGSERIAL PRIMARY KEY,
  event_id   TEXT NOT NULL,
  command_id TEXT,
  session_id TEXT,
  locker_id  TEXT,
  stage      TEXT,
  outcome    TEXT NOT NULL,   -- applied | idempotent | late_ignored | unknown_command | rejected_items_remain
  detail     TEXT NOT NULL DEFAULT '',
  payload    JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_eventlog_cmd ON device_event_log(command_id);

-- ================= 会员批次取物凭据（feature-2） =================
-- 活动分六批、每批 20 名成员；成员袋件按成员登记到柜格，同一格可混放多名成员袋件。
CREATE TABLE IF NOT EXISTS member_batch (
  id            TEXT PRIMARY KEY,              -- MB-01 .. MB-06
  seq           INTEGER NOT NULL UNIQUE,      -- 批次序号 1..6
  name          TEXT NOT NULL,                -- 第一批 … 第六批
  member_count  INTEGER NOT NULL DEFAULT 20,
  status        TEXT NOT NULL DEFAULT 'created'
                CHECK (status IN ('created','issued')),
  issued_at     TIMESTAMPTZ,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS member (
  id          TEXT PRIMARY KEY,               -- M-0101（批 01 第 01 人）
  batch_id    TEXT NOT NULL REFERENCES member_batch(id),
  seq         INTEGER NOT NULL,               -- 批内序号 1..20
  name        TEXT NOT NULL,
  phone_label TEXT NOT NULL DEFAULT '',       -- 手机尾号等展示标记
  status      TEXT NOT NULL DEFAULT 'active'
              CHECK (status IN ('active','removed','picked')),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (batch_id, seq)
);
CREATE INDEX IF NOT EXISTS idx_member_batch ON member(batch_id);
CREATE INDEX IF NOT EXISTS idx_member_status ON member(status);

-- 成员袋件：按成员存放；格口聚合以本表 status='stored' 为唯一依据
CREATE TABLE IF NOT EXISTS member_bag (
  id          TEXT PRIMARY KEY,               -- MBAG_…
  member_id   TEXT NOT NULL REFERENCES member(id),
  batch_id    TEXT NOT NULL REFERENCES member_batch(id),
  locker_id   TEXT NOT NULL REFERENCES locker(id),
  name        TEXT NOT NULL,
  qty         INTEGER NOT NULL DEFAULT 1 CHECK (qty > 0),
  status      TEXT NOT NULL DEFAULT 'stored' CHECK (status IN ('stored','retrieved')),
  stored_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  retrieved_at TIMESTAMPTZ,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_bag_locker ON member_bag(locker_id);
CREATE INDEX IF NOT EXISTS idx_bag_member ON member_bag(member_id);
CREATE INDEX IF NOT EXISTS idx_bag_stored ON member_bag(locker_id, status);

-- 取物凭据：手机 URL 令牌即能力凭证；每人每次补发产生新代数，旧凭据作废且不被批次更新复活
CREATE TABLE IF NOT EXISTS credential (
  id                    TEXT PRIMARY KEY,     -- CR_…
  token                 TEXT NOT NULL UNIQUE, -- 手机可开凭据令牌（URL 中携带）
  code                  TEXT NOT NULL UNIQUE, -- 6 位展示取件码
  member_id             TEXT NOT NULL REFERENCES member(id),
  batch_id              TEXT NOT NULL REFERENCES member_batch(id),
  generation            INTEGER NOT NULL DEFAULT 1,
  status                TEXT NOT NULL DEFAULT 'issued'
                        CHECK (status IN ('issued','used','revoked','superseded')),
  issue_kind            TEXT NOT NULL DEFAULT 'batch'
                        CHECK (issue_kind IN ('single','batch','reissue','regenerate')),
  issued_by             TEXT NOT NULL DEFAULT 'staff',
  issued_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
  used_at               TIMESTAMPTZ,
  revoked_at            TIMESTAMPTZ,
  revoke_reason         TEXT NOT NULL DEFAULT '',
  open_count            INTEGER NOT NULL DEFAULT 0,
  last_open_at          TIMESTAMPTZ,
  last_open_command_id  TEXT,
  last_lock_command_id  TEXT,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (member_id, generation)
);
CREATE INDEX IF NOT EXISTS idx_cred_member ON credential(member_id);
CREATE INDEX IF NOT EXISTS idx_cred_batch ON credential(batch_id);
CREATE INDEX IF NOT EXISTS idx_cred_status ON credential(status);
CREATE INDEX IF NOT EXISTS idx_cred_token ON credential(token);

-- 凭据每次开门尝试审计：成功尝试必关联真实 device_command（member_open），拒绝尝试留痕但不产生指令
CREATE TABLE IF NOT EXISTS credential_open (
  id            BIGSERIAL PRIMARY KEY,
  credential_id TEXT NOT NULL REFERENCES credential(id),
  member_id     TEXT NOT NULL,
  locker_id     TEXT NOT NULL,
  attempt       TEXT NOT NULL DEFAULT 'open' CHECK (attempt IN ('open','close')),
  outcome       TEXT NOT NULL,   -- opened | lock_dispatched | denied_used | denied_revoked | denied_superseded | denied_removed | denied_no_bag | not_found
  command_id    TEXT,
  detail        TEXT NOT NULL DEFAULT '',
  latency_ms    INTEGER,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_copen_cred ON credential_open(credential_id);
CREATE INDEX IF NOT EXISTS idx_copen_cmd ON credential_open(command_id);
`;

// 36 个柜格：A 区偏小件、B 区中件、C 区混合
const LOCKER_PATTERN: Array<'S' | 'M' | 'L'> = [
  'S', 'S', 'M', 'M', 'S', 'M', 'L', 'M', 'S', 'L', 'M', 'L',
];

export function seedLockers(): Array<{ id: string; zone: string; size: 'S' | 'M' | 'L' }> {
  const rows: Array<{ id: string; zone: string; size: 'S' | 'M' | 'L' }> = [];
  for (const zone of ['A', 'B', 'C']) {
    for (let i = 1; i <= 12; i++) {
      rows.push({ id: `${zone}-${String(i).padStart(2, '0')}`, zone, size: LOCKER_PATTERN[i - 1] });
    }
  }
  return rows;
}

// 演示账号：STAFF-001 / 123456（值班站员 林岚），STAFF-002 / 123456（周野）
export const SEED_STAFF = [
  { badge: 'STAFF-001', name: '林岚', role: '值班站员', shift: 'day', pin: '123456' },
  { badge: 'STAFF-002', name: '周野', role: '站员', shift: 'day', pin: '123456' },
];

export const PIN_SALT = 'luggage-station-local-sim-v1';

export function pinSha(pin: string): string {
  // 仅用于本地模拟演示；生产应使用带盐慢哈希
  const { createHash } = require('node:crypto') as typeof import('node:crypto');
  return createHash('sha256').update(`${PIN_SALT}::${pin}`).digest('hex');
}
