// 会员批次取物凭据子系统（feature-2）。
//
// 业务约束（题目硬性条款）：
//  - 六批 × 20 人，按成员把袋件存入共享柜格（每格 4 名成员）；
//  - 每人只可凭本人手机凭据取物；member_open 开门指令只能由有效凭据触发，站员台没有代开入口；
//  - 凭据一旦用于开门即置 used（单次有效）；撤回 revoked / 补发或整批换发后旧凭据 superseded，
//    批次更新不会让旧凭据重新生效；
//  - 同格仍有其他成员袋件时，member_lock 确认后柜格保持 occupied；全部取空才释放；
//  - 所有开门仍走同一 device_command + applyDeviceEvent 通道，凭据开门记录与真实开门指令一一对应。

import { randomBytes, randomInt } from 'node:crypto';
import type { Pool } from 'pg';
import { withTx, todayStamp } from './db';
import { httpError, newId, commandDTO, lockerDTO } from './domain';
import { seedLockers } from './schema';
import type { Broker } from './bus';

// ---------- 确定性排班：6 批 × 20 人，每 4 人共用一格，占用前 30 个柜格 ----------
export const PROGRAM_BATCHES = 6;
export const PROGRAM_PER_BATCH = 20;
export const PROGRAM_PER_CELL = 4;
const CN_NUM = ['一', '二', '三', '四', '五', '六'];
const BAG_NAMES = ['活动袋', '资料袋', '伴手礼', '外套'];

export function batchIdOf(b: number): string {
  return `MB-${String(b).padStart(2, '0')}`;
}
export function memberIdOf(b: number, s: number): string {
  return `M-${String(b).padStart(2, '0')}${String(s).padStart(2, '0')}`;
}

// 与 schema.seedLockers 同序：A-01..A-12, B-01..B-12, C-01..C-12
export const PROGRAM_CELLS: string[] = seedLockers()
  .map((l) => l.id)
  .slice(0, (PROGRAM_BATCHES * PROGRAM_PER_BATCH) / PROGRAM_PER_CELL); // 30 格

export function cellOfMember(batchSeq: number, memberSeq: number): string {
  const cellIndex = (batchSeq - 1) * (PROGRAM_PER_BATCH / PROGRAM_PER_CELL)
    + Math.floor((memberSeq - 1) / PROGRAM_PER_CELL);
  const cell = PROGRAM_CELLS[cellIndex];
  if (!cell) throw new Error(`cell plan overflow for batch ${batchSeq} member ${memberSeq}`);
  return cell;
}

export const phonePathOf = (token: string): string => `/#/m/${token}`;

// ---------- DTO ----------
export const batchDTO = (r: any, counts?: any) => ({
  id: r.id, seq: r.seq, name: r.name, memberCount: r.member_count,
  status: r.status, issuedAt: r.issued_at ?? null, createdAt: r.created_at,
  counts: counts ?? null,
});
export const memberDTO = (r: any) => ({
  id: r.id, batchId: r.batch_id, seq: r.seq, name: r.name,
  phoneLabel: r.phone_label ?? '', status: r.status, createdAt: r.created_at,
});
export const bagDTO = (r: any) => ({
  id: r.id, memberId: r.member_id, batchId: r.batch_id, lockerId: r.locker_id,
  name: r.name, qty: r.qty, status: r.status,
  storedAt: r.stored_at, retrievedAt: r.retrieved_at ?? null,
});
export const credentialDTO = (r: any) => ({
  id: r.id, token: r.token, code: r.code, memberId: r.member_id, batchId: r.batch_id,
  generation: r.generation, status: r.status, issueKind: r.issue_kind, issuedBy: r.issued_by,
  issuedAt: r.issued_at, usedAt: r.used_at ?? null, revokedAt: r.revoked_at ?? null,
  revokeReason: r.revoke_reason ?? '', openCount: r.open_count,
  lastOpenAt: r.last_open_at ?? null, lastOpenCommandId: r.last_open_command_id ?? null,
  lastLockCommandId: r.last_lock_command_id ?? null,
  phonePath: phonePathOf(r.token),
});
export const openLogDTO = (r: any) => ({
  id: r.id, credentialId: r.credential_id, memberId: r.member_id, lockerId: r.locker_id,
  attempt: r.attempt, outcome: r.outcome, commandId: r.command_id ?? null,
  detail: r.detail, latencyMs: r.latency_ms ?? null, createdAt: r.created_at,
});

async function uniqueCredentialCode(client: any): Promise<string> {
  for (let i = 0; i < 12; i++) {
    const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
    const ex = await client.query('SELECT 1 FROM credential WHERE code=$1', [code]);
    if (ex.rowCount === 0) return code;
  }
  return `C${randomInt(1_000_000, 9_999_999)}`;
}

