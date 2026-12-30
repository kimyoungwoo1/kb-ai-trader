/**
 * Dashboard sign-in: password, then a code from an authenticator app (TOTP, RFC 6238).
 * The password only opens the sign-in. Every other API call needs a session, which
 * expires and is stored as a hash.
 */
type LoginEnv = { DASHBOARD_API_KEY?: string; KB_APP_SECRET?: string; PAPER_DB?: any }
type MfaRow = { secret: string | null; pending: string | null; pending_at: number; recovery_hash: string | null; last_step: number }
export type LoginReply = { status: number; body: Record<string, unknown> & { success: boolean } }

export const SESSION_MS = 12 * 3600_000
const WINDOW_MS = 15 * 60_000
const STEP_MS = 30_000
// One address gets five tries. The total also stops guesses spread over many addresses:
// ten codes per window leaves a stolen password about 0.3% a day against the code.
const LIMITS = { password: { ip: 5, all: 200 }, code: { ip: 5, all: 10 } }

const utf8 = new TextEncoder()
const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
const randomBase32 = (length: number) =>
  Array.from(crypto.getRandomValues(new Uint8Array(length)), byte => BASE32[byte & 31]).join('')
const encode = (value: Uint8Array) => btoa(String.fromCharCode(...value))
const decode = (value: string) => Uint8Array.from(atob(value), char => char.charCodeAt(0))
const digest = async (value: string) => new Uint8Array(await crypto.subtle.digest('SHA-256', utf8.encode(value)))
const failure = (status: number, message: string): LoginReply => ({ status, body: { success: false, message } })

/** Compares hashes, so the time taken says nothing about how much of the text matched. */
async function sameText(left: string, right: string): Promise<boolean> {
  const [a, b] = await Promise.all([digest(left), digest(right)])
  return a.reduce((difference, byte, index) => difference | (byte ^ b[index]), 0) === 0
}

async function hmac(hash: 'SHA-1' | 'SHA-256', key: Uint8Array, message: Uint8Array): Promise<Uint8Array> {
  const imported = await crypto.subtle.importKey('raw', key, { name: 'HMAC', hash }, false, ['sign'])
  return new Uint8Array(await crypto.subtle.sign('HMAC', imported, message))
}

export async function totp(secret: string, step: number): Promise<string> {
  let bits = 0, held = 0
  const key: number[] = []
  for (const char of secret) {
    held = (held << 5) | BASE32.indexOf(char)
    bits += 5
    if (bits >= 8) { bits -= 8; key.push((held >> bits) & 255); held &= (1 << bits) - 1 }
  }
  const counter = new Uint8Array(8)
  new DataView(counter.buffer).setBigUint64(0, BigInt(step))
  const mac = await hmac('SHA-1', Uint8Array.from(key), counter)
  const offset = mac[19] & 15
  return String((new DataView(mac.buffer).getUint32(offset) & 0x7fffffff) % 1_000_000).padStart(6, '0')
}

/** The time step the code belongs to, allowing one step of clock difference each way. */
async function matchingStep(secret: string, code: string, now: number): Promise<number | null> {
  const current = Math.floor(now / STEP_MS)
  let found: number | null = null
  for (const step of [current - 1, current, current + 1])
    if (await sameText(await totp(secret, step), code)) found = step
  return found
}

// The authenticator secret is unreadable from a copy of the database alone.
async function secretKey(env: LoginEnv): Promise<CryptoKey> {
  return crypto.subtle.importKey('raw', await digest(JSON.stringify(['login-mfa-v1', env.KB_APP_SECRET])), 'AES-GCM', false, ['encrypt', 'decrypt'])
}
async function seal(env: LoginEnv, value: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const sealed = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await secretKey(env), utf8.encode(value))
  return encode(iv) + '.' + encode(new Uint8Array(sealed))
}
async function unseal(env: LoginEnv, value: string): Promise<string> {
  const [iv, sealed] = value.split('.')
  return new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: decode(iv) }, await secretKey(env), decode(sealed)))
}

/** IPv6 users own a whole /64, so the first four groups count as one address. */
export function clientAddress(raw: string | null): string {
  const ip = (raw || 'unknown').toLowerCase()
  if (!ip.includes(':')) return ip
  const [head, tail] = ip.split('::')
  const groups = head ? head.split(':') : []
  if (tail !== undefined) {
    const rest = tail ? tail.split(':') : []
    while (groups.length + rest.length < 8) groups.push('0')
    groups.push(...rest)
  }
  return groups.slice(0, 4).map(group => group.replace(/^0+(?=.)/, '')).join(':') + '::/64'
}

