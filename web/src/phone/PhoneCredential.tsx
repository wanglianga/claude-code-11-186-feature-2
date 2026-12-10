import { useCallback, useEffect, useState } from 'react';
import { api, uuid, ApiError } from '../lib/api';
import { useRealtime, useWsConnected } from '../lib/realtime';
import { metrics } from '../lib/metrics';
import '../styles-member.css';

// 手机端取物凭据页：路由 #/m/:token（也兼容 #/pickup/:token）。
// 真实 Chromium（4x CPU 降速、移动视口/触摸）打开本页，点击按钮经同一 /api 与设备通道操作柜机。
// 凭据单次有效、可撤回、可被补发/批次换发取代；所有拒绝与成功都在服务端 credential_open 留痕。

interface PickupView {
  credential: {
    id: string; token: string; code: string; memberId: string; batchId: string; generation: number;
    status: 'issued' | 'used' | 'revoked' | 'superseded'; issueKind: string;
    lastOpenCommandId: string | null; lastLockCommandId: string | null;
  };
  member: { id: string; name: string; batchId: string; phoneLabel: string; status: string };
  batch: { id: string; name: string };
  locker: { id: string; size: string; status: string; doorState: string; lockState: string } | null;
  bags: Array<{ id: string; name: string; qty: number; status: string }>;
  cycle: {
    openCommand: { id: string; stage: string; status: string } | null;
    lockCommand: { id: string; stage: string; status: string } | null;
    doorState: string | null; lockState: string | null;
    cellStoredBags: number; cellStoredQty: number; cellReleased: boolean;
  };
}

type Stage = 'boot' | 'idle' | 'opening' | 'locking' | 'done' | 'denied';
interface Deny { code: string; message: string; attempts: number }

const STATUS_CODE: Record<string, string> = {
  used: 'CREDENTIAL_USED',
  revoked: 'CREDENTIAL_REVOKED',
  superseded: 'CREDENTIAL_SUPERSEDED',
};
const STATUS_TEXT: Record<string, string> = {
  issued: '可开门', used: '已使用', revoked: '已撤回', superseded: '已被新凭据取代',
};