function publish(broker: Broker, type: string, payload: Record<string, unknown>) {
  broker.publish({ type, ...payload });
}

// 为成员创建新一代凭据，并把该成员此前仍 issued 的旧凭据置为 superseded
async function insertCredential(
  client: any,
  p: { member: any; batchId: string; issueKind: 'single' | 'batch' | 'reissue' | 'regenerate'; issuedBy: string },
): Promise<any> {
  const genRow = await client.query(
    'SELECT COALESCE(MAX(generation),0)+1 AS n FROM credential WHERE member_id=$1',
    [p.member.id],
  );
  const generation = genRow.rows[0].n as number;
  const token = randomBytes(18).toString('hex');
  const code = await uniqueCredentialCode(client);
  const id = newId('cr');
  const r = await client.query(
    `INSERT INTO credential(id, token, code, member_id, batch_id, generation, status, issue_kind, issued_by)
     VALUES ($1,$2,$3,$4,$5,$6,'issued',$7,$8) RETURNING *`,
    [id, token, code, p.member.id, p.batchId, generation, p.issueKind, p.issuedBy],
  );
  await client.query(
    `UPDATE credential SET status='superseded', revoked_at=now(), revoke_reason=$2
     WHERE member_id=$1 AND status='issued' AND id<>$3`,
    [p.member.id, p.issueKind === 'regenerate' ? '批次换发：旧凭据失效，不会因批次更新复活' : '成员补发：旧凭据已被新凭据取代', id],
  );
  return r.rows[0];
}

// ---------- 一键初始化六批排班 + 按成员存放 + 共享格口格主会话 ----------
export async function setupMemberProgram(
  pool: Pool, broker: Broker, p: { operator?: string } = {},
): Promise<{ replayed: boolean; state: Awaited<ReturnType<typeof programState>> }> {
  const operator = p.operator || 'STAFF-001';
  const txResult = await withTx(async (client) => {
    const exist = await client.query('SELECT count(*)::int AS n FROM member_batch');
    if (exist.rows[0].n > 0) {
      return { replayed: true };
    }

    for (let b = 1; b <= PROGRAM_BATCHES; b++) {
      const bid = batchIdOf(b);
      await client.query(
        `INSERT INTO member_batch(id, seq, name, member_count, status) VALUES ($1,$2,$3,$4,'created')`,
        [bid, b, `第${CN_NUM[b - 1]}批`, PROGRAM_PER_BATCH],
      );
      for (let s = 1; s <= PROGRAM_PER_BATCH; s++) {
        const mid = memberIdOf(b, s);
        const cell = cellOfMember(b, s);
        await client.query(
          `INSERT INTO member(id, batch_id, seq, name, phone_label) VALUES ($1,$2,$3,$4,$5)`,
          [mid, bid, s, `第${CN_NUM[b - 1]}批 ${String(s).padStart(2, '0')} 号成员`, `138****${String(1000 + b * 20 + s).slice(-4)}`],
        );
        const bagName = BAG_NAMES[(b + s) % BAG_NAMES.length];
        await client.query(
          `INSERT INTO member_bag(id, member_id, batch_id, locker_id, name, qty, status)
           VALUES ($1,$2,$3,$4,$5,1,'stored')`,
          [newId('mbag'), mid, bid, cell, bagName],
        );
      }
    }

    // 每个被会员计划使用的格口建一个 channel='member_cell' 的格主办理单，承载柜格与物品流水
    const cells = PROGRAM_CELLS;
    for (const cell of cells) {
      const bags = (await client.query(
        `SELECT id, name, qty FROM member_bag WHERE locker_id=$1 AND status='stored' ORDER BY id`,
        [cell],
      )).rows;
      const totalQty = bags.reduce((sum: number, x: any) => sum + Number(x.qty), 0);
      const seqRow = await client.query("SELECT nextval('session_seq') AS n");
      const sessionId = `LS-${todayStamp()}-${String(seqRow.rows[0].n).padStart(4, '0')}`;
      await client.query(
        `INSERT INTO session(id, seq, touch_id, channel, locker_id, status, receipt_state, item_count, client_request_id, note)
         VALUES ($1,$2,'member-program','member_cell',$3,'active','none',$4,$5,'会员批次共享格口（按成员袋件）')`,
        [sessionId, seqRow.rows[0].n, cell, totalQty, `member-cell:${cell}`],
      );
      await client.query(
        `UPDATE locker SET status='occupied', current_session_id=$1, item_count=$2, version=version+1, updated_at=now() WHERE id=$3`,
        [sessionId, totalQty, cell],
      );
      let ledgerSeq = 1;
      for (const bag of bags) {
        await client.query(
          `INSERT INTO item_ledger(session_id, seq, action, item_name, qty, qty_after, operator)
           VALUES ($1,$2,'deposit',$3,$4,$5,'member-program')`,
          [sessionId, ledgerSeq++, bag.name, bag.qty, ledgerSeq - 1],
        );
      }
      publish(broker, 'locker.updated', { locker: lockerDTO((await client.query('SELECT * FROM locker WHERE id=$1', [cell])).rows[0]) });
    }

    publish(broker, 'member.program-ready', { batches: PROGRAM_BATCHES, members: PROGRAM_BATCHES * PROGRAM_PER_BATCH, cells: cells.length });
    return { replayed: false };
  });
  const state = await programState(pool);
  return { replayed: txResult.replayed, state };
}

