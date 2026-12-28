/// <reference types="vite/client" />

/** Set by the production deploy script: the last merged PR number, its commit, and the build time. */
export function buildLabel(version?: string, time?: string): string {
  const at = time ? new Date(time) : null
  const when = at && Number.isFinite(at.getTime())
    ? at.toLocaleString('ko-KR', { timeZone: 'Asia/Seoul', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false }) : ''
  return version || when ? '버전 ' + [version || '확인 불가', when && when + ' 빌드'].filter(Boolean).join(' · ') : '개발용 화면'
}

export const BUILD_LABEL = buildLabel(import.meta.env.VITE_BUILD_VERSION, import.meta.env.VITE_BUILD_TIME)