/** Counts the try before it is checked, so parallel guesses cannot slip past the limit. */
async function claimTry(db: any, kind: keyof typeof LIMITS, address: string, now: number): Promise<(() => Promise<void>) | null> {
  const keys = [[kind + ':ip:' + address, LIMITS[kind].ip], [kind + ':all', LIMITS[kind].all]] as const
  for (const [key, limit] of keys) {
    const expired = now - WINDOW_MS
    const result = await db.prepare(`INSERT INTO login_attempts(key,started_at,tries) VALUES(?,?,1)
      ON CONFLICT(key) DO UPDATE SET
       tries=CASE WHEN started_at<=? THEN 1 ELSE tries+1 END,
       started_at=CASE WHEN started_at<=? THEN excluded.started_at ELSE started_at END
      WHERE started_at<=? OR tries<?`).bind(key, now, expired, expired, expired, limit).run()
    if (result.meta.changes !== 1) return null
  }
  return async () => {
    await db.prepare('UPDATE login_attempts SET tries=tries-1 WHERE key IN (?,?) AND tries>0').bind(keys[0][0], keys[1][0]).run()
  }
}
const blocked = () => failure(429, '로그인 시도가 너무 많습니다. 15분 뒤에 다시 시도해 주세요. 자동매매와 손절 감시는 계속됩니다.')

// Keyed with the password, so changing the password also ends every open session.
const sessionHash = async (env: LoginEnv, token: string) =>
  encode(await hmac('SHA-256', utf8.encode(env.DASHBOARD_API_KEY!), utf8.encode(token)))

async function openSession(env: LoginEnv, now: number): Promise<{ token: string; expires_at: string }> {
  const token = Array.from(crypto.getRandomValues(new Uint8Array(32)), byte => byte.toString(16).padStart(2, '0')).join('')
  await env.PAPER_DB.prepare('INSERT INTO login_sessions(token_hash,expires_at) VALUES(?,?)')
    .bind(await sessionHash(env, token), now + SESSION_MS).run()
  await env.PAPER_DB.prepare('DELETE FROM login_sessions WHERE expires_at<=?').bind(now).run()
  await env.PAPER_DB.prepare('DELETE FROM login_attempts WHERE started_at<=?').bind(now - WINDOW_MS).run()
  return { token, expires_at: new Date(now + SESSION_MS).toISOString() }
}

const bearer = (request: Request) => /^Bearer ([0-9a-f]{64})$/.exec(request.headers.get('Authorization') || '')?.[1]

/** Null when the request carries a live session; otherwise the reply to send. */
export async function refuseWithoutSession(request: Request, env: LoginEnv, now = Date.now()): Promise<LoginReply | null> {
  const token = bearer(request)
  if (!token || !env.DASHBOARD_API_KEY) return failure(401, '로그인이 필요합니다.')
  try {
    const row = await env.PAPER_DB.prepare('SELECT expires_at FROM login_sessions WHERE token_hash=?')
      .bind(await sessionHash(env, token)).first()
    return row && row.expires_at > now ? null : failure(401, '로그인이 만료되었습니다. 다시 로그인해 주세요.')
  } catch {
    // Not 401: a database hiccup must not sign the owner out.
    return failure(503, '로그인 상태를 확인하지 못했습니다. 잠시 뒤 다시 시도해 주세요.')
  }
}

export async function logout(request: Request, env: LoginEnv): Promise<LoginReply> {
  const token = bearer(request)
  try {
    if (token && env.DASHBOARD_API_KEY)
      await env.PAPER_DB.prepare('DELETE FROM login_sessions WHERE token_hash=?').bind(await sessionHash(env, token)).run()
    return { status: 200, body: { success: true } }
  } catch { return failure(503, '로그아웃을 서버에 기록하지 못했습니다.') }
}

async function startEnrollment(env: LoginEnv, now: number): Promise<LoginReply> {
  const secret = randomBase32(32)
  await env.PAPER_DB.prepare(`INSERT INTO login_mfa(id,pending,pending_at) VALUES(1,?,?)
    ON CONFLICT(id) DO UPDATE SET pending=excluded.pending,pending_at=excluded.pending_at`).bind(await seal(env, secret), now).run()
  const label = encodeURIComponent('KB AI TRADER')
  return { status: 200, body: { success: true, step: 'enroll', secret,
    otpauth: 'otpauth://totp/' + label + '?secret=' + secret + '&issuer=' + label } }
}