// ---------- 全量状态（120 份凭据状态一次可查） ----------
export async function programState(pool: Pool) {
  const [batchesR, membersR, credsR, bagsR, cellsR, opensR] = await Promise.all([
    pool.query('SELECT * FROM member_batch ORDER BY seq'),
    pool.query('SELECT * FROM member ORDER BY batch_id, seq'),
    pool.query('SELECT * FROM credential ORDER BY issued_at, id'),
    pool.query('SELECT * FROM member_bag ORDER BY stored_at, id'),
    pool.query(`SELECT l.*,
        (SELECT count(*)::int FROM member_bag b WHERE b.locker_id=l.id AND b.status='stored') AS member_bag_stored,
        (SELECT count(*)::int FROM member_bag b WHERE b.locker_id=l.id) AS member_bag_total
       FROM locker l WHERE l.id = ANY($1) ORDER BY l.zone, l.id`, [PROGRAM_CELLS]),
    pool.query('SELECT * FROM credential_open ORDER BY id'),
  ]);

  const creds = credsR.rows.map(credentialDTO);
  const members = membersR.rows.map(memberDTO);
  const bags = bagsR.rows.map(bagDTO);
  const batches = batchesR.rows.map((b) => {
    const bm = members.filter((m) => m.batchId === b.id);
    const bc = creds.filter((c) => c.batchId === b.id);
    return batchDTO(b, {
      total: bm.length,
      active: bm.filter((m) => m.status === 'active').length,
      removed: bm.filter((m) => m.status === 'removed').length,
      picked: bm.filter((m) => m.status === 'picked').length,
      credentials: bc.length,
      issued: bc.filter((c) => c.status === 'issued').length,
      used: bc.filter((c) => c.status === 'used').length,
      revoked: bc.filter((c) => c.status === 'revoked').length,
      superseded: bc.filter((c) => c.status === 'superseded').length,
    });
  });

  const credByMember = new Map<string, ReturnType<typeof credentialDTO>>();
  for (const c of creds) {
    const cur = credByMember.get(c.memberId);
    if (!cur || c.generation > cur.generation) credByMember.set(c.memberId, c);
  }

  const counts = {
    batches: batches.length,
    members: members.length,
    removed: members.filter((m) => m.status === 'removed').length,
    picked: members.filter((m) => m.status === 'picked').length,
    credentials: creds.length,
    credentialIssued: creds.filter((c) => c.status === 'issued').length,
    credentialUsed: creds.filter((c) => c.status === 'used').length,
    credentialRevoked: creds.filter((c) => c.status === 'revoked').length,
    credentialSuperseded: creds.filter((c) => c.status === 'superseded').length,
    bagsStored: bags.filter((b) => b.status === 'stored').length,
    bagsRetrieved: bags.filter((b) => b.status === 'retrieved').length,
    programCells: cellsR.rows.length,
    cellsOccupied: cellsR.rows.filter((l) => l.status === 'occupied').length,
    cellsFree: cellsR.rows.filter((l) => l.status === 'free').length,
    openLogs: opensR.rows.length,
    openedAttempts: opensR.rows.filter((o) => o.outcome === 'opened').length,
    deniedAttempts: opensR.rows.filter((o) => String(o.outcome).startsWith('denied')).length,
  };

  return {
    generatedAt: new Date().toISOString(),
    plan: { batches: PROGRAM_BATCHES, perBatch: PROGRAM_PER_BATCH, perCell: PROGRAM_PER_CELL, cells: PROGRAM_CELLS },
    counts,
    batches,
    members,
    credentials: creds,
    currentCredentialByMember: Object.fromEntries(credByMember),
    bags,
    cells: cellsR.rows.map(lockerDTO),
    openLogs: opensR.rows.map(openLogDTO),
  };
}