export default function PhoneCredential({ token }: { token: string }) {
  const wsOn = useWsConnected();
  const [view, setView] = useState<PickupView | null>(null);
  const [notFound, setNotFound] = useState(false);
  const [stage, setStage] = useState<Stage>('boot');
  const [deny, setDeny] = useState<Deny | null>(null);
  const [busy, setBusy] = useState(false);

  const refresh = useCallback(async (): Promise<PickupView | null> => {
    try {
      const d = await api.get<PickupView>(`/pickup/credential/${encodeURIComponent(token)}`);
      setView(d);
      setNotFound(false);
      return d;
    } catch (e: any) {
      if (e instanceof ApiError && e.status === 404) setNotFound(true);
      return null;
    }
  }, [token]);

  useEffect(() => {
    void refresh().then((d) => {
      if (!d) { setStage('denied'); return; }
      if (d.credential.status !== 'issued' || d.member.status === 'removed') {
        setDeny({ code: STATUS_CODE[d.credential.status] ?? 'MEMBER_REMOVED', message: '该凭据当前不可用于开门', attempts: 0 });
        setStage('denied');
      } else {
        setStage((s) => (s === 'boot' ? 'idle' : s));
      }
    });
  }, [refresh]);

  // 轮询兜底 + WS 即时刷新（开门/落锁确认由设备通道广播）；多手机页并发时 700ms 足够且降低争抢
  useEffect(() => {
    const t = setInterval(() => { void refresh(); }, 700);
    return () => clearInterval(t);
  }, [refresh]);
  useRealtime(useCallback((e: any) => {
    if (['command.updated', 'command.confirmed', 'credential.updated', 'credential.denied', 'locker.updated', 'member.updated', 'session.completed'].includes(e.type)) {
      void refresh();
    }
  }, [refresh]));

  // 轮询到落锁指令确认后推进到完成态（开门确认态由渲染直接依据 cycle.openCommand 判定）
  useEffect(() => {
    if (stage === 'locking' && view?.cycle.lockCommand?.status === 'confirmed') {
      setStage('done');
    }
  }, [view, stage]);

  const doOpen = async () => {
    metrics.click('phone-open');
    setBusy(true);
    try {
      await api.post(`/pickup/credential/${encodeURIComponent(token)}/open`, { requestId: uuid(), startedAt: Date.now() });
      setDeny(null);
      setStage('opening');
      await refresh();
    } catch (e: any) {
      const code = e?.data?.code ?? e?.code ?? 'OPEN_FAILED';
      const message = e?.data?.message ?? e?.message ?? '开门请求失败';
      setDeny((prev) => ({ code, message, attempts: (prev?.attempts ?? 0) + 1 }));
      setStage('denied');
      await refresh();
    } finally {
      setBusy(false);
    }
  };

  const doComplete = async () => {
    metrics.click('phone-complete');
    setBusy(true);
    try {
      await api.post(`/pickup/credential/${encodeURIComponent(token)}/complete`, { requestId: uuid() });
      setStage('locking');
      await refresh();
    } catch (e: any) {
      setDeny({ code: e?.code ?? 'COMPLETE_FAILED', message: e?.message ?? '关门落锁失败', attempts: 1 });
      setStage('denied');
    } finally {
      setBusy(false);
    }
  };

  // ---------------- 加载 / 不存在 ----------------
  if (stage === 'boot' || (!view && !notFound)) {
    return (
      <div className="phone-shell">
        <div className="phone-frame">
          <PhoneTop wsOn={wsOn} />
          <div className="phone-loading" data-testid="phone-loading">
            <span className="spinner" style={{ width: 26, height: 26 }} />
            <div style={{ marginTop: 12 }}>正在打开您的取物凭据…</div>
          </div>
        </div>
      </div>
    );
  }

  if (notFound || !view) {
    return (
      <div className="phone-shell">
        <div className="phone-frame">
          <PhoneTop wsOn={wsOn} />
          <div className="phone-body">
            <div className="phone-card phone-denied-box" data-testid="phone-not-found">
              <div className="dicon">🔍</div>
              <h3>凭据不存在或链接无效</h3>
              <p>请向值班员确认您的手机取物凭据链接。</p>
            </div>
          </div>
          <PhoneFoot />
        </div>
      </div>
    );
  }

  const c = view.credential;
  const openConfirmed = view.cycle.openCommand?.status === 'confirmed';
  const lockConfirmed = view.cycle.lockCommand?.status === 'confirmed';
  const liveDenyCode = deny?.code ?? STATUS_CODE[c.status] ?? 'CREDENTIAL_INVALID';

  return (
    <div className="phone-shell">
      <div
        className="phone-frame"
        data-testid="phone-cred-page"
        data-phone-ready="1"
        data-token={c.token}
        data-credential-id={c.id}
        data-member-id={c.memberId}
        data-batch-id={c.batchId}
        data-locker-id={view.locker?.id ?? ''}
        data-credential-status={c.status}
      >
        <PhoneTop wsOn={wsOn} />

        <div className="phone-body" data-testid="phone-ready">
          {/* 凭据身份卡 */}
          <section className="phone-card">
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
              <h2 style={{ margin: 0 }}>我的取物凭据</h2>
              <span className="phone-status" data-testid="phone-cred-status" data-status={c.status}>
                {STATUS_TEXT[c.status] ?? c.status} · 第 {c.generation} 代
              </span>
            </div>
            <p className="phone-card-sub" style={{ marginTop: 6 }}>
              {view.batch.name} · {view.member.name}
              {view.member.phoneLabel ? `（${view.member.phoneLabel}）` : ''}
            </p>

            <div className="phone-locker-big" data-testid="phone-locker-box" data-locker-id={view.locker?.id ?? ''}>
              <div>
                <div style={{ fontSize: 12.5, color: 'var(--muted)', fontWeight: 700 }}>您的袋件柜格</div>
                <div className="lid" data-testid="phone-locker-id">{view.locker?.id ?? '—'}</div>
              </div>
              <div className="lmeta">
                {view.locker ? `${view.locker.size} 号格 · ${view.locker.status === 'free' ? '已释放' : '使用中'}` : '—'}
                <br />
                取件码 <span className="mono" style={{ fontSize: 16, letterSpacing: 2 }} data-testid="phone-code">{c.code}</span>
              </div>
            </div>

            <div className="phone-bag-list" data-testid="phone-bag-list">
              {view.bags.map((b) => (
                <div className="phone-bag-row" key={b.id} data-testid="phone-bag-row" data-bag-id={b.id} data-status={b.status}>
                  <span>🧳</span>
                  <span>{b.name}</span>
                  <span className="qty">× {b.qty}{b.status === 'retrieved' ? '（已取）' : ''}</span>
                </div>
              ))}
            </div>
          </section>

          {/* 操作区：按阶段渲染 */}
          {stage === 'denied' && (
            <section className="phone-card phone-denied-box" data-testid="phone-denied" data-code={liveDenyCode}>
              <div className="dicon">🚫</div>
              <h3>无法开门</h3>
              <p>{deny?.message || '该凭据已失效：撤回、使用或被新凭据取代后均不能再开柜门。'}</p>
              {deny && deny.attempts > 0 && (
                <div data-testid="phone-denied-result" data-code={deny.code} style={{ fontWeight: 800, marginBottom: 12 }}>
                  柜机拒绝本次开门请求：{deny.code}（第 {deny.attempts} 次尝试，已留痕）
                </div>
              )}
              <button className="btn btn-danger btn-lg btn-block" data-testid="phone-retry-open" disabled={busy} onClick={doOpen}>
                {busy ? <span className="spinner" /> : '↻ 再次尝试开门'}
              </button>
              <p style={{ margin: '12px 0 0', fontSize: 13 }}>如您认为这是错误，请联系现场值班员核验；登记人不能代您开门。</p>
            </section>
          )}

          {(stage === 'idle') && c.status === 'issued' && (
            <section className="phone-card">
              <div className="phone-steps"><span className="phone-step on" /><span className="phone-step" /><span className="phone-step" /></div>
              <div className="phone-door-stage">
                <DoorVisual open={false} label={view.locker?.id ?? ''} />
                <div className="phone-door-state" data-testid="phone-door-state" data-state="idle">
                  凭据有效，点击下方按钮向 {view.locker?.id ?? '柜格'} 发送开门指令
                </div>
                <button className="btn btn-green btn-lg btn-block" data-testid="phone-open-btn" disabled={busy} onClick={doOpen}>
                  {busy ? <span className="spinner" /> : '🔓 凭本人凭据开门取物'}
                </button>
              </div>
            </section>
          )}

          {stage === 'opening' && (
            <section className="phone-card">
              <div className="phone-steps">
                <span className="phone-step done" /><span className={`phone-step ${openConfirmed ? 'done' : 'on'}`} /><span className="phone-step" />
              </div>
              <div className="phone-door-stage">
                <DoorVisual open={openConfirmed} label={view.locker?.id ?? ''} />
                <div className="phone-door-state" data-testid="phone-door-status" data-state={openConfirmed ? 'confirmed' : 'pending'}>
                  {openConfirmed ? '✅ 柜门已打开，请取走属于您的袋件' : '⏳ 正在通过柜机通道打开柜门…'}
                </div>
                {openConfirmed && (
                  <button className="btn btn-primary btn-lg btn-block" data-testid="phone-complete-btn" disabled={busy} onClick={doComplete}>
                    {busy ? <span className="spinner" /> : '📦 已取走我的袋件，关门落锁'}
                  </button>
                )}
              </div>
            </section>
          )}

          {stage === 'locking' && (
            <section className="phone-card">
              <div className="phone-steps">
                <span className="phone-step done" /><span className="phone-step done" /><span className={`phone-step ${lockConfirmed ? 'done' : 'on'}`} />
              </div>
              <div className="phone-door-stage">
                <DoorVisual open={false} label={view.locker?.id ?? ''} />
                <div className="phone-door-state" data-testid="phone-lock-status" data-state={lockConfirmed ? 'confirmed' : 'pending'}>
                  {lockConfirmed ? '🔒 柜门已落锁' : '⏳ 正在关门落锁并核对格内袋件…'}
                </div>
              </div>
            </section>
          )}

          {stage === 'done' && (
            <section className="phone-card phone-done-box" data-testid="phone-done" data-cell-released={view.cycle.cellReleased ? 'true' : 'false'}>
              <div className="dicon">{view.cycle.cellReleased ? '🎉' : '✅'}</div>
              <h3>取物完成</h3>
              <p>您的凭据已使用并作废，不能再次开门。</p>
              {view.cycle.cellReleased
                ? <p>格口 {view.locker?.id} 已无袋件，柜门落锁并释放回空闲池。</p>
                : <p>您的袋件已取走、柜门已落锁；格口 {view.locker?.id} 内仍有其他成员的 {view.cycle.cellStoredBags} 件袋件，<b>格口保持占用、不可释放</b>。</p>}
              <div className="phone-meta" data-testid="phone-done-meta">
                开门指令：{c.lastOpenCommandId ?? '—'}<br />
                落锁指令：{c.lastLockCommandId ?? '—'}
              </div>
            </section>
          )}

          {/* 审计元信息（便于与真实开门记录交叉核对） */}
          <section className="phone-card" style={{ padding: 14 }}>
            <div className="phone-meta" style={{ margin: 0 }}>
              凭据 ID：{c.id}<br />
              令牌：{c.token}<br />
              实时通道：<span data-testid="phone-ws-state" data-state={wsOn ? 'on' : 'off'}>{wsOn ? '在线' : '重连中'}</span> · 状态每 300ms 轮询 + WS 推送
            </div>
          </section>
        </div>

        <PhoneFoot />
      </div>
    </div>
  );
}

function PhoneTop({ wsOn }: { wsOn: boolean }) {
  return (
    <header className="phone-topbar">
      <span className="logo">🧳</span>
      <div>
        <div className="ttl">寄存站 · 手机取物凭据</div>
        <div className="sub">活动批次成员专属 · 凭本人凭据开门</div>
      </div>
      <span className="spacer" />
      <span className="phone-ws" data-testid="phone-ws-dot" data-state={wsOn ? 'on' : 'off'} title="设备通道" />
    </header>
  );
}

function PhoneFoot() {
  return (
    <div className="phone-foot">
      凭据仅限本人使用 · 撤回/使用后立即失效 · 同格有他人袋件时格口不会释放<br />
      寄存站本地柜机模拟 · 开门记录与设备审计实时落库
    </div>
  );
}

function DoorVisual({ open, label }: { open: boolean; label: string }) {
  return (
    <div className="phone-door-visual" data-testid="phone-door-visual" data-open={open}>
      <span className="pd-label">{label}</span>
      <div className="phone-door-panel">
        {open ? '柜门开启中' : '柜门已关闭'}
        <span className="handle" />
      </div>
    </div>
  );
}
