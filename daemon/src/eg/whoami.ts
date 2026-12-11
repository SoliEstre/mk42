// 자기 보드 루프백 탐침 — GET http://127.0.0.1:<port>/api/whoami(+ /api/access 한 번). 쿠키 없음·1.5초·4 KiB.
// eg.status {probe:true}에서만 불려요(타이머 없음). 30초 TTL, 실패는 60초 쉬어요. operator(운영자 이름)는 버려요.
// 응답이 있어도 «그 보드»라는 증명은 아니에요(whoami엔 보드 정체가 없어요) — «선언된 포트가 응답함»까지만.
import { request } from 'node:http';
import type { EgBoardLive } from '@mark42/protocol';

export type HttpGet = (port: number, path: string, timeoutMs: number) => Promise<{ status: number; body: string } | 'refused' | 'timeout' | 'error'>;

const BODY_MAX = 4096;

/** 기본 GET(127.0.0.1만) */
export const loopbackGet: HttpGet = (port, path, timeoutMs) =>
  new Promise((resolve) => {
    let done = false;
    const finish = (v: Awaited<ReturnType<HttpGet>>) => {
      if (done) return;
      done = true;
      resolve(v);
    };
    const req = request({ host: '127.0.0.1', port, path, method: 'GET', headers: { accept: 'application/json' }, timeout: timeoutMs }, (res) => {
      const chunks: Buffer[] = [];
      let size = 0;
      res.on('data', (c: Buffer) => {
        size += c.length;
        if (size > BODY_MAX) {
          res.destroy();
          finish('error');
          return;
        }
        chunks.push(c);
      });
      res.on('end', () => finish({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
      res.on('error', () => finish('error'));
    });
    req.on('timeout', () => {
      req.destroy();
      finish('timeout');
    });
    req.on('error', (e: NodeJS.ErrnoException) => finish(e.code === 'ECONNREFUSED' ? 'refused' : 'error'));
    req.end();
    const t = setTimeout(() => {
      req.destroy();
      finish('timeout');
    }, timeoutMs + 100);
    t.unref?.();
  });

/** whoami 응답 모양 검사 — loginRequired 불리언이 없으면 «다른 서비스» */
export function parseWhoami(body: string): { recognized: boolean; loginRequired: boolean | null; operatorCount: number | null } {
  try {
    const j = JSON.parse(body) as Record<string, unknown>;
    if (!j || typeof j !== 'object' || typeof j.loginRequired !== 'boolean') return { recognized: false, loginRequired: null, operatorCount: null };
    const oc = typeof j.operatorCount === 'number' && Number.isInteger(j.operatorCount) && j.operatorCount >= 0 ? j.operatorCount : null;
    return { recognized: true, loginRequired: j.loginRequired, operatorCount: oc };
  } catch {
    return { recognized: false, loginRequired: null, operatorCount: null };
  }
}

export interface WhoamiProber {
  /** 30초 TTL(실패는 60초) — force가 아니면 캐시 */
  probe(port: number): Promise<EgBoardLive>;
  /** 마지막 결과(재지 않음) — TTL이 지났으면 undefined(오래된 결과를 지금 것처럼 내보내지 않아요) */
  cached(port: number): EgBoardLive | undefined;
}

export function createWhoamiProber(o: { get?: HttpGet; now?: () => number; timeoutMs?: number; ttlMs?: number; failTtlMs?: number } = {}): WhoamiProber {
  const get = o.get ?? loopbackGet;
  const now = o.now ?? Date.now;
  const timeoutMs = o.timeoutMs ?? 1500;
  const cache = new Map<number, { at: number; ttl: number; live: EgBoardLive }>();
  const inflight = new Map<number, Promise<EgBoardLive>>();
  const run = async (port: number): Promise<EgBoardLive> => {
    const checkedAt = new Date(now()).toISOString();
    const [who, access] = await Promise.all([get(port, '/api/whoami', timeoutMs), get(port, '/api/access', timeoutMs)]);
    let live: EgBoardLive;
    if (typeof who === 'string') {
      live = { reachable: who === 'refused' ? false : null, recognized: null, loginRequired: null, operatorCount: null, exposed: null, checkedAt };
    } else if (who.status !== 200) {
      live = { reachable: true, recognized: false, loginRequired: null, operatorCount: null, exposed: null, checkedAt };
    } else {
      const w = parseWhoami(who.body);
      let exposed: boolean | null = null;
      if (typeof access !== 'string' && access.status === 200) {
        try {
          const a = JSON.parse(access.body) as Record<string, unknown>;
          if (typeof a.exposed === 'boolean') exposed = a.exposed;
        } catch {
          // 모름
        }
      }
      live = { reachable: true, recognized: w.recognized, loginRequired: w.loginRequired, operatorCount: w.operatorCount, exposed: w.recognized ? exposed : null, checkedAt };
    }
    const ok = live.reachable === true && live.recognized === true;
    cache.set(port, { at: now(), ttl: ok ? (o.ttlMs ?? 30_000) : (o.failTtlMs ?? 60_000), live });
    return live;
  };
  return {
    probe(port) {
      const c = cache.get(port);
      if (c && now() - c.at < c.ttl) return Promise.resolve(c.live);
      const f = inflight.get(port);
      if (f) return f;
      const p = run(port).finally(() => inflight.delete(port));
      inflight.set(port, p);
      return p;
    },
    cached(port) {
      const c = cache.get(port);
      if (!c) return undefined;
      if (now() - c.at >= c.ttl) {
        cache.delete(port);
        return undefined;
      }
      return c.live;
    },
  };
}