// ---------- 个人发放 / 补发（350ms 内可用：同步提交即生效） ----------
export async function issueMemberCredential(
  pool: Pool, broker: Broker, memberId: string, p: { issuedBy?: string } = {},
) {
  const issuedBy = p.issuedBy || 'STAFF-001';
  return withTx(async (client) => {
    const mR = await client.query('SELECT * FROM member WHERE id=$1 FOR UPDATE', [memberId]);
    if (mR.rowCount === 0) throw httpError(404, 'MEMBER_NOT_FOUND', `成员 ${memberId} 不存在`);
    const member = mR.rows[0];
    if (member.status === 'removed') throw httpError(409, 'MEMBER_REMOVED', '该成员已在批次中撤下，不能发放凭据');
    const prior = await client.query('SELECT count(*)::int AS n FROM credential WHERE member_id=$1', [memberId]);
    const kind = prior.rows[0].n === 0 ? 'single' : 'reissue';
    const row = await insertCredential(client, { member, batchId: member.batch_id, issueKind: kind, issuedBy });
    const cred = credentialDTO(row);
    publish(broker, 'credential.updated', { credential: cred, member: memberDTO(member) });
    return { credential: cred, member: memberDTO(member), replayed: false };
  });
}

// ---------- 批量发放 / 整批换发 ----------
export async function batchIssueCredentials(
  pool: Pool, broker: Broker, batchId: string, p: { regenerate?: boolean; issuedBy?: string } = {},
) {
  const issuedBy = p.issuedBy || 'STAFF-001';
  const regenerate = !!p.regenerate;
  return withTx(async (client) => {
    const bR = await client.query('SELECT * FROM member_batch WHERE id=$1 FOR UPDATE', [batchId]);
    if (bR.rowCount === 0) throw httpError(404, 'BATCH_NOT_FOUND', `批次 ${batchId} 不存在`);
    const batch = bR.rows[0];
    const mR = await client.query('SELECT * FROM member WHERE batch_id=$1 ORDER BY seq FOR UPDATE', [batchId]);
    const issued: any[] = [];
    const skipped: Array<{ memberId: string; reason: string }> = [];
    for (const member of mR.rows) {
      if (member.status === 'removed') { skipped.push({ memberId: member.id, reason: 'removed' }); continue; }
      if (!regenerate) {
        const live = await client.query(
          "SELECT 1 FROM credential WHERE member_id=$1 AND status='issued' LIMIT 1", [member.id],
        );
        if ((live.rowCount ?? 0) > 0) { skipped.push({ memberId: member.id, reason: 'already_issued' }); continue; }
      }
      const row = await insertCredential(client, {
        member, batchId, issueKind: regenerate ? 'regenerate' : 'batch', issuedBy,
      });
      issued.push(credentialDTO(row));
    }
    if (batch.status === 'created') {
      await client.query("UPDATE member_batch SET status='issued', issued_at=now() WHERE id=$1", [batchId]);
    }
    publish(broker, 'member.batch-issued', { batchId, regenerate, issued: issued.length, skipped });
    for (const c of issued) publish(broker, 'credential.updated', { credential: c });
    return {
      batch: batchDTO((await client.query('SELECT * FROM member_batch WHERE id=$1', [batchId])).rows[0]),
      regenerate, issued, skipped,
    };
  });
}

// ---------- 批量发放中撤下一位：成员 removed 且其有效凭据立即 revoked ----------
export async function removeMember(
  pool: Pool, broker: Broker, memberId: string, p: { reason?: string; by?: string } = {},
) {
  const reason = (p.reason || '批量发放中撤下该成员').slice(0, 200);
  return withTx(async (client) => {
    const mR = await client.query('SELECT * FROM member WHERE id=$1 FOR UPDATE', [memberId]);
    if (mR.rowCount === 0) throw httpError(404, 'MEMBER_NOT_FOUND', `成员 ${memberId} 不存在`);
    const member = mR.rows[0];
    if (member.status === 'picked') throw httpError(409, 'MEMBER_PICKED', '该成员已取物，不能撤下');
    await client.query("UPDATE member SET status='removed' WHERE id=$1", [memberId]);
    const rev = await client.query(
      `UPDATE credential SET status='revoked', revoked_at=now(), revoke_reason=$2
       WHERE member_id=$1 AND status='issued' RETURNING *`,
      [memberId, `成员撤下：${reason}`],
    );
    publish(broker, 'member.updated', { member: memberDTO({ ...member, status: 'removed' }) });
    for (const r of rev.rows) publish(broker, 'credential.updated', { credential: credentialDTO(r) });
    return { member: memberDTO({ ...member, status: 'removed' }), revokedCredentials: rev.rows.map(credentialDTO) };
  });
}

