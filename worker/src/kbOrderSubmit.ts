/**
 * KB domestic order send adapter.
 * The caller must first atomically persist SENDING in D1 and satisfy the
 * daily budget/position checks; otherwise it must never call this adapter.
 * Never retry a submitted order when HTTP response was lost.
 */
import {getKbAccessToken,kbBaseUrl,KbAuthError,type KbCredentials} from './kbToken'
import {makeLimitOrder,makeCancelOrder,parseOrderAck,parseCancelAck} from './kbOrderContract'

export type BrokerWriteResult =
 | {state:'ACCEPTED';brokerOrderNo:string}
 | {state:'REJECTED';reason:string;notSent?:'authentication'|'pre_send'}
 | {state:'UNKNOWN';reason:string}

// Fixed, non-sensitive metadata only. Never log credentials, headers,
 // account identifiers, raw response bodies, or broker order numbers.
export type BrokerWriteDiagnostic={
 request_id:string;tr:string;side:'BUY'|'SELL'|'CANCEL';
 stage:'authentication'|'pre_send'|'transport'|'response';
 outcome:string;duration_ms:number;http_status?:number;
 result_code?:string;process_code?:string;process_flag?:string;process_message?:string;
 cf_ray?:string;order_number_present?:boolean;order_number_absent?:boolean;post_started:boolean;
 journal_saved?:boolean
}
export type BrokerWriteObserver=(diagnostic:BrokerWriteDiagnostic)=>void
const safeCode=(value:unknown)=>{
 const code=String(value??'').trim()
 return /^[A-Za-z0-9_-]{1,16}$/.test(code)?code:undefined
}
// KB's short Korean explanation of a declined order. Mask anything shaped like
// an account or order number, and drop text that is not a Korean message.
const safeMessage=(value:unknown)=>{
 const text=String(value??'').replace(/[^가-힣A-Za-z0-9 .,()\[\]·:_%/-]/g,' ')
  .replace(/\d[\d-]{4,}/g,'***').replace(/\s+/g,' ').trim().slice(0,120)
 return /[가-힣]{2}/.test(text)?text:undefined
}
function classifyResponse(value:unknown,httpStatus:number,side:'BUY'|'SELL'|'CANCEL'):BrokerWriteResult{
 const payload=value as any
 const httpSuccess=httpStatus>=200&&httpStatus<300
 if(httpSuccess){
  if(side==='CANCEL'){
   if(parseCancelAck(payload))return {state:'ACCEPTED',brokerOrderNo:String(payload.dataBody.ordr_no).trim()}
  }else{
   const ack=parseOrderAck(payload,side)
   if(ack.accepted&&ack.orderNo)return {state:'ACCEPTED',brokerOrderNo:ack.orderNo}
  }
 }
 const header=payload?.dataHeader
 const businessCode=String(header?.resultCode??'').trim()
 const flag=String(header?.processFlag??'').trim()
 // Only a valid explicit broker rejection is considered final.
 if((httpSuccess||(httpStatus>=400&&httpStatus<500))&&/^\d{3}$/.test(businessCode)&&businessCode!=='200'&&flag==='E'&&/^\d{4}$/.test(String(header?.processCode??'').trim())&&String(payload?.dataBody?.ordr_no??'').trim()==='')
  return {state:'REJECTED',reason:'KB 업무 거부 응답 · 코드 '+businessCode.slice(0,20)}
 return {state:'UNKNOWN',reason:'주문 처리 여부 불명 · 증권사 주문/체결조회로 확인 필요'}
}
async function once(env:KbCredentials,path:string,body:unknown,side:'BUY'|'SELL'|'CANCEL',
 observe?:BrokerWriteObserver,beforeSend?:()=>Promise<boolean>):Promise<BrokerWriteResult>{
 const requestId=crypto.randomUUID(), started=Date.now()
 const report=(stage:BrokerWriteDiagnostic['stage'],outcome:string,postStarted:boolean,
  details:Partial<BrokerWriteDiagnostic>={})=>{
  const diagnostic:BrokerWriteDiagnostic={request_id:requestId,tr:path.split('/').pop()!.toUpperCase(),
   side,stage,outcome,duration_ms:Date.now()-started,post_started:postStarted,...details}
  console.log(JSON.stringify({event:'kb_order_result',...diagnostic}))
  try{observe?.(diagnostic)}catch{/* diagnostics never affect a broker write */}
 }
 // OAuth failure happens before any broker order POST. Do not confuse it
 // with a lost order response. Retain the journal/daily reservation.
 let token:string
 try{token=await getKbAccessToken(env)}
 catch(error){
  report('authentication','token_unavailable',false,
   error instanceof KbAuthError&&error.upstreamStatus?{http_status:error.upstreamStatus}:{})
  return {state:'REJECTED',reason:'KB 인증 실패 · 주문 미전송',notSent:'authentication'}
 }
 // OAuth recovery may have taken time. Recheck the existing D1 order gate
 // immediately before issuing the one and only POST.
 if(beforeSend){
  let allowed=false
  try{allowed=await beforeSend()}catch{/* fail closed */}
  if(!allowed){
   report('pre_send','gate_closed',false)
   return {state:'REJECTED',reason:'전송 직전 주문 허용 조건 확인 실패 · 주문 미전송',notSent:'pre_send'}
  }
 }
 let response:Response
 const timeoutMs=side==='CANCEL'?15_000:25_000
 const postStartedAt=Date.now()
 console.log(JSON.stringify({event:'kb_order_post_started',request_id:requestId,
  tr:path.split('/').pop()!.toUpperCase(),side,route:'direct',timeout_ms:timeoutMs}))
 try{
  response=await fetch(kbBaseUrl(env)+path,{
   method:'POST',redirect:'manual',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},
   body:JSON.stringify(body),signal:AbortSignal.timeout(timeoutMs)
  })
 }catch(error){
  const name=error instanceof Error?error.name:''
  const outcome=name==='TimeoutError'||name==='AbortError'?'timeout':'transport_error'
  report('transport',outcome,true,{duration_ms:Date.now()-postStartedAt})
  return {state:'UNKNOWN',reason:'주문 전송 응답 없음 · 재전송 금지'}
 }
 const ray=response.headers.get('cf-ray')||''
 const details:Partial<BrokerWriteDiagnostic>={http_status:response.status,
  ...(/^[a-fA-F0-9]{16,32}-[A-Z]{3}$/.test(ray)?{cf_ray:ray}:{})}
 let data:unknown
 try {data=await response.json()}
 catch{
  report('response','non_json',true,{...details,duration_ms:Date.now()-postStartedAt})
  return {state:'UNKNOWN',reason:'주문 응답 파싱 실패 · 재전송 금지'}
 }
 const payload=data as any
 const result=classifyResponse(data,response.status,side)
 report('response',result.state==='ACCEPTED'?'accepted':
  result.state==='REJECTED'?'broker_rejected':'unverified_ack',true,
  {...details,duration_ms:Date.now()-postStartedAt,
   result_code:safeCode(payload?.dataHeader?.resultCode),
   process_code:safeCode(payload?.dataHeader?.processCode),
   process_flag:safeCode(payload?.dataHeader?.processFlag),
   ...(result.state==='ACCEPTED'?{}:{process_message:safeMessage(payload?.dataHeader?.processMessage)}),
   // KB pads empty numbers with zeros, so an all-zero value is not an order number.
   order_number_present:/^(?!0+$)\d{1,15}$/.test(String(payload?.dataBody?.ordr_no??'').trim()),
   order_number_absent:/^0*$/.test(String(payload?.dataBody?.ordr_no??'').trim())})
 return result
}
export async function submitKbLimitOnce(env:KbCredentials,side:'BUY'|'SELL',
 input:{code:string;quantity:number;price:number},
 observe?:BrokerWriteObserver,beforeSend?:()=>Promise<boolean>):Promise<BrokerWriteResult>{
 const request=makeLimitOrder(side,input)
 return once(env,request.path,request.body,side,observe,beforeSend)
}
export async function submitKbCancelOnce(env:KbCredentials,code:string,brokerOrderNo:string):Promise<BrokerWriteResult>{
 const request=makeCancelOrder(code,brokerOrderNo)
 return once(env,request.path,request.body,'CANCEL')
}
