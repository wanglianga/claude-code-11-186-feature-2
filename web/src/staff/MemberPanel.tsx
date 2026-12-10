import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { api } from '../lib/api';
import { realtime } from '../lib/realtime';
import { toast, Spinner, Badge } from '../components/kit';
import { metrics } from '../lib/metrics';
import '../styles-member.css';

// 站员台「会员凭据」面板：六批 × 20 人排班初始化、批量发放/整批换发、
// 个人发放/交错补发、撤下成员、撤回凭据、120 份状态总览、柜机指令批量确认。
// 120 行使用 React.memo 行组件 + 原始属性，WS/轮询刷新时只重渲染状态变化的行，
// 保证批量发放与高频事件下站员台自身不成为前台选格的 CPU 负担。

interface ProgramState {
  counts: Record<string, number>;
  plan: { batches: number; perBatch: number; perCell: number; cells: string[] };
  batches: any[];
  members: any[];
  credentials: any[];
  currentCredentialByMember: Record<string, any>;
  bags: any[];
  cells: any[];
  openLogs: any[];
}

const CRED_STATUS_TONE: Record<string, 'gray' | 'green' | 'red' | 'amber' | 'blue'> = {
  issued: 'green', used: 'gray', revoked: 'red', superseded: 'amber',
};
const CRED_STATUS_TEXT: Record<string, string> = {
  issued: '已发放·可开', used: '已使用', revoked: '已撤回', superseded: '已换发作废旧',
};
const MEMBER_STATUS_TEXT: Record<string, string> = { active: '在籍', removed: '已撤下', picked: '已取物' };

interface RowProps {
  memberId: string;
  name: string;
  memberCode: string;
  phoneLabel: string;
  memberStatus: string;
  cell: string;
  bagSummary: string;
  credId: string | null;
  credStatus: string;
  credCode: string;
  generation: number;
  token: string | null;
  busy: boolean;
  onIssue: (memberId: string) => void;
  onRevoke: (credId: string) => void;
  onRemove: (memberId: string) => void;
}

const MemberRow = memo(function MemberRow(p: RowProps) {
  return (
    <tr
      data-testid="credential-row"
      data-member-id={p.memberId}
      data-credential-id={p.credId ?? ''}
      data-credential-status={p.credStatus}
      data-member-status={p.memberStatus}
    >
      <td>
        <b>{p.name}</b>
        <div className="mono muted" style={{ fontSize: 11.5 }}>{p.memberId} · {p.phoneLabel}</div>
      </td>
      <td><Badge tone={p.memberStatus === 'removed' ? 'red' : p.memberStatus === 'picked' ? 'gray' : 'blue'} data-testid="member-status-badge">{MEMBER_STATUS_TEXT[p.memberStatus] ?? p.memberStatus}</Badge></td>
      <td>
        <span className="mono" data-testid="member-cell">{p.cell}</span>
        <div className="muted" style={{ fontSize: 12 }}>{p.bagSummary || '—'}</div>
      </td>
      <td>
        <Badge tone={CRED_STATUS_TONE[p.credStatus] ?? 'gray'} data-testid="credential-status-badge">
          {p.credStatus === 'none' ? '未发放' : (CRED_STATUS_TEXT[p.credStatus] ?? p.credStatus)}
        </Badge>
      </td>
      <td className="mono" style={{ letterSpacing: 1 }}>
        {p.credCode ? `${p.credCode} · v${p.generation}` : '—'}
      </td>
      <td>
        {p.token ? (
          <a
            className="mp-link"
            data-testid="credential-phone-link"
            data-member-id={p.memberId}
            data-token={p.token}
            href={`#/m/${p.token}`}
            target="_blank"
            rel="noreferrer"
            title="在手机视图打开凭据页"
          >
            /#/m/{p.token.slice(0, 12)}…
          </a>
        ) : <span className="muted">发放后生成</span>}
      </td>
      <td>
        <div className="mp-row-actions">
          <button
            className="mp-btn green"
            data-testid="member-issue-btn"
            data-member-id={p.memberId}
            disabled={p.busy}
            onClick={() => p.onIssue(p.memberId)}
          >{p.credStatus === 'none' ? '个人发放' : '补发新凭据'}</button>
          {p.credStatus === 'issued' && (
            <button
              className="mp-btn red"
              data-testid="credential-revoke-btn"
              data-credential-id={p.credId ?? ''}
              disabled={p.busy}
              onClick={() => p.credId && p.onRevoke(p.credId)}
            >撤回凭据</button>
          )}
          {p.memberStatus === 'active' && (
            <button
              className="mp-btn amber"
              data-testid="member-remove-btn"
              data-member-id={p.memberId}
              disabled={p.busy}
              onClick={() => p.onRemove(p.memberId)}
            >撤下成员</button>
          )}
        </div>
      </td>
    </tr>
  );
});