// ---------- 站员撤回单张凭据 ----------
export async function revokeCredential(
  pool: Pool, broker: Broker, credentialId: string, p: { reason?: string; by?: string } = {},
) {
  const reason = (p.reason || '站员撤回凭据').slice(0, 200);
  return withTx(async (client) => {
    const cR = await client.query('SELECT * FROM credential WHERE id=$1 FOR UPDATE', [credentialId]);
    if (cR.rowCount === 0) throw httpError(404, 'CREDENTIAL_NOT_FOUND', '凭据不存在');
    const cred = cR.rows[0];
    if (cred.status !== 'issued') {
      throw httpError(409, 'CREDENTIAL_NOT_ACTIVE', `凭据当前状态为 ${cred.status}，无需撤回`);
    }
    const r = await client.query(
      `UPDATE credential SET status='revoked', revoked_at=now(), revoke_reason=$2 WHERE id=$1 RETURNING *`,
      [credentialId, reason],
    );
    const dto = credentialDTO(r.rows[0]);
    publish(broker, 'credential.updated', { credential: dto });
    return { credential: dto };
  });
}

// ---------- 手机端：读取凭据页状态（已知 token，任何状态都返回，便于渲染拒绝态） ----------
export async function getPickupView(pool: Pool, token: string) {
  const cR = await pool.query('SELECT * FROM credential WHERE token=$1', [token]);
  if (cR.rowCount === 0) return null;
  const credRow = cR.rows[0];
  const mR = await pool.query('SELECT * FROM member WHERE id=$1', [credRow.member_id]);
  const member = mR.rows[0];
  const bR = await pool.query('SELECT * FROM member_batch WHERE id=$1', [credRow.batch_id]);
  const bags = (await pool.query('SELECT * FROM member_bag WHERE member_id=$1 ORDER BY id', [credRow.member_id])).rows.map(bagDTO);
  const lockerId = bags[0]?.lockerId ?? null;
  const locker = lockerId ? (await pool.query('SELECT * FROM locker WHERE id=$1', [lockerId])).rows[0] : null;
  const openCmd = credRow.last_open_command_id
    ? (await pool.query('SELECT * FROM device_command WHERE id=$1', [credRow.last_open_command_id])).rows[0] ?? null
    : null;
  const lockCmd = credRow.last_lock_command_id
    ? (await pool.query('SELECT * FROM device_command WHERE id=$1', [credRow.last_lock_command_id])).rows[0] ?? null
    : null;
  const rem = lockerId
    ? (await pool.query(`SELECT count(*)::int AS n, COALESCE(SUM(qty),0)::int AS qty FROM member_bag WHERE locker_id=$1 AND status='stored'`, [lockerId])).rows[0]
    : { n: 0, qty: 0 };
  return {
    credential: credentialDTO(credRow),
    member: memberDTO(member),
    batch: batchDTO(bR.rows[0]),
    locker: locker ? lockerDTO(locker) : null,
    bags,
    cycle: {
      openCommand: openCmd ? commandDTO(openCmd) : null,
      lockCommand: lockCmd ? commandDTO(lockCmd) : null,
      doorState: locker?.door_state ?? null,
      lockState: locker?.lock_state ?? null,
      cellStoredBags: rem.n,
      cellStoredQty: rem.qty,
      cellReleased: locker ? locker.status === 'free' : false,
    },
  };
}

// 拒绝原因 → 稳定错误码
function denyCode(status: string, memberStatus: string, hasBags: boolean): { code: string; message: string; outcome: string; httpStatus: number } | null {
  if (status === 'used') return { code: 'CREDENTIAL_USED', message: '该凭据已使用，不能再次开门取物', outcome: 'denied_used', httpStatus: 409 };
  if (status === 'revoked') return { code: 'CREDENTIAL_REVOKED', message: '该凭据已被撤回，无法开门', outcome: 'denied_revoked', httpStatus: 409 };
  if (status === 'superseded') return { code: 'CREDENTIAL_SUPERSEDED', message: '该旧凭据已被补发/批次换发取代，批次更新不会恢复旧凭据', outcome: 'denied_superseded', httpStatus: 409 };
  if (memberStatus === 'removed') return { code: 'MEMBER_REMOVED', message: '该成员已从本批撤下，凭据无效', outcome: 'denied_removed', httpStatus: 409 };
  if (!hasBags) return { code: 'NO_BAG_FOR_CREDENTIAL', message: '该成员名下没有待取袋件', outcome: 'denied_no_bag', httpStatus: 409 };
  return null;
}

