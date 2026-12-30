import {RefreshCw} from 'lucide-react'
import {autoProfit,type AutoFill,type AutoProfitRow} from './liveAutoProfit'
import {LIVE_MAX_HOLDING_DAYS} from './livePilotLimits'
import type {AccountHolding} from './liveAccountView'
type Props={
 fills:AutoFill[]|null|undefined;loaded:boolean;holdings:AccountHolding[];names:Map<string,string>;
 accountLoading:boolean;onRefreshAccount:()=>void|Promise<void>
}
const won=(value:number)=>Math.round(value).toLocaleString('ko-KR')+'원'
const signed=(value:number)=>(value>0?'+':'')+won(value)
const percent=(value:number)=>(value>0?'+':'')+value.toFixed(2)+'%'
const tone=(value:number)=>value===0?'':'balance-'+(value>0?'gain':'loss')
const saleDistance=(row:AutoProfitRow)=>{
 if(row.status==='sold')return '-'
 if(!row.target)return '확인 전'
 const {profitPct,profitPrice,lossPct,lossPrice}=row.target
 if(profitPct<=0)return '익절 기준 도달'
 if(lossPct>=0)return '손절 기준 도달'
 return <span className="live-sale-distance">
  <span>익절까지 <b className="balance-gain">{percent(profitPct)}</b> <small>{won(profitPrice)}</small></span>
  <span>손절까지 <b className="balance-loss">{percent(lossPct)}</b> <small>{won(lossPrice)}</small></span></span>
}
const when=(value:string)=>new Date(value).toLocaleString('ko-KR',{timeZone:'Asia/Seoul',hourCycle:'h23',
 month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'})
export default function LiveAutoProfit({fills,loaded,holdings,names,accountLoading,onRefreshAccount}:Props){
 const result=fills?autoProfit(fills,holdings):null
 const pricedAt=result?.rows.find(row=>row.pricedAt)?.pricedAt
 const noneValued=!!result&&result.ratePct===null
 return <div className="panel">
  <div className="panel-heading"><div><h3>자동매매 수익</h3>
    <span>자동매매가 산 종목만 계산 · 직접 산 종목과 지정가 주문은 제외</span></div>
   <button type="button" className="outline-button" disabled={accountLoading} onClick={()=>void onRefreshAccount()}>
    <RefreshCw size={16}/> {accountLoading?'조회 중…':'현재가 새로고침'}</button>
  </div>
  {!result?<p className="live-empty">{loaded?'자동매매 체결 기록을 읽지 못했습니다.':'자동매매 체결 기록 조회 중'}</p>
   :!result.rows.length?<p className="live-empty">아직 체결된 자동매수가 없습니다.</p>:<>
   <div className="live-balance-grid">
    <div className="live-balance-item"><small>자동매매 총수익</small>
     <strong className={noneValued?'':tone(result.total)}>{noneValued?'확인 전':signed(result.total)}</strong>
     {result.ratePct!==null&&<small>수익률 {percent(result.ratePct)}</small>}</div>
    <div className="live-balance-item"><small>팔아서 확정된 수익</small>
     <strong className={tone(result.realized)}>{result.soldCount?signed(result.realized):'아직 없음'}</strong>
     <small>매도 {result.soldCount}종목</small></div>
    <div className="live-balance-item"><small>보유 중 평가수익</small>
     <strong className={tone(result.unrealized)}>{!result.heldCount?'보유 없음':result.unpriced===result.heldCount?'확인 전':signed(result.unrealized)}</strong>
     <small>보유 {result.heldCount}종목{pricedAt?' · '+when(pricedAt)+' 가격':''}</small></div>
    <div className="live-balance-item"><small>자동매수 누적 금액</small>
     <strong>{won(result.bought)}</strong><small>주문가 기준</small></div>
   </div>
   {result.unpriced>0&&<p className="live-trial-inline-error" style={{marginTop:12}}>보유 {result.unpriced}종목은 현재가를 확인하지 못해 합계에서 뺐습니다. ‘현재가 새로고침’을 눌러 주세요. M-able에서 직접 판 종목이라면 매도 기록이 앱에 없어 계산할 수 없습니다.</p>}
   <div className="table-wrap" style={{marginTop:14}}><table className="live-balance-table">
    <thead><tr><th>종목</th><th>상태</th><th>수량</th><th>매수가</th><th>현재가·매도가</th><th>수익</th><th>수익률</th><th>매도까지 남은 %</th></tr></thead>
    <tbody>{result.rows.map(row=><tr key={row.code+row.status}>
     <td><strong>{row.name||names.get(row.code)||row.code}</strong><span className="live-holding-code">{row.code}</span></td>
     <td data-label="상태">{row.status==='held'?'보유 중':'매도 완료'+(row.soldDay?' · '+Number(row.soldDay.slice(5,7))+'/'+Number(row.soldDay.slice(8)):'')}</td>
     <td data-label="수량">{row.quantity}주</td>
     <td data-label="매수가">{won(row.entry)}</td>
     <td data-label={row.status==='held'?'현재가':'매도가'}>{row.exit===null?'확인 전':won(row.exit)}</td>
     <td data-label="수익" className={row.profit===null?'':tone(row.profit)}>{row.profit===null?'확인 전':signed(row.profit)}</td>
     <td data-label="수익률" className={row.profit===null?'':tone(row.profit)}>{row.ratePct===null?'-':percent(row.ratePct)}</td>
     <td data-label="매도까지">{saleDistance(row)}</td>
    </tr>)}</tbody>
   </table></div>
   {result.heldCount>0&&<p className="notification-hint" style={{marginTop:12}}>남은 %는 위 표의 현재가에서 자동 매도 기준 가격까지의 거리입니다. 서버는 자동매매가 켜진 정규장에 1분마다 새 가격으로 따로 판단하고, 산 지 {LIVE_MAX_HOLDING_DAYS}일이 지나면 가격과 관계없이 매도를 시도합니다.</p>}
   <p className="notification-hint" style={{marginTop:12}}>수수료와 세금을 빼기 전 금액입니다. 판 종목은 주문가로 계산해 실제 체결가와 조금 다를 수 있습니다.</p>
  </>}
 </div>
}
