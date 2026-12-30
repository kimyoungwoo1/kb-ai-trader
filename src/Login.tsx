import { useMemo, useState, type FormEvent } from 'react'
import qrcode from 'qrcode-generator'
import { postApi } from './api'

type Step = 'password' | 'code' | 'recovery' | 'enroll' | 'saveRecovery'
type Enrollment = { secret: string; otpauth: string }

/** Drawn here rather than by a web service, because the address contains the sign-in secret. */
function QrCode({ text }: { text: string }) {
  const { size, path } = useMemo(() => {
    const code = qrcode(0, 'M')
    code.addData(text)
    code.make()
    const size = code.getModuleCount()
    let path = ''
    for (let row = 0; row < size; row++)
      for (let column = 0; column < size; column++)
        if (code.isDark(row, column)) path += `M${column + 4} ${row + 4}h1v1h-1z`
    return { size: size + 8, path }
  }, [text])
  return <svg className="login-qr" viewBox={`0 0 ${size} ${size}`} role="img" aria-label="인증 앱 등록 QR 코드" shapeRendering="crispEdges">
    <rect width={size} height={size} fill="#fff" /><path d={path} fill="#000" /></svg>
}

export default function Login({ notice, onLogin }: { notice: string; onLogin: (token: string) => void }) {
  const [step, setStep] = useState<Step>('password')
  const [password, setPassword] = useState('')
  const [code, setCode] = useState('')
  const [recovery, setRecovery] = useState('')
  const [enrollment, setEnrollment] = useState<Enrollment | null>(null)
  const [issued, setIssued] = useState<{ token: string; recoveryCode: string } | null>(null)
  const [saved, setSaved] = useState(false)
  const [copied, setCopied] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(notice)

  const show = (next: Step) => { setStep(next); setCode(''); setRecovery(''); setError('') }
  const restart = () => { setPassword(''); setEnrollment(null); show('password') }
  const copy = async (text: string) => {
    try { await navigator.clipboard.writeText(text); setCopied(text) }
    catch { setError('복사하지 못했습니다. 직접 적어 주세요.') }
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (step === 'saveRecovery') { if (issued) onLogin(issued.token); return }
    setBusy(true); setError('')
    try {
      const { ok, data } = await postApi('', '/api/auth/login', {
        password,
        ...(step === 'code' || step === 'enroll' ? { code } : step === 'recovery' ? { recovery } : {}),
      }, { timeoutMs: 20_000 })
      if (!ok) { setCode(''); setError(data?.message || '로그인 실패'); return }
      if (data.step === 'code') { show('code'); return }
      if (data.step === 'enroll') { setEnrollment({ secret: data.secret, otpauth: data.otpauth }); show('enroll'); return }
      if (data.recovery_code) { setIssued({ token: data.token, recoveryCode: data.recovery_code }); setEnrollment(null); show('saveRecovery'); return }
      onLogin(data.token)
    } catch { setError('서버에 연결하지 못했습니다.') }
    finally { setBusy(false) }
  }

  const codeInput = <input key="code" inputMode="numeric" autoComplete="one-time-code" autoFocus={step === 'code'} value={code}
    onChange={event => setCode(event.target.value.replace(/\D/g, '').slice(0, 6))} placeholder="인증 코드 6자리" aria-label="인증 코드 6자리" required />

  return <main className="login-page"><form className="login-card" onSubmit={submit}>
    <div className="brand-mark">KB</div><h1>KB AI TRADER</h1>
    {step === 'password' && <>
      <p>대시보드 비밀번호로 로그인하세요.</p>
      <input key="password" type="password" autoComplete="current-password" value={password} onChange={event => setPassword(event.target.value)} placeholder="대시보드 비밀번호" aria-label="대시보드 비밀번호" required />
      <button type="submit" disabled={busy}>{busy ? '확인 중...' : '다음'}</button>
    </>}
    {step === 'code' && <>
      <p>인증 앱에 표시된 KB AI TRADER 코드를 입력하세요.</p>
      {codeInput}
      <button type="submit" disabled={busy || code.length !== 6}>{busy ? '확인 중...' : '로그인'}</button>
      <button type="button" className="login-link" onClick={() => show('recovery')}>인증 앱을 쓸 수 없나요?</button>
    </>}
    {step === 'recovery' && <>
      <p>등록할 때 저장한 복구 코드를 입력하면 인증 앱을 새로 등록합니다.</p>
      <input key="recovery" autoComplete="off" autoCapitalize="characters" autoFocus value={recovery} onChange={event => setRecovery(event.target.value)} placeholder="XXXXX-XXXXX-XXXXX-XXXXX" aria-label="복구 코드" required />
      <button type="submit" disabled={busy}>{busy ? '확인 중...' : '인증 앱 다시 등록'}</button>
      <button type="button" className="login-link" onClick={() => show('code')}>인증 코드로 로그인</button>
    </>}
    {step === 'enroll' && enrollment && <>
      <p>Google Authenticator 같은 인증 앱으로 QR 코드를 찍고, 앱에 나온 숫자 6자리를 입력하세요.</p>
      <QrCode text={enrollment.otpauth} />
      <a className="login-link" href={enrollment.otpauth}>이 휴대폰의 인증 앱에 바로 등록</a>
      <p>QR을 찍을 수 없으면 앱에서 설정 키 입력을 고르고 아래 키를 넣으세요.</p>
      <code className="login-secret">{enrollment.secret.match(/.{1,4}/g)?.join(' ')}</code>
      <button type="button" className="login-link" onClick={() => void copy(enrollment.secret)}>{copied === enrollment.secret ? '키를 복사했습니다' : '키 복사'}</button>
      {codeInput}
      <button type="submit" disabled={busy || code.length !== 6}>{busy ? '확인 중...' : '등록하고 로그인'}</button>
    </>}
    {step === 'saveRecovery' && issued && <>
      <p>인증 앱이 등록되었습니다. 휴대폰을 잃어버렸을 때 쓸 복구 코드입니다. <strong>지금 한 번만 보이니</strong> 휴대폰이 아닌 곳에 저장하세요.</p>
      <code className="login-secret">{issued.recoveryCode}</code>
      <button type="button" className="login-link" onClick={() => void copy(issued.recoveryCode)}>{copied === issued.recoveryCode ? '복구 코드를 복사했습니다' : '복구 코드 복사'}</button>
      <label className="login-check"><input type="checkbox" checked={saved} onChange={event => setSaved(event.target.checked)} /> 복구 코드를 저장했습니다.</label>
      <button type="submit" disabled={!saved}>대시보드 열기</button>
    </>}
    {step !== 'password' && step !== 'saveRecovery' && <button type="button" className="login-link" onClick={restart}>처음부터 다시</button>}
    {error && <p className="error" role="alert">{error}</p>}
  </form></main>
}
