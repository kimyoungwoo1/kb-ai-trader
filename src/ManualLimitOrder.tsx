import { useCallback, useEffect, useState } from 'react'
import { orderStatusLabel, LiveOrderRecovery, LiveOrderEvidence, type LiveOrder } from './LiveTrial'
import { validateLiveBuyInput } from './liveBuyValidation'
import { LIVE_BUY_LIMIT_LABEL, LIVE_DAILY_BUYS, LIVE_MAX_POSITIONS } from './livePilotLimits'
import { isPositionClosed } from './liveAccountView'

type Status = { enabled: boolean; armed?: boolean; hardEnabled: boolean; orders?: LiveOrder[] }
type Stock = { code: string; name: string; market?: string }
type StockQuote = { code: string; price: number; checkedAt: string } | { code: string; error: string }
type Preview = { permitted: boolean; reasons: string[]; requiredCash: number }
type DiagnosticCheck={label:string;status:'PASS'|'BLOCKED'|'UNVERIFIED';detail:string}
const results: Record<string, string> = {
  accepted_not_filled: 'KB 주문 접수 · 체결은 주문 기록에서 확인하세요.',
  manual_locked: '정규장에 자동매매를 잠근 상태에서만 지정가 주문을 보낼 수 있습니다.',
  invalid_signal: '종목코드, 수량 또는 지정가를 다시 확인하세요.',
  disarmed_after_claim: '전송 직전에 주문 허용 조건이 바뀌어 주문을 보류했습니다.',
  not_claimed: '주문 전송권을 확보하지 못했습니다. 주문 기록을 확인하세요.',
  budget_exceeded: '지정가와 수량이 시험 주문 한도를 초과했습니다.',
  history_unavailable: 'KB 주문·체결 조회를 완료하지 못해 전송을 보류했습니다.',
 insufficient_cash:'주문 미전송 · KB 주문가능금액 부족',
 buying_power_unverified:'주문 미전송 · KB 주문가능금액 확인 실패',
 buy_holdings_unverified:'주문 미전송 · KB 보유수량 교차 확인 실패',
 buy_account_checks_failed:'주문 미전송 · KB 주문가능금액과 보유수량 모두 확인 실패',
  account_not_verified: 'KB 보유수량 또는 주문가능금액을 확인하지 못했습니다.',
  already_held_in_real_account: '기존 보유종목은 시험 주문 대상에서 제외됩니다.',
  journal_unavailable: '주문 원장을 확인하지 못했습니다.',
  risk_blocked: '당일 주문 한도 또는 주문가능금액 조건을 충족하지 못했습니다.',
  duplicate_or_blocked: '당일 주문 기록, 미확정 주문 또는 자동매매 잠금 상태를 확인하세요.',
  order_auth_not_sent: 'KB 인증 실패 · 실제 주문 미전송 확인 · 수동 재시험 조건을 다시 점검하세요.',
  unknown_order_result: '접수 여부 미확정 · 같은 주문을 다시 보내기 전에 주문 기록과 M-able을 확인하세요.',
  rejected: 'KB가 주문을 거부했습니다. 원장의 KB 주문내역 대조에서 재시험 가능 여부를 확인하세요.',
}