async function signIn(input: { password?: unknown; code?: unknown; recovery?: unknown }, env: LoginEnv, address: string, now: number): Promise<LoginReply> {
  const db = env.PAPER_DB
  const releasePassword = await claimTry(db, 'password', address, now)
  if (!releasePassword) return blocked()
  if (typeof input.password !== 'string' || !await sameText(input.password, env.DASHBOARD_API_KEY!))
    return failure(401, '비밀번호가 올바르지 않습니다.')
  await releasePassword()

  const mfa = await db.prepare('SELECT secret,pending,pending_at,recovery_hash,last_step FROM login_mfa WHERE id=1').first() as MfaRow | null
  const code = typeof input.code === 'string' ? input.code.replace(/\s/g, '') : ''
  const recovery = typeof input.recovery === 'string'
    ? input.recovery.toUpperCase().replace(/0/g, 'O').replace(/1/g, 'I').replace(/[^A-Z2-7]/g, '') : ''
  if (!code && !recovery) return mfa?.secret ? { status: 200, body: { success: true, step: 'code' } } : startEnrollment(env, now)

  const releaseCode = await claimTry(db, 'code', address, now)
  if (!releaseCode) return blocked()
  if (recovery) {
    if (!mfa?.recovery_hash || !await sameText(encode(await digest(recovery)), mfa.recovery_hash))
      return failure(401, '복구 코드가 올바르지 않습니다.')
    await releaseCode()
    // The old app and this recovery code keep working until a new app is confirmed.
    return startEnrollment(env, now)
  }
  if (!/^\d{6}$/.test(code)) return failure(401, '인증 코드는 숫자 6자리입니다.')

  // A pending secret exists only after a first sign-in or a correct recovery code.
  if (mfa?.pending && mfa.pending_at > now - WINDOW_MS) {
    const step = await matchingStep(await unseal(env, mfa.pending), code, now)
    if (step !== null) {
      const recoveryCode = randomBase32(20)
      const confirmed = await db.prepare(`UPDATE login_mfa SET secret=pending,pending=NULL,recovery_hash=?,last_step=?
        WHERE id=1 AND pending=?`).bind(encode(await digest(recoveryCode)), step, mfa.pending).run()
      if (confirmed.meta.changes !== 1) return failure(409, '등록이 다른 화면에서 다시 시작되었습니다. 처음부터 다시 로그인해 주세요.')
      await releaseCode()
      await db.prepare('DELETE FROM login_sessions').run()
      return { status: 200, body: { success: true, ...await openSession(env, now), recovery_code: recoveryCode.match(/.{5}/g)!.join('-') } }
    }
  }
  if (!mfa?.secret) return failure(401, mfa?.pending && mfa.pending_at <= now - WINDOW_MS
    ? '등록 시간이 지났습니다. 처음부터 다시 로그인해 주세요.' : '인증 코드가 올바르지 않습니다. 앱에 표시된 최신 코드를 입력해 주세요.')
  let secret: string
  try { secret = await unseal(env, mfa.secret) }
  catch { return failure(503, '저장된 인증 앱 정보를 읽지 못했습니다. 복구 코드로 다시 등록해 주세요.') }
  const step = await matchingStep(secret, code, now)
  if (step === null) return failure(401, '인증 코드가 올바르지 않습니다. 앱에 표시된 최신 코드를 입력해 주세요.')
  const used = await db.prepare('UPDATE login_mfa SET last_step=? WHERE id=1 AND secret=? AND last_step<?').bind(step, mfa.secret, step).run()
  if (used.meta.changes !== 1) return failure(401, '이미 사용한 코드입니다. 다음 코드가 나오면 입력해 주세요.')
  await releaseCode()
  return { status: 200, body: { success: true, ...await openSession(env, now) } }
}

export async function login(request: Request, env: LoginEnv, now = Date.now()): Promise<LoginReply> {
  if (!env.DASHBOARD_API_KEY) return failure(503, 'DASHBOARD_API_KEY Secret이 설정되지 않았습니다.')
  let input: unknown
  try { input = await request.json() } catch { input = null }
  // The deploy script relies on 400 here, before the database is touched.
  if (!input || typeof input !== 'object') return failure(400, '요청 형식이 올바르지 않습니다.')
  if (!env.PAPER_DB || !env.KB_APP_SECRET) return failure(503, '로그인에 필요한 서버 설정이 없습니다.')
  try { return await signIn(input, env, clientAddress(request.headers.get('CF-Connecting-IP')), now) }
  catch { return failure(503, '로그인을 처리하지 못했습니다. 잠시 뒤 다시 시도해 주세요.') }
}