// ---------- 手机端：凭据开门（唯一的 member_open 指令入口；使用即作废） ----------
export async function pickupOpen(
  pool: Pool, broker: Broker, token: string, requestId: string, startedAt: number,
) {
  const reqKey = `mopen:${requestId}`;
  // 幂等重放：同一 requestId 直接返回原指令
  const dup = await pool.query('SELECT * FROM device_command WHERE client_request_id=$1', [reqKey]);
  if ((dup.rowCount ?? 0) > 0) {
    const cmd = dup.rows[0];
    const view = await getPickupView(pool, token);
    return { replayed: true, denied: false, command: commandDTO(cmd), view };
  }

  return withTx(async (client) => {
    const cR = await client.query('SELECT * FROM credential WHERE token=$1 FOR UPDATE', [token]);
    if (cR.rowCount === 0) {
      throw httpError(404, 'CREDENTIAL_NOT_FOUND', '凭据不存在或链接无效');
    }
    const cred = cR.rows[0];
    const mR = await client.query('SELECT * FROM member WHERE id=$1 FOR UPDATE', [cred.member_id]);
    const member = mR.rows[0];
    const bagR = await client.query(
      "SELECT * FROM member_bag WHERE member_id=$1 AND status='stored' ORDER BY id FOR UPDATE",
      [cred.member_id],
    );
    // 格口以该成员任意袋件为准（已取完的旧凭据重开时 stored 为空，仍需正确记录格口）
    const anyBagR = await client.query(
      'SELECT locker_id FROM member_bag WHERE member_id=$1 ORDER BY id LIMIT 1',
      [cred.member_id],
    );
    const logLockerId = bagR.rows[0]?.locker_id ?? anyBagR.rows[0]?.locker_id ?? 'unknown';
    const hasBags = (bagR.rowCount ?? 0) > 0;
    const deny = denyCode(cred.status, member.status, hasBags);

    const logAttempt = async (outcome: string, commandId: string | null, detail: string) => {
      await client.query(
        `INSERT INTO credential_open(credential_id, member_id, locker_id, attempt, outcome, command_id, detail, latency_ms)
         VALUES ($1,$2,$3,'open',$4,$5,$6,$7)`,
        [cred.id, member.id, logLockerId, outcome, commandId, detail, Date.now() - startedAt],
      );
    };

    if (deny) {
      await logAttempt(deny.outcome, null, deny.message);
      publish(broker, 'credential.denied', { credentialId: cred.id, memberId: member.id, code: deny.code, outcome: deny.outcome });
      return { denied: true, httpStatus: deny.httpStatus, code: deny.code, message: deny.message, outcome: deny.outcome, credentialId: cred.id };
    }

    const lockerId = bagR.rows[0].locker_id;
    const lR = await client.query('SELECT * FROM locker WHERE id=$1 FOR UPDATE', [lockerId]);
    const locker = lR.rows[0];
    if (!locker) throw httpError(404, 'LOCKER_NOT_FOUND', `柜格 ${lockerId} 不存在`);

    // 该格的会员格主会话（channel=member_cell，active）
    const sR = await client.query(
      "SELECT * FROM session WHERE locker_id=$1 AND channel='member_cell' AND status='active' ORDER BY created_at DESC LIMIT 1 FOR UPDATE",
      [lockerId],
    );
    if (sR.rowCount === 0) throw httpError(409, 'CELL_SESSION_MISSING', `柜格 ${lockerId} 没有有效的会员存放会话`);
    const cellSession = sR.rows[0];

    const seqRow = await client.query('SELECT COALESCE(MAX(seq),0)+1 AS n FROM device_command WHERE session_id=$1', [cellSession.id]);
    const cmdId = newId('cmd');
    const cmdR = await client.query(
      `INSERT INTO device_command(id, client_request_id, session_id, locker_id, seq, stage, kind, status)
       VALUES ($1,$2,$3,$4,$5,'member_open','OPEN','pending') RETURNING *`,
      [cmdId, reqKey, cellSession.id, lockerId, seqRow.rows[0].n],
    );
    const cmd = cmdR.rows[0];

    // 凭据在成功触发开门的同一事务内即作废（单次有效），并挂接真实开门指令
    await client.query(
      `UPDATE credential SET status='used', used_at=now(), open_count=open_count+1,
        last_open_at=now(), last_open_command_id=$2 WHERE id=$1`,
      [cred.id, cmdId],
    );
    await logAttempt('opened', cmdId, `凭据 ${cred.code} 触发 ${lockerId} 开门指令`);

    const credAfter = (await client.query('SELECT * FROM credential WHERE id=$1', [cred.id])).rows[0];
    publish(broker, 'command.updated', { command: commandDTO(cmd) });
    publish(broker, 'credential.updated', { credential: credentialDTO(credAfter) });
    publish(broker, 'locker.updated', { locker: lockerDTO(locker) });
    return {
      denied: false, replayed: false,
      credential: credentialDTO(credAfter),
      member: memberDTO(member),
      locker: lockerDTO(locker),
      command: commandDTO(cmd),
    };
  });
}

