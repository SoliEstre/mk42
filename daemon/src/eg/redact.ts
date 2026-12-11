// EG 문자열 위생 — IPC로 나가는 모든 문자열은 여기를 지나요(키 모양 가림·제어 문자 제거·길이 상한).
// 키 모양 정규식은 pre-send-probe.cjs redactSecrets와 같아요(값 대신 <redacted>).

const KEY_RE = /\b((?:ck|lk|pk|uk|sk)-)([A-Za-z0-9_-]{6,})\b/g;
const QUERY_SECRET_RE = /([?&](?:key|token|password|secret|access_token)=)[^&\s#]*/gi;

export function redact(s: string): string {
  return s.replace(KEY_RE, '$1<redacted>').replace(QUERY_SECRET_RE, '$1<redacted>');
}

/** 키 모양·질의 비밀이 들어 있는지(board.json 불신 판정 — 경계·16자 이상이라 'desk-1' 같은 말은 안 걸려요) */
export function looksSecret(s: string): boolean {
  return /(?<![A-Za-z0-9])(?:ck|lk|pk|uk|sk)-[A-Za-z0-9]{16,}/.test(s) || /[?&](?:key|token)=/i.test(s) || /password/i.test(s);
}

/** 문자열만, 제어 문자 빼고, 가리고, 다듬고, max자. 빈 값이면 null */
export function safeText(v: unknown, max = 120): string | null {
  if (typeof v !== 'string') return null;
  const s = redact(v.replace(/[\x00-\x1f\x7f]+/g, ' ')).trim();
  if (!s) return null;
  return s.length > max ? s.slice(0, max) : s;
}

/** agentId·이름처럼 공백 없는 짧은 토큰 */
export function safeToken(v: unknown, max = 128): string | null {
  const s = safeText(v, max);
  return s && /^\S+$/.test(s) ? s : null;
}

/** URL·host:port → scheme://host[:port] 만(ws→http, wss→https). 경로·질의·userinfo는 버려요 */
export function originOf(input: unknown): string | null {
  if (typeof input !== 'string' || !input.trim()) return null;
  let s = input.trim();
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = `http://${s}`;
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    return null;
  }
  const proto = u.protocol === 'ws:' ? 'http:' : u.protocol === 'wss:' ? 'https:' : u.protocol;
  if (proto !== 'http:' && proto !== 'https:') return null;
  if (!u.hostname) return null;
  return `${proto}//${u.host}`;
}

/** 이미 origin 모양인지(board.json v1 origin 정규식) */
export function isOrigin(v: unknown): v is string {
  return typeof v === 'string' && /^https?:\/\/[^\s/?#@\\]+$/.test(v) && originOf(v) !== null;
}

export function hostPortOf(origin: string | null): { host: string; port: number | null } | null {
  if (!origin) return null;
  try {
    const u = new URL(origin);
    const port = u.port ? Number(u.port) : u.protocol === 'https:' ? 443 : 80;
    return { host: u.hostname, port: Number.isInteger(port) ? port : null };
  } catch {
    return null;
  }
}

export function isLoopbackHost(host: string): boolean {
  const h = host.toLowerCase().replace(/^\[|\]$/g, '');
  return h === 'localhost' || h === '::1' || /^127\./.test(h) || h === '0.0.0.0';
}

/** ms 숫자·ISO 문자열 → ISO(모르면 null) */
export function isoOf(v: unknown): string | null {
  if (typeof v === 'number' && Number.isFinite(v) && v > 0) {
    const ms = v < 1e12 ? v * 1000 : v; // 초 단위도 받아요
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  if (typeof v === 'string' && v.length <= 40) {
    const t = Date.parse(v);
    return Number.isNaN(t) ? null : new Date(t).toISOString();
  }
  return null;
}