export default function MemberPanel({ token }: { token: string }) {
  const [state, setState] = useState<ProgramState | null>(null);
  const [loading, setLoading] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [setupBusy, setSetupBusy] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountAt = useRef<number>(performance.now());
  const runActionRef = useRef<(key: string, fn: () => Promise<any>, okText: string) => void>(() => {});

  const load = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    try {
      const d = await api.get<ProgramState>('/staff/member-program', token);
      setState(d);
    } catch (e: any) {
      if (!silent) toast(e?.message || '会员状态加载失败', 'error');
    } finally {
      if (!silent) setLoading(false);
    }
  }, [token]);

  useEffect(() => { void load(); }, [load]);

  // WS 事件合并刷新 + 3s 兜底轮询（高频事件下由 memo 行保证只重渲染变化行）
  useEffect(() => {
    const unsub = realtime.subscribe(() => {
      if (timer.current) clearTimeout(timer.current);
      timer.current = setTimeout(() => void load(true), 150);
    });
    const iv = setInterval(() => void load(true), 3000);
    return () => { unsub(); clearInterval(iv); if (timer.current) clearTimeout(timer.current); };
  }, [load]);

  // 面板自身的「120 行可查」渲染耗时（页面内 performance 口径，供验收脚本读取）
  useLayoutEffect(() => {
    if (state && state.members.length === 120) {
      const t = { mountToRowsMs: Math.round((performance.now() - mountAt.current) * 100) / 100, rows: state.members.length, at: new Date().toISOString() };
      (window as any).__MEMBER_PANEL_TIMING__ = t;
    }
  }, [state]);

  const runAction = useCallback(async (key: string, fn: () => Promise<any>, okText: string) => {
    setBusyKey(key);
    try {
      await fn();
      toast(okText, 'ok', 3200);
      await load();
    } catch (e: any) {
      toast(e?.message || '操作失败', 'error', 4200);
    } finally { setBusyKey(null); }
  }, [load]);
  runActionRef.current = runAction;

  const setup = async () => {
    setSetupBusy(true);
    try {
      const r = await api.post<any>('/staff/member-program/setup', {}, token);
      toast(r.replayed ? '六批排班已存在，已加载现有状态' : `已初始化 ${r.state?.counts?.members ?? 120} 名成员、${r.state?.counts?.programCells ?? 30} 个共享格口`, 'ok', 3600);
      await load();
    } catch (e: any) {
      toast(e?.message || '排班初始化失败', 'error', 4200);
    } finally { setSetupBusy(false); }
  };

  const confirmAll = () => runAction('confirm-all',
    () => api.post<any>('/staff/device/confirm-all', {}, token).then((r) => {
      toast(`已批量确认柜机指令 ${r.confirmed}/${r.total} 条`, 'ok', 3600);
      return r;
    }), '批量确认完成');

  // 稳定的行级回调（memo 行不会因父组件重渲染而失效）
  const onIssue = useCallback((memberId: string) => {
    metrics.click('member-issue');
    runActionRef.current(`row-${memberId}`, () => api.post(`/staff/members/${memberId}/issue`, {}, token), `${memberId} 个人凭据已发放（350ms 内可用）`);
  }, [token]);
  const onRevoke = useCallback((credId: string) => {
    runActionRef.current(`rev-${credId}`, () => api.post(`/staff/credentials/${credId}/revoke`, { reason: '站员台撤回' }, token), '凭据已撤回，手机端不能再开');
  }, [token]);
  const onRemove = useCallback((memberId: string) => {
    runActionRef.current(`rm-${memberId}`, () => api.post(`/staff/members/${memberId}/remove`, { reason: '批量发放中撤下' }, token), `${memberId} 已撤下，其有效凭据同步撤回`);
  }, [token]);

  const credByMember = new Map<string, any>();
  for (const c of state?.credentials ?? []) {
    const cur = credByMember.get(c.memberId);
    if (!cur || c.generation > cur.generation) credByMember.set(c.memberId, c);
  }
  const bagByMember = new Map<string, any[]>();
  for (const b of state?.bags ?? []) {
    const arr = bagByMember.get(b.memberId) ?? [];
    arr.push(b); bagByMember.set(b.memberId, arr);
  }

  const c = state?.counts;
  const rowBusy = (m: any, cred: any) =>
    busyKey === `row-${m.id}` || busyKey === `rm-${m.id}` || (cred && busyKey === `rev-${cred.id}`);

  return (
    <div className="member-panel" data-testid="member-panel">
      <div className="mp-toolbar">
        <button className="btn btn-primary" data-testid="member-program-setup" disabled={setupBusy} onClick={setup}>
          {setupBusy ? <Spinner /> : '🧺 初始化六批×20人排班（按成员分格存放）'}
        </button>
        <button className="btn btn-ghost" data-testid="member-refresh" onClick={() => void load()}>
          {loading ? <Spinner /> : '刷新状态'}
        </button>
        <button className="btn btn-green" data-testid="member-confirm-all" disabled={busyKey === 'confirm-all'} onClick={confirmAll}>
          {busyKey === 'confirm-all' ? <Spinner /> : '⚡ 批量确认柜机开门/落锁'}
        </button>
        <span className="muted" style={{ fontSize: 13 }} data-testid="member-program-state" data-ready={state && c?.members === 120 ? 'true' : 'false'}>
          {state ? `排班就绪：${c?.batches ?? 0} 批 / ${c?.members ?? 0} 名成员 / ${c?.programCells ?? 30} 个共享格口` : '尚未初始化排班'}
        </span>
      </div>

      <div className="mp-summary" data-testid="mp-summary">
        <div className="mp-stat"><div className="k">成员总数</div><div className="v blue" data-testid="mp-count-members">{c?.members ?? 0}</div></div>
        <div className="mp-stat"><div className="k">凭据总数（含补发/换发代数）</div><div className="v" data-testid="mp-count-credentials">{c?.credentials ?? 0}</div></div>
        <div className="mp-stat"><div className="k">已发放·当前有效</div><div className="v green" data-testid="mp-count-issued">{c?.credentialIssued ?? 0}</div></div>
        <div className="mp-stat"><div className="k">已使用（单次作废）</div><div className="v" data-testid="mp-count-used">{c?.credentialUsed ?? 0}</div></div>
        <div className="mp-stat"><div className="k">已撤回 / 撤下</div><div className="v red" data-testid="mp-count-revoked">{c?.credentialRevoked ?? 0}</div></div>
        <div className="mp-stat"><div className="k">旧凭据被取代</div><div className="v amber" data-testid="mp-count-superseded">{c?.credentialSuperseded ?? 0}</div></div>
        <div className="mp-stat"><div className="k">格口占用 / 总数</div><div className="v" data-testid="mp-count-cells">{c?.cellsOccupied ?? 0} / {c?.programCells ?? 30}</div></div>
        <div className="mp-stat"><div className="k">开门尝试审计</div><div className="v" data-testid="mp-count-openlogs">{c?.openLogs ?? 0}</div></div>
      </div>

      {!state ? (
        <div className="empty-state" data-testid="member-loading"><Spinner /> 正在加载会员批次状态…</div>
      ) : (
        state.batches.map((b) => {
          const bc = b.counts;
          return (
            <section className="staff-card mp-batch-card" key={b.id} data-testid="member-batch-card" data-batch-id={b.id}>
              <div className="mp-batch-head">
                <h3>{b.name} <span className="mono muted" style={{ fontSize: 14 }}>{b.id}</span></h3>
                <div className="mp-batch-counts">
                  <Badge tone="blue">{bc.total} 人</Badge>
                  <Badge tone="green">有效凭据 {bc.issued}</Badge>
                  <Badge tone="gray">已取 {bc.picked}</Badge>
                  <Badge tone="red">撤下 {bc.removed}</Badge>
                  <Badge tone="red">撤回 {bc.revoked}</Badge>
                  <Badge tone="amber">换发作废 {bc.superseded}</Badge>
                </div>
                <div className="mp-batch-actions">
                  <button
                    className="btn btn-primary btn-sm"
                    data-testid="batch-issue"
                    data-batch-id={b.id}
                    disabled={busyKey === `issue-${b.id}`}
                    onClick={() => {
                      metrics.click('member-batch-issue');
                      void runAction(`issue-${b.id}`,
                        () => api.post(`/staff/member-batches/${b.id}/issue`, {}, token),
                        `${b.name}批量发放完成`);
                    }}
                  >
                    {busyKey === `issue-${b.id}` ? <Spinner /> : '📨 批量发放凭据'}
                  </button>
                  <button
                    className="btn btn-amber btn-sm"
                    data-testid="batch-regenerate"
                    data-batch-id={b.id}
                    disabled={busyKey === `regen-${b.id}`}
                    onClick={() => {
                      metrics.click('member-batch-regenerate');
                      void runAction(`regen-${b.id}`,
                        () => api.post(`/staff/member-batches/${b.id}/regenerate`, {}, token),
                        `${b.name}整批换发：旧凭据已全部作废`);
                    }}
                  >
                    {busyKey === `regen-${b.id}` ? <Spinner /> : '🔄 批次换发（旧凭据失效）'}
                  </button>
                </div>
              </div>

              <div className="mp-table-wrap">
                <table className="mp-table">
                  <thead>
                    <tr>
                      <th>成员</th><th>状态</th><th>格口 / 袋件</th><th>凭据状态</th><th>取件码 / 代数</th>
                      <th>手机凭据链接</th><th>操作</th>
                    </tr>
                  </thead>
                  <tbody>
                    {state.members.filter((m) => m.batchId === b.id).map((m) => {
                      const cred = credByMember.get(m.id) ?? null;
                      const bags = bagByMember.get(m.id) ?? [];
                      return (
                        <MemberRow
                          key={m.id}
                          memberId={m.id}
                          name={m.name}
                          memberCode={m.id}
                          phoneLabel={m.phoneLabel ?? ''}
                          memberStatus={m.status}
                          cell={bags[0]?.lockerId ?? '—'}
                          bagSummary={bags.map((x) => `${x.name}×${x.qty}${x.status === 'retrieved' ? '（已取）' : ''}`).join('、')}
                          credId={cred?.id ?? null}
                          credStatus={cred?.status ?? 'none'}
                          credCode={cred?.code ?? ''}
                          generation={cred?.generation ?? 0}
                          token={cred?.token ?? null}
                          busy={rowBusy(m, cred)}
                          onIssue={onIssue}
                          onRevoke={onRevoke}
                          onRemove={onRemove}
                        />
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </section>
          );
        })
      )}

      <p className="mp-hint">
        规则：每名成员仅可凭本人手机凭据开门；开门指令只能由手机凭据触发，站员台不提供代开门入口，
        「批量确认」只确认柜机对已授权指令的机械执行。凭据使用或撤回后立即失效；个人补发 / 整批换发会作废旧代数，
        旧凭据不会因批次更新重新生效。同一格仍有其他成员袋件时，落锁确认后格口保持占用，全部取空才释放。
      </p>
    </div>
  );
}