// ---------- 手机端：确认取走本人袋件并关门落锁（登记成员袋件取出 + member_lock） ----------
export async function pickupComplete(
  pool: Pool, broker: Broker, token: string, requestId: string,
) {
  const reqKey = `mcomplete:${requestId}`;
  const dup = await pool.query('SELECT * FROM device_command WHERE client_request_id=$1', [reqKey]);
  if ((dup.rowCount ?? 0) > 0) {
    return { replayed: true, command: commandDTO(dup.rows[0]) };
  }

  return withTx(async (client) => {
    const cR = await client.query('SELECT * FROM credential WHERE token=$1 FOR UPDATE', [token]);
    if (cR.rowCount === 0) throw httpError(404, 'CREDENTIAL_NOT_FOUND', '凭据不存在');
    const cred = cR.rows[0];
    const mR = await client.query('SELECT * FROM member WHERE id=$1 FOR UPDATE', [cred.member_id]);
    const member = mR.rows[0];

    const bags = (await client.query(
      "SELECT * FROM member_bag WHERE member_id=$1 AND status='stored' ORDER BY id FOR UPDATE",
      [cred.member_id],
    )).rows;
    if (bags.length === 0) {
      // 已取过：幂等返回当前格状态，不重复下发落锁
      const view = await getPickupView(pool, token);
      return { replayed: true, alreadyCompleted: true, view };
    }
    const lockerId = bags[0].locker_id;
    const lR = await client.query('SELECT * FROM locker WHERE id=$1 FOR UPDATE', [lockerId]);
    const locker = lR.rows[0];
    const sR = await client.query(
      "SELECT * FROM session WHERE locker_id=$1 AND channel='member_cell' AND status='active' ORDER BY created_at DESC LIMIT 1 FOR UPDATE",
      [lockerId],
    );
    if (sR.rowCount === 0) throw httpError(409, 'CELL_SESSION_MISSING', '会员格口会话不存在或已释放');
    const cellSession = sR.rows[0];

    // 登记该成员袋件取出，并写物品流水（与既有 item_ledger 聚合保持一致）
    let ledgerSeq = (await client.query('SELECT COALESCE(MAX(seq),0)+1 AS n FROM item_ledger WHERE session_id=$1', [cellSession.id])).rows[0].n;
    for (const bag of bags) {
      await client.query("UPDATE member_bag SET status='retrieved', retrieved_at=now() WHERE id=$1", [bag.id]);
      const remainingQty = (await client.query(
        "SELECT COALESCE(SUM(qty),0)::int AS n FROM member_bag WHERE locker_id=$1 AND status='stored'",
        [lockerId],
      )).rows[0].n;
      await client.query(
        `INSERT INTO item_ledger(session_id, seq, action, item_name, qty, qty_after, operator, command_id)
         VALUES ($1,$2,'retrieve_one',$3,$4,$5,$6,NULL)`,
        [cellSession.id, ledgerSeq++, bag.name, bag.qty, remainingQty, `member:${member.id}`],
      );
    }
    // 成员标记已取（其名下袋件全部取出；本方案每人一袋）
    await client.query("UPDATE member SET status='picked' WHERE id=$1 AND status='active'", [member.id]);
    await client.query('UPDATE session SET item_count=$1, updated_at=now() WHERE id=$2',
      [(await client.query("SELECT COALESCE(SUM(qty),0)::int AS n FROM member_bag WHERE locker_id=$1 AND status='stored'", [lockerId])).rows[0].n, cellSession.id]);

    const seqRow = await client.query('SELECT COALESCE(MAX(seq),0)+1 AS n FROM device_command WHERE session_id=$1', [cellSession.id]);
    const cmdId = newId('cmd');
    const cmdR = await client.query(
      `INSERT INTO device_command(id, client_request_id, session_id, locker_id, seq, stage, kind, status)
       VALUES ($1,$2,$3,$4,$5,'member_lock','LOCK','pending') RETURNING *`,
      [cmdId, reqKey, cellSession.id, lockerId, seqRow.rows[0].n],
    );
    const cmd = cmdR.rows[0];
    await client.query('UPDATE credential SET last_lock_command_id=$2 WHERE id=$1', [cred.id, cmdId]);
    await client.query(
      `INSERT INTO credential_open(credential_id, member_id, locker_id, attempt, outcome, command_id, detail)
       VALUES ($1,$2,$3,'close','lock_dispatched',$4,'成员确认取件，下发关门落锁')`,
      [cred.id, member.id, lockerId, cmdId],
    );

    const remaining = (await client.query(
      "SELECT count(*)::int AS bags, COALESCE(SUM(qty),0)::int AS qty FROM member_bag WHERE locker_id=$1 AND status='stored'",
      [lockerId],
    )).rows[0];

    publish(broker, 'command.updated', { command: commandDTO(cmd) });
    publish(broker, 'member.updated', { member: memberDTO({ ...member, status: 'picked' }) });
    publish(broker, 'locker.updated', { locker: lockerDTO(locker) });
    return {
      replayed: false,
      command: commandDTO(cmd),
      locker: lockerDTO(locker),
      retrievedBags: bags.map(bagDTO),
      remainingInCell: { bags: remaining.bags, qty: remaining.qty },
    };
  });
}