export default function ManualLimitOrder({ token }: { token: string }) {
  const [status, setStatus] = useState<Status | null>(null)
  const [statusError, setStatusError] = useState(false)
  const [query, setQuery] = useState('')
  const [stock, setStock] = useState<Stock | null>(null)
  const [searchResult, setSearchResult] = useState<{ term: string; stocks: Stock[] } | null>(null)
  const [searchMessage, setSearchMessage] = useState('')
  const [quote, setQuote] = useState<StockQuote | null>(null)
  const [quoteRequest, setQuoteRequest] = useState(0)
  const [quantity, setQuantity] = useState('1')
  const [price, setPrice] = useState('')
  const [preview, setPreview] = useState<Preview | null>(null)
  const [checks,setChecks]=useState<DiagnosticCheck[]>([])
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const [closeResult, setCloseResult] = useState<{ id: string; message: string } | null>(null)
  const request = useCallback(async (body: object, timeout = 15_000) => {
    const response = await fetch('/api/live/trial', {
      method: 'POST', cache: 'no-store', signal: AbortSignal.timeout(timeout),
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
      body: JSON.stringify(body),
    })
    return response.json()
  }, [token])
  const refresh = useCallback(async () => {
    try {
      const data = await request({ action: 'manualStatus' })
      if (data.success !== true) throw Error()
      setStatus(data)
      setStatusError(false)
    } catch { setStatusError(true) }
  }, [request])
  useEffect(() => {
    void refresh()
    const timer = window.setInterval(() => void refresh(), 30_000)
    return () => window.clearInterval(timer)
  }, [refresh])

  useEffect(() => {
    const term = query.trim()
    if (stock || term.length < 2) return
    const controller = new AbortController()
    const timer = window.setTimeout(async () => {
      setSearchMessage('종목 검색 중…')
      try {
        const response = await fetch('/api/kb/search-stocks', {
          method: 'POST', cache: 'no-store',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
          body: JSON.stringify({ query: term }),
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(26_000)]),
        })
        const data = await response.json()
        if (controller.signal.aborted) return
        if (!response.ok || !data.success || !Array.isArray(data.stocks)) throw Error()
        const stocks = data.stocks.filter((item: Stock) =>
          typeof item?.name === 'string' && item.name.trim() && typeof item.code === 'string' && /^\d{6}$/.test(item.code))
        setSearchResult({ term, stocks })
        setSearchMessage(stocks.length ? '목록에서 주문할 종목을 선택하세요.' : '검색 결과가 없습니다.')
      } catch {
        if (!controller.signal.aborted) setSearchMessage('종목 검색에 실패했습니다. 검색어를 다시 입력해 주세요.')
      }
    }, 350)
    return () => { window.clearTimeout(timer); controller.abort() }
  }, [query, stock, token])

  useEffect(() => {
    if (!stock) return
    const controller = new AbortController()
    const { code, name } = stock
    void (async () => {
      try {
        const response = await fetch('/api/kb/quotes', {
          method: 'POST', cache: 'no-store',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
          body: JSON.stringify({ stocks: [{ code, name }] }),
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(48_000)]),
        })
        const data = await response.json()
        if (controller.signal.aborted) return
        const item = Array.isArray(data.results) ? data.results.find((row: {code?: string}) => row?.code === code) : null
        if (!response.ok || data.success !== true || item?.error || !Number.isFinite(item?.price) ||
            item.price <= 0 || !Number.isFinite(Date.parse(item.checked_at))) {
          setQuote({ code, error: data.rate_limited ? 'KB 현재가 호출 제한 · 잠시 후 다시 조회해 주세요.' :
            'KB 현재가를 확인할 수 없습니다. 다시 조회해 주세요.' })
          return
        }
        setQuote({ code, price: item.price, checkedAt: item.checked_at })
      } catch {
        if (!controller.signal.aborted) setQuote({ code, error: 'KB 현재가 조회에 실패했습니다.' })
      }
    })()
    return () => controller.abort()
  }, [stock, token, quoteRequest])

  const autoArmed = status?.armed ?? status?.enabled
  const allowed = !statusError && status?.hardEnabled && !autoArmed
  const fields = { code: stock?.code ?? '', quantity: Number(quantity), limitPrice: Number(price) }
  const edit = (set: (value: string) => void, value: string) => {
    set(value)
    setPreview(null)
    setChecks([])
    setMessage('')
  }
  function changeSearch(value: string) {
    edit(setQuery, value)
    setStock(null)
    setQuote(null)
    setSearchResult(null)
    setSearchMessage('')
    setPrice('')
  }
  function selectStock(item: Stock) {
    edit(setQuery, item.name)
    setStock(item)
    setQuote(null)
    setSearchResult(null)
    setSearchMessage('')
  }
  async function inspect() {
    if (!stock) return
    const issue = validateLiveBuyInput(stock.code, quantity, price)
    if (issue) { setMessage(issue); return }
    setBusy(true)
    setMessage('')
    setPreview(null)
    setChecks([])
    try {
      const data = await request({ action: 'manualDiagnostic', ...fields }, 110_000)
      if (!data.success) throw Error(data.message || '주문 점검 실패')
      setPreview(data.preview)
      setChecks(Array.isArray(data.checks)?data.checks:[])
    } catch (error) {
      setMessage(error instanceof Error ? error.message : '주문 점검 실패')
    } finally { setBusy(false) }
  }
  async function submit() {
    if (!allowed || !stock || !preview?.permitted || busy) return
    setBusy(true)
    setPreview(null)
    setMessage('')
    try {
      const data = await request({
        action: 'manualBuy', ...fields,
        requestId: crypto.randomUUID(), confirmation: '지정가 실매수 확인',
      }, 120_000)
      const diagnostic=data.diagnostic
        const labels:Record<string,string>={token_unavailable:'인증 실패',gate_closed:'전송 직전 잠금',
          timeout:'주문 응답 시간 초과',transport_error:'주문 연결 오류',non_json:'JSON 아닌 응답',
          unverified_ack:'KB 접수 응답 검증 실패',broker_rejected:'KB 업무 거부',accepted:'KB 접수 확인'}
        const details=diagnostic?[
          diagnostic.tr,labels[diagnostic.outcome]??'응답 확인 필요',
          diagnostic.post_started===false?'주문 POST 미실행':'',
          diagnostic.http_status? 'HTTP '+diagnostic.http_status:'',
          diagnostic.result_code||diagnostic.process_code||diagnostic.process_flag?
           '업무코드 '+[diagnostic.result_code,diagnostic.process_code,diagnostic.process_flag].map(x=>x||'-').join('/'):'',
          diagnostic.process_message?'KB 안내: '+diagnostic.process_message:'',
          Number.isFinite(diagnostic.duration_ms)?(diagnostic.duration_ms/1000).toFixed(1)+'초':'',
          diagnostic.journal_saved===false?'D1 원장 반영 실패':'',
          diagnostic.request_id?'진단 ID '+diagnostic.request_id:'',
        ].filter(Boolean).join(' · '):''
        setMessage([results[data.decision] ?? data.message ?? '주문 결과를 확인할 수 없습니다. 주문 기록을 확인하세요.',details].filter(Boolean).join(' · '))
    } catch {
      setMessage('응답을 받지 못했습니다. 같은 주문을 다시 보내기 전에 주문 기록과 M-able을 확인하세요.')
    } finally {
      await refresh()
      setBusy(false)
    }
  }

  async function closePosition(order: LiveOrder) {
    if (!allowed || busy) return
    setBusy(true)
    setCloseResult(null)
    try {
      const data = await request({ action: 'closeManualPosition', orderId: order.id, confirmation: 'M-able 전량 매도 확인' }, 110_000)
      setCloseResult({ id: order.id, message: data.message || 'KB 확인 실패 · 기존 기록 유지' })
    } catch {
      setCloseResult({ id: order.id, message: 'KB 확인 응답 없음 · 새로고침 후 기록을 확인해 주세요.' })
    } finally {
      await refresh()
      setBusy(false)
    }
  }

  const matches = !stock && searchResult?.term === query.trim() ? searchResult.stocks : []
  const selectedQuote = stock && quote?.code === stock.code ? quote : null
  const orders = status?.orders?.filter(order => order.id.startsWith('manual-buy-')) ?? []
  return <section className="notification-page">
    <div className="page-heading"><div><div className="eyebrow">MANUAL LIMIT ORDER</div><h1>지정가 주문</h1>
      <p>정규장 국내주식 지정가 매수 · 수수료 여유금 포함 {LIVE_BUY_LIMIT_LABEL} · 총 한도 {LIVE_BUY_LIMIT_LABEL} · 하루 체결 {LIVE_DAILY_BUYS}건 · 동시 {LIVE_MAX_POSITIONS}종목 · 주문당 1주 · 미확정 주문 차단 · 당일 실패 3회 제한</p>
    </div><button className="outline-button" onClick={() => void refresh()}>새로고침</button></div>
    <div className="panel" style={{ padding: 20, display: 'grid', gap: 12 }}>
      <p className="notification-hint">{statusError || !status ? '서버 주문 상태 확인 필요' :
        autoArmed ? '실계좌 자동매매 메뉴에서 자동매매를 잠근 뒤 진행하세요.' :
        status.hardEnabled ? '종목과 금액을 점검한 뒤 확인 버튼으로 실제 주문을 보냅니다.' : '서버 시험매매 설정이 잠겨 있습니다.'}</p>
      <div className="paper-stock-search" style={{width:'min(100%, 380px)'}}>
        <label>종목명 <input className="live-trial-field" value={query} disabled={busy} autoComplete="off"
          placeholder="종목명 검색" maxLength={60} onChange={e => changeSearch(e.target.value)} /></label>
        {stock && <p className="paper-selected-stock">선택한 종목 <strong>{stock.name}</strong> ({stock.code})
          <button type="button" disabled={busy} onClick={() => changeSearch('')}>변경</button>
        </p>}
        {searchMessage && <p role="status" className="paper-search-status">{searchMessage}</p>}
        {matches.length > 0 && <div className="paper-stock-results" aria-label="종목 검색 결과">{matches.map(item =>
          <button type="button" key={item.code} disabled={busy} onClick={() => selectStock(item)}>
            <b>{item.name}</b><span>{item.code}{item.market ? ' · ' + item.market : ''}</span>
          </button>)}</div>}
      </div>
      {stock && <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        <p role="status" className="notification-hint">
          {!selectedQuote ? 'KB 현재가 조회 중…' : 'error' in selectedQuote ? selectedQuote.error : <>
            KB 현재가 <strong>{selectedQuote.price.toLocaleString('ko-KR')}원</strong>
            {' · 조회 '}{new Date(selectedQuote.checkedAt).toLocaleTimeString('ko-KR', { timeZone: 'Asia/Seoul' })} KST
          </>}
        </p>
        <button className="outline-button" type="button" disabled={!selectedQuote || busy}
          onClick={() => { setQuote(null); setQuoteRequest(value => value + 1) }}>현재가 새로고침</button>
      </div>}
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
        <label>수량 <input className="live-trial-field" inputMode="numeric" value={quantity} disabled={busy} onChange={e => edit(setQuantity, e.target.value)} /></label>
        <label>지정가(원) <input className="live-trial-field" inputMode="numeric" value={price} disabled={busy} onChange={e => edit(setPrice, e.target.value)} /></label>
        <button className="outline-button" type="button" disabled={busy || !stock} onClick={() => void inspect()}>실주문 전 종합 점검</button>
      </div>
      {checks.length>0&&<div className="notification-list" aria-live="polite">
        {checks.map(check=><div className="notification-item" key={check.label}>
          <div className="notification-item-heading"><strong>{check.label}</strong><span>{check.status==='PASS'?'통과':check.status==='BLOCKED'?'차단':'미검증'}</span></div>
          <p>{check.detail}</p>
        </div>)}
        <p className="notification-hint">실제 주문 POST 및 원장 예약 없이 실행한 검사입니다. 실제 주문 시 모든 안전 조건을 다시 확인합니다.</p>
      </div>}
      {preview && stock && <div>
        {preview.permitted ? <>
          <p>실계좌 매수 <strong>{stock.name}</strong> ({stock.code}) · {quantity}주 × {Number(price).toLocaleString('ko-KR')}원 · 예상 필요 현금 {preview.requiredCash.toLocaleString('ko-KR')}원</p>
          <button className="outline-button" type="button" disabled={busy || !allowed} onClick={() => void submit()}>확인하고 실제 지정가 매수</button>
        </> : <p role="alert">{preview.reasons.join(' · ')}</p>}
      </div>}
      {busy && <p role="status">KB증권과 서버 원장을 확인 중입니다.</p>}
      {message && <p role="status">{message}</p>}
    </div>
    <div className="panel" style={{ padding: 20 }}>
      <h3>수동 지정가 주문 기록</h3>
      <p className="notification-hint">미체결 주문 취소는 M-able에서 직접 확인하세요.</p>
      {orders.length ? <div className="notification-list">{orders.map(order =>
        <article key={order.id} className="notification-item">
          <strong>{order.code} · {orderStatusLabel(order)}</strong>
          <p>{order.quantity}주 × {order.limit_price.toLocaleString('ko-KR')}원 · 체결 {order.filled_quantity}주 · KB 주문번호 {order.broker_order_id ?? '미확인'}</p>
          <LiveOrderEvidence order={order}/>
          {order.filled_quantity > 0 && ['FILLED', 'CANCELED'].includes(order.state) && !isPositionClosed(order) && <div>
            <p className="notification-hint">M-able에서 전량 매도했다면 기록을 종결해야 보유 자리와 한도가 비워집니다. KB 매도 체결과 보유 0주를 조회로 확인하며 주문은 보내지 않습니다.</p>
            <button type="button" className="outline-button" disabled={!allowed || busy} onClick={() => void closePosition(order)}>M-able 전량 매도 확인 · 기록 종결</button>
            {closeResult?.id === order.id && <p role="status">{closeResult.message}</p>}
          </div>}
          <LiveOrderRecovery order={order} token={token} locked={!!status&&!statusError&&!autoArmed} onRefresh={refresh}/>
        </article>)}</div> : <p>{statusError || !status ? '주문 기록 확인 필요' : '수동 주문 기록 없음'}</p>}
    </div>
  </section>
}