// ---------- 会员子系统一致性核对（供 /admin/reconcile 与验收脚本交叉验证） ----------
export async function memberReconcile(pool: Pool): Promise<{ errors: string[]; counts: Record<string, number> }> {
  const errors: string[] = [];
  const [batches, members, creds, bags, opens, commands, lockers] = await Promise.all([
    pool.query('SELECT * FROM member_batch'),
    pool.query('SELECT * FROM member'),
    pool.query('SELECT * FROM credential'),
    pool.query('SELECT * FROM member_bag'),
    pool.query('SELECT * FROM credential_open'),
    pool.query("SELECT * FROM device_command WHERE stage IN ('member_open','member_lock')"),
    pool.query('SELECT * FROM locker'),
  ]);

  // 1) 每个 opened 尝试必须对应一条已确认 member_open 指令，格口一致
  for (const o of opens.rows.filter((x: any) => x.outcome === 'opened')) {
    const c = commands.rows.find((x: any) => x.id === o.command_id);
    if (!c) errors.push(`凭据开门记录 ${o.id} 缺少真实指令 ${o.command_id}`);
    else {
      if (c.stage !== 'member_open') errors.push(`凭据开门记录 ${o.id} 关联阶段错误 ${c.stage}`);
      if (c.status !== 'confirmed') errors.push(`凭据开门指令 ${c.id} 状态 ${c.status}（应为 confirmed）`);
      if (c.locker_id !== o.locker_id) errors.push(`凭据开门记录格口 ${o.locker_id} 与指令格口 ${c.locker_id} 不一致`);
    }
  }
  // 2) 每条 member_open 指令必须可追溯到一次成功凭据开门（无凭据不得代开）
  for (const c of commands.rows.filter((x: any) => x.stage === 'member_open')) {
    const hit = opens.rows.some((o: any) => o.command_id === c.id && o.outcome === 'opened');
    if (!hit) errors.push(`member_open 指令 ${c.id} 没有对应的凭据开门记录（疑似绕过凭据代开）`);
  }
  // 3) 拒绝尝试不得产生任何开门指令
  for (const o of opens.rows.filter((x: any) => String(x.outcome).startsWith('denied'))) {
    if (o.command_id) errors.push(`拒绝的凭据尝试 ${o.id} 不应关联指令`);
  }
  // 4) 凭据单次有效：used 凭据 open_count=1 且其 last_open 指令唯一
  for (const c of creds.rows) {
    if (c.status === 'used' && Number(c.open_count) !== 1) {
      errors.push(`凭据 ${c.id} 状态 used 但 open_count=${c.open_count}`);
    }
    if (c.status === 'issued' && c.open_count > 0) {
      errors.push(`凭据 ${c.id} 仍 issued 却已有开门次数`);
    }
  }
  // 5) 格口袋件聚合与 locker.item_count / 格主会话一致
  for (const l of lockers.rows) {
    const stored = bags.rows.filter((b: any) => b.locker_id === l.id && b.status === 'stored');
    const qty = stored.reduce((s: number, b: any) => s + Number(b.qty), 0);
    if (stored.length > 0) {
      if (l.status !== 'occupied') errors.push(`格口 ${l.id} 有 ${stored.length} 件成员袋件但状态 ${l.status}`);
      if (Number(l.item_count) !== qty) errors.push(`格口 ${l.id} item_count=${l.item_count} 与成员袋件聚合 ${qty} 不一致`);
    } else if (PROGRAM_CELLS.includes(l.id) && bags.rows.some((b: any) => b.locker_id === l.id)) {
      if (l.status !== 'free' || l.current_session_id) errors.push(`会员格口 ${l.id} 袋件已取空但未释放（status=${l.status}）`);
    }
  }
  // 6) 每名成员至多一个当前有效（issued）凭据
  const liveByMember = new Map<string, number>();
  for (const c of creds.rows.filter((x: any) => x.status === 'issued')) {
    liveByMember.set(c.member_id, (liveByMember.get(c.member_id) ?? 0) + 1);
  }
  for (const [mid, n] of liveByMember) if (n > 1) errors.push(`成员 ${mid} 存在 ${n} 张同时有效凭据`);

  return {
    errors,
    counts: {
      batches: batches.rows.length,
      members: members.rows.length,
      credentials: creds.rows.length,
      bags: bags.rows.length,
      memberOpenCommands: commands.rows.filter((c: any) => c.stage === 'member_open').length,
      memberLockCommands: commands.rows.filter((c: any) => c.stage === 'member_lock').length,
      credentialOpenLogs: opens.rows.length,
    },
  };
}
