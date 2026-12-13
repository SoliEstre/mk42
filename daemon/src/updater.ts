// Mk42 자체 업데이트 (계약 C4, 2026-11-05). 설치 기록(<home>\install.json)의 update{channel,url,publicKey(,publicKeys)}가 다 있을 때만 켜져요.
// 시작 2분 뒤 한 번, 그 뒤 6시간마다, 그리고 창·통합 창의 «업데이트 확인»(update.check) 때:
//   <url>/<channel>/latest.json + latest.json.sig 받기 → **설치된 패키지의 공개 키 집합**(서버 것 아님) 중 하나로 Ed25519 서명 확인 → 필드 엄격 확인
//   (expires가 지났으면 거절, halted면 받지 않고 받아 둔 것도 지워요, minVersion보다 낮으면 status.required)
//   → 설치된 판보다 높으면 <home>\updates\<file>.partial로 받기(진행 알림) → 크기·sha256 확인 → 이름 바꾸기, updates\의 다른 파일은 지워요.
//   → settings.update.autoDownload가 false면 받지 않고 available로 기다려요(update.download = 서명을 다시 확인하고 받기). 기본 켬(D55).
//   → ready(창 하나가 «지금 설치할까요?»를 물어요). settings.update.autoInstall이면 묻지 않고 바로 설치해요.
// 아키텍처(2026-12-13, ARM64 시험판): 맨 위 file·size·sha256은 늘 win32-x64예요. `files`(같은 서명 안 — [{os,arch,version,file,size,sha256,preview?}])에서
// 이 데몬의 process.arch(= 패키지에 든 node.exe 아키텍처)에 맞는 것을 골라요 — x64는 맨 위(x64 항목은 맨 위와 같아야 해요), arm64는 arm64 항목.
// arm64 설치본은 arm64 항목이 없으면 x64 판을 대신 깔지 않아요(에뮬레이션으로 돌긴 해도 다른 제품 빌드예요 — 사용자가 고른 ARM64 시험판을 말없이
// x64로 바꾸지 않게): 업데이트 없이 idle + status.noBuildFor = 'win32-arm64'(창·통합 창 «이 PC용 판 없음»), 받아 둔 것도 지워요.
// 설치 = 받은 설치 마법사를 sha256을 다시 맞춘 뒤 떨어진 프로세스로 `/SILENT /SUPPRESSMSGBOXES /NORESTART`. 마법사의 설치 엔진이
// `$/shutdown`으로 이 데몬을 끄고 새 판을 띄워요(Mk42 창·통합 창은 닫지 않아요 — 엔진의 기존 동작).
// 자격 증명: <home>\update.secret("user:password", 내부 채널만) → HTTP Basic. 로그·오류·알림에 내용을 쓰지 않고, 설정한 https 주소의 origin에만
// 보내요(리디렉션은 따라가지 않아요 — 다른 곳으로 Authorization이 새지 않게). https가 아닌 주소는 거절해요(시험만 loopback http 허용).
import { spawn } from 'node:child_process';
import { createHash, createPublicKey, verify, type KeyObject } from 'node:crypto';
import { createReadStream, promises as fsp } from 'node:fs';
import { join } from 'node:path';
import type { Mk42UpdateAuto, Mk42UpdateInstallResult, Mk42UpdateStatus } from '@mark42/protocol';
import { defaultMark42Home, samePath } from '@mark42/protocol/paths';
import { compareVersions } from './extensions.ts';
import { atomicWriteFile, errCode, renameWithRetry } from './fsutil.ts';
import { osUiLanguage, osUiLanguageSync, type UiLanguage } from './i18n.ts';
import { errMsg, type Logger } from './log.ts';
import { HASHLIST_PUBLIC_KEYS } from './trustKeys.ts';

export const INSTALL_RECORD_FILE = 'install.json';
export const UPDATE_SECRET_FILE = 'update.secret';
export const UPDATES_DIR = 'updates';
export const LATEST_FILE = 'latest.json';
export const LATEST_SIG_FILE = 'latest.json.sig';
/**
 * 자동 설치를 시도한 판의 기록(<home>\updates\auto-install.json {version, sha256, at}). 설치 엔진이 데몬을 끈 뒤 실패하면 새로 뜬 데몬이
 * 같은 판·같은 파일을 찾아 2분마다 다시 자동 설치하는 고리에 빠져요 — 시작할 때 이 판이 아직 설치된 판보다 높으면 그 판(과 그보다 낮은 판)은
 * 자동 설치하지 않아요(ready로 두고 «설치»는 사용자가). 더 높은 판은 다시 자동 설치해요.
 */
export const AUTO_INSTALL_MARKER = 'auto-install.json';
/** 서버가 알리는 설치 파일 이름 — 경로 조각이 못 들어오게. 맨 위(x64)는 접미사 없이, files의 arm64는 `-arm64` */
export const SETUP_FILE_PATTERN = /^Mk42-Setup-[0-9.]+\.exe$/;
/** files 항목의 설치 파일 이름 — 1: 판, 2: arm64(없으면 x64) */
const ARCH_SETUP_FILE_PATTERN = /^Mk42-Setup-(\d+\.\d+\.\d+)(?:-(arm64))?\.exe$/;
/** files에서 아는 아키텍처(그 밖의 os·arch 항목은 앞으로를 위해 건너뛰어요) */
export const UPDATE_ARCHES: readonly string[] = ['x64', 'arm64'];
const MAX_FILES = 8;
/** Inno Setup 조용한 설치 — 지난 설치의 작업 선택(로그온 자동 실행)은 Inno가 이어받아요 */
export const INSTALLER_ARGS: readonly string[] = ['/SILENT', '/SUPPRESSMSGBOXES', '/NORESTART'];

const DEFAULT_FIRST_DELAY_MS = 2 * 60_000;
const DEFAULT_INTERVAL_MS = 6 * 60 * 60_000;
const MANIFEST_TIMEOUT_MS = 30_000;
/** 받기: 이만큼 아무 바이트도 안 오면 끊어요(전체 시간은 재지 않아요 — 300MB가 느린 회선에서도 끝나게) */
const DOWNLOAD_IDLE_MS = 60_000;
const MAX_MANIFEST_BYTES = 64 * 1024;
const MAX_SIG_BYTES = 1024;
const MAX_NOTES_CHARS = 4000;
const PROGRESS_EVERY_MS = 500;
const DEFAULT_SIZE_LIMITS = { min: 1024 * 1024, max: 2 * 1024 * 1024 * 1024 };
/** 설치 기록 publicKeys 최대 개수(주 키 + 예비 키) */
const MAX_PUBLIC_KEYS = 4;
const MAX_PEM_CHARS = 4096;
const EXPIRES_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;

/** 설치 기록의 업데이트 자리(검사를 마친 것) */
export interface UpdateConfig {
  channel: string;
  /** 채널 폴더들의 바탕 주소 — 늘 `/`로 끝나요 */
  url: string;
  /** 주 키 SPKI PEM(Ed25519) — publicKeys를 모르는 옛 데몬이 읽는 자리 */
  publicKey: string;
  /** 믿는 키 전부(주 키가 맨 앞, 중복 없음, publicKey를 늘 담아요). 옛 기록처럼 없으면 [publicKey] */
  publicKeys: string[];
}

/** latest.json files 항목(win32·아는 아키텍처만 — 검사를 마친 것) */
export interface LatestFileEntry {
  os: 'win32';
  arch: string;
  /** 파일 이름의 판(아키텍처마다 따로 빌드해 판이 다를 수 있어요) */
  version: string;
  file: string;
  size: number;
  sha256: string;
  /** 시험판(장치 시험 없이 낸 아키텍처 — arm64) */
  preview?: boolean;
}

export interface LatestManifest {
  schema: 1;
  product: 'mk42';
  channel: string;
  version: string;
  appVersion?: string;
  publishedAt?: string;
  file: string;
  size: number;
  sha256: string;
  notes?: { ko?: string; en?: string };
  /** 이 시각(ISO UTC)이 지나면 받지 않아요 — 서버가 옛 목록을 계속 내주는 것을 막아요 */
  expires?: string;
  /** 이보다 낮은 판은 꼭 올려야 해요(status.required — 받기·설치 동의는 그대로) */
  minVersion?: string;
  /** 배포를 멈췄어요 — 받지 않고, 받아 둔 것도 지워요 */
  halted?: boolean;
  /** 아키텍처별 설치 파일(parseLatestManifest만 채워요 — selectBuildFor가 이 PC 것을 골라 맨 위로 올려요) */
  files?: LatestFileEntry[];
  /** 고른 판이 시험판(selectBuildFor가 채워요) */
  preview?: boolean;
}

const CHANNEL_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;
const PACKAGE_VERSION_PATTERN = /^\d+\.\d+\.\d+$/;

function isLoopbackHost(host: string): boolean {
  return host === '127.0.0.1' || host === 'localhost' || host === '[::1]';
}

/** 해시 목록 키의 SPKI DER(처음 쓸 때 한 번 만들어요 — 읽을 수 없는 키는 빼요) */
let hashListDers: Buffer[] | undefined;
function defaultHashListDers(): Buffer[] {
  hashListDers ??= dersOf(HASHLIST_PUBLIC_KEYS);
  return hashListDers;
}
function dersOf(pems: readonly string[]): Buffer[] {
  const out: Buffer[] = [];
  for (const p of pems) {
    try {
      out.push(publicKeyOf(p).export({ type: 'spki', format: 'der' }));
    } catch {
      // 읽을 수 없는 키는 겹칠 일도 없어요
    }
  }
  return out;
}

/**
 * install.json `update`(또는 패키지 update.json) 검사 — 채널 이름, https 주소(사용자 정보·쿼리·조각 없음), Ed25519 공개 키.
 * 설치 엔진(setup/main.ts)도 같은 검사를 써요. 실패하면 이유 문자열.
 * 공식 해시 목록 키(trustKeys.ts)는 업데이트 키로 받지 않아요 — 빌드 때도 막지만, 손으로 고친·잘못 만든 기록이 해시 목록 키로 앱 업데이트를
 * 믿게 되지 않게 여기서 한 번 더(hashListKeys는 시험에서 바꿔요).
 */
export function parseUpdateConfig(
  raw: unknown,
  opts: { allowLoopbackHttp?: boolean; hashListKeys?: readonly string[] } = {},
): UpdateConfig | { error: string } {
  if (typeof raw !== 'object' || raw === null) return { error: 'no update settings' };
  const r = raw as Record<string, unknown>;
  if (r.channel == null && r.url == null && r.publicKey == null && r.publicKeys == null) return { error: 'no update channel' };
  if (typeof r.channel !== 'string' || !CHANNEL_PATTERN.test(r.channel)) return { error: 'bad update channel' };
  if (typeof r.url !== 'string' || r.url.length > 512) return { error: 'bad update url' };
  let u: URL;
  try {
    u = new URL(r.url);
  } catch {
    return { error: 'bad update url' };
  }
  const httpOk = opts.allowLoopbackHttp === true && u.protocol === 'http:' && isLoopbackHost(u.hostname);
  if (u.protocol !== 'https:' && !httpOk) return { error: 'update url must be https' };
  if (u.username || u.password || u.search || u.hash) return { error: 'update url must not carry credentials, a query or a fragment' };
  if (!u.pathname.endsWith('/')) u.pathname += '/';
  if (typeof r.publicKey !== 'string' || r.publicKey.length > MAX_PEM_CHARS) return { error: 'bad update public key' };
  let primaryDer: Buffer;
  try {
    const k = publicKeyOf(r.publicKey);
    if (k.asymmetricKeyType !== 'ed25519') return { error: 'update public key is not Ed25519' };
    primaryDer = k.export({ type: 'spki', format: 'der' });
  } catch {
    return { error: 'bad update public key' };
  }
  const forbidden = opts.hashListKeys ? dersOf(opts.hashListKeys) : defaultHashListDers();
  const isHashListKey = (der: Buffer) => forbidden.some((d) => d.equals(der));
  if (isHashListKey(primaryDer)) return { error: 'the hash-list key is not an update key' };
  // 믿는 키 집합 — 주 키를 맨 앞에, DER로 중복을 빼요. 없으면(옛 기록) 주 키 하나
  const publicKeys = [r.publicKey];
  if (r.publicKeys != null) {
    if (!Array.isArray(r.publicKeys) || r.publicKeys.length < 1 || r.publicKeys.length > MAX_PUBLIC_KEYS) return { error: 'bad update public keys' };
    const ders = [primaryDer];
    let hasPrimary = false;
    for (const p of r.publicKeys as unknown[]) {
      if (typeof p !== 'string' || p.length > MAX_PEM_CHARS) return { error: 'bad update public keys' };
      let der: Buffer;
      try {
        const k = publicKeyOf(p);
        if (k.asymmetricKeyType !== 'ed25519') return { error: 'bad update public keys' };
        der = k.export({ type: 'spki', format: 'der' });
      } catch {
        return { error: 'bad update public keys' };
      }
      if (isHashListKey(der)) return { error: 'the hash-list key is not an update key' };
      if (der.equals(primaryDer)) {
        hasPrimary = true;
        continue;
      }
      if (ders.some((d) => d.equals(der))) continue;
      ders.push(der);
      publicKeys.push(p);
    }
    if (!hasPrimary) return { error: 'update publicKey is not in publicKeys' };
  }
  return { channel: r.channel, url: u.href, publicKey: r.publicKey, publicKeys };
}

function publicKeyOf(pem: string): KeyObject {
  return createPublicKey({ key: pem, format: 'pem' });
}

/** base64 서명(공백·줄바꿈 허용)을 맞추는 첫 키의 번호(0 = 주 키). 어느 키로도 안 맞으면 -1 */
export function manifestSignatureKeyIndex(bytes: Uint8Array, sigText: string, keys: readonly string[]): number {
  const t = sigText.trim();
  if (!/^[A-Za-z0-9+/=\s]+$/.test(t)) return -1;
  const sig = Buffer.from(t.replace(/\s+/g, ''), 'base64');
  if (sig.length !== 64) return -1;
  for (let i = 0; i < keys.length; i++) {
    try {
      if (verify(null, bytes, publicKeyOf(keys[i]!), sig)) return i;
    } catch {
      // 읽을 수 없는 키는 건너뛰어요
    }
  }
  return -1;
}

/** base64 서명이 이 바이트의 Ed25519 서명인지(키 하나 또는 키 집합 중 하나) */
export function verifyManifestSignature(bytes: Uint8Array, sigText: string, key: string | readonly string[]): boolean {
  return manifestSignatureKeyIndex(bytes, sigText, typeof key === 'string' ? [key] : key) >= 0;
}

/**
 * 서명을 맞춘 latest.json 바이트 → 필드 엄격 확인(모르는 필드는 무시). expires가 now 이전이면 throw.
 * 맨 위 file·size·sha256은 늘 win32-x64 설치 파일이에요. `files`(아키텍처별)는 win32·아는 아키텍처 항목을 엄격히 확인해요(x64 항목은 맨 위와 같아야 하고,
 * 같은 아키텍처가 두 번이면 거절). 다른 os·arch 항목은 건너뛰어요. 이 PC 것을 고르는 건 selectBuildFor.
 * publicKeys는 이 목록에서 절대 읽지 않아요(서버가 내준 키를 신뢰 기준으로 삼지 않게 — 키 교체는 설치 파일의 update.json으로만).
 */
export function parseLatestManifest(
  bytes: Uint8Array,
  channel: string,
  limits: { min: number; max: number } = DEFAULT_SIZE_LIMITS,
  now: number = Date.now(),
): LatestManifest {
  const fail = (m: string): never => {
    throw new Error(`invalid ${LATEST_FILE}: ${m}`);
  };
  let raw: unknown;
  try {
    raw = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    return fail('not UTF-8 JSON');
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return fail('not an object');
  const m = raw as Record<string, unknown>;
  if (m.schema !== 1) fail(`unsupported schema ${String(m.schema)}`);
  if (m.product !== 'mk42') fail('product is not mk42');
  if (m.channel !== channel) fail(`channel is ${String(m.channel)}, not ${channel}`);
  if (typeof m.version !== 'string' || !PACKAGE_VERSION_PATTERN.test(m.version)) fail('bad version');
  if (typeof m.file !== 'string' || !SETUP_FILE_PATTERN.test(m.file)) fail('bad file name');
  if (typeof m.size !== 'number' || !Number.isSafeInteger(m.size) || m.size < limits.min || m.size > limits.max) fail('bad size');
  if (typeof m.sha256 !== 'string' || !/^[0-9a-fA-F]{64}$/.test(m.sha256)) fail('bad sha256');
  if (m.appVersion !== undefined && (typeof m.appVersion !== 'string' || m.appVersion.length > 100)) fail('bad appVersion');
  if (m.publishedAt !== undefined && (typeof m.publishedAt !== 'string' || m.publishedAt.length > 40)) fail('bad publishedAt');
  if (m.expires !== undefined) {
    if (typeof m.expires !== 'string' || m.expires.length > 40 || !EXPIRES_PATTERN.test(m.expires) || !Number.isFinite(Date.parse(m.expires))) fail('bad expires');
    if (Date.parse(m.expires as string) <= now) throw new Error(`${LATEST_FILE} expired at ${m.expires as string} — the server may be serving an old list`);
  }
  if (m.minVersion !== undefined && (typeof m.minVersion !== 'string' || !PACKAGE_VERSION_PATTERN.test(m.minVersion))) fail('bad minVersion');
  if (m.halted !== undefined && typeof m.halted !== 'boolean') fail('bad halted');
  let files: LatestFileEntry[] | undefined;
  if (m.files !== undefined) {
    if (!Array.isArray(m.files) || m.files.length < 1 || m.files.length > MAX_FILES) fail('bad files');
    files = [];
    for (const raw of m.files as unknown[]) {
      if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) fail('bad files entry');
      const e = raw as Record<string, unknown>;
      // 앞으로 올 다른 OS·아키텍처 항목은 건너뛰어요(이 데몬은 쓰지 않아요)
      if (e.os !== 'win32' || typeof e.arch !== 'string' || !UPDATE_ARCHES.includes(e.arch)) continue;
      const arch = e.arch;
      if (files.some((f) => f.arch === arch)) fail(`two ${arch} files`);
      const fm = typeof e.file === 'string' ? ARCH_SETUP_FILE_PATTERN.exec(e.file) : null;
      if (!fm || (fm[2] ?? 'x64') !== arch) fail(`bad ${arch} file name`);
      const version = fm![1]!;
      if (e.version !== undefined && e.version !== version) fail(`bad ${arch} version`);
      if (typeof e.size !== 'number' || !Number.isSafeInteger(e.size) || e.size < limits.min || e.size > limits.max) fail(`bad ${arch} size`);
      if (typeof e.sha256 !== 'string' || !/^[0-9a-fA-F]{64}$/.test(e.sha256)) fail(`bad ${arch} sha256`);
      if (e.preview !== undefined && typeof e.preview !== 'boolean') fail(`bad ${arch} preview`);
      const entry: LatestFileEntry = {
        os: 'win32',
        arch,
        version,
        file: e.file as string,
        size: e.size as number,
        sha256: (e.sha256 as string).toLowerCase(),
        ...(e.preview === true ? { preview: true } : {}),
      };
      // x64 항목은 맨 위와 같아야 해요(옛 클라이언트와 새 클라이언트가 다른 파일을 받지 않게)
      if (arch === 'x64' && (entry.file !== m.file || entry.size !== m.size || entry.sha256 !== (m.sha256 as string).toLowerCase())) fail('the x64 file differs from the top-level file');
      files.push(entry);
    }
  }
  let notes: LatestManifest['notes'];
  if (m.notes !== undefined) {
    if (typeof m.notes !== 'object' || m.notes === null || Array.isArray(m.notes)) fail('bad notes');
    const n = m.notes as Record<string, unknown>;
    notes = {};
    for (const k of ['ko', 'en'] as const) {
      if (n[k] === undefined) continue;
      if (typeof n[k] !== 'string') fail(`bad notes.${k}`);
      notes[k] = (n[k] as string).slice(0, MAX_NOTES_CHARS);
    }
  }
  return {
    schema: 1,
    product: 'mk42',
    channel,
    version: m.version as string,
    ...(m.appVersion !== undefined ? { appVersion: m.appVersion as string } : {}),
    ...(m.publishedAt !== undefined ? { publishedAt: m.publishedAt as string } : {}),
    file: m.file as string,
    size: m.size as number,
    sha256: (m.sha256 as string).toLowerCase(),
    ...(notes ? { notes } : {}),
    ...(m.expires !== undefined ? { expires: m.expires as string } : {}),
    ...(m.minVersion !== undefined ? { minVersion: m.minVersion as string } : {}),
    ...(m.halted !== undefined ? { halted: m.halted as boolean } : {}),
    ...(files ? { files } : {}),
  };
}

/**
 * 이 PC 아키텍처의 판 — 맨 위 version·file·size·sha256을 그 판으로 바꾼 목록(files는 빼요). 없으면 undefined(업데이트 없음).
 * x64 = 맨 위(옛 목록도 그대로), arm64 = arm64 항목만(x64 판으로 대신하지 않아요). 그 밖의 아키텍처(ia32 등)는 판이 없어요.
 */
export function selectBuildFor(m: LatestManifest, arch: string): LatestManifest | undefined {
  const { files, preview: _preview, ...base } = m;
  if (arch === 'x64') return base;
  const e = files?.find((f) => f.arch === arch);
  if (!e) return undefined;
  // appVersion은 맨 위(x64) 판의 것이라 빼요
  const { appVersion: _app, ...rest } = base;
  return { ...rest, version: e.version, file: e.file, size: e.size, sha256: e.sha256, ...(e.preview === true ? { preview: true } : {}) };
}

/** update.secret 내용 → Basic 헤더 값. 형식이 틀리면 undefined(내용은 어디에도 쓰지 않아요) */
export function basicAuthHeader(secret: string): string | undefined {
  const t = (secret.charCodeAt(0) === 0xfeff ? secret.slice(1) : secret).trim();
  if (t.length > 512 || !/^[^:\r\n]+:[^\r\n]+$/.test(t)) return undefined;
  return `Basic ${Buffer.from(t, 'utf8').toString('base64')}`;
}

async function sha256File(file: string): Promise<string> {
  const h = createHash('sha256');
  for await (const chunk of createReadStream(file, { highWaterMark: 1 << 20 })) h.update(chunk as Buffer);
  return h.digest('hex');
}

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export interface Timers {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

const realTimers: Timers = {
  setTimeout: (fn, ms) => {
    const t = setTimeout(fn, ms);
    t.unref?.();
    return t;
  },
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

export interface SpawnedInstaller {
  /** 설치기가 끝났을 때(데몬이 아직 살아 있으면 — 엔진이 실패했거나 사용자가 취소) */
  onExit(cb: (code: number | null) => void): void;
}

export interface Mk42UpdaterOptions {
  home: string;
  log?: Logger;
  fetch?: FetchLike;
  now?: () => number;
  timers?: Timers;
  /** settings.update.autoInstall — 읽을 때마다 */
  autoInstall?: () => boolean;
  /** settings.update.autoDownload — 읽을 때마다. 없으면 켬 */
  autoDownload?: () => boolean;
  /** 설치기 띄우기(시험에서 바꿔 끼워요). 기본: 떨어진 프로세스, 창 보임 */
  spawnInstaller?: (exe: string, args: string[]) => Promise<SpawnedInstaller>;
  onChange?: (s: Mk42UpdateStatus) => void;
  /** 알림 문구 언어(기본: Windows 표시 언어) */
  lang?: () => UiLanguage;
  /** 시험 전용: http://127.0.0.1·localhost 주소 허용 */
  allowLoopbackHttp?: boolean;
  sizeLimits?: { min: number; max: number };
  /**
   * 서명이 맞지 않을 때 짝을 한 번 더 받기 전 기다림(기본 2초) — 서버가 .sig와 latest.json을 차례로 바꿔 끼우는 사이에 받으면
   * 새 서명과 옛 목록이 짝이 될 수 있어요(다시 서명이 잦아져서). 두 번째도 맞지 않으면 그때 거절해요
   */
  sigRetryMs?: number;
  /** 이 설치본의 아키텍처(기본 process.arch — 패키지에 든 node.exe). 시험에서 바꿔요 */
  arch?: string;
  firstDelayMs?: number;
  intervalMs?: number;
  downloadIdleMs?: number;
}

interface ReadyUpdate {
  manifest: LatestManifest;
  file: string;
}

/** 기본 설치기 띄우기 — 떨어진 프로세스(데몬이 꺼져도 계속), 창은 보여요(Inno 진행 창) */
export async function spawnDetachedInstaller(exe: string, args: string[]): Promise<SpawnedInstaller> {
  const child = spawn(exe, args, { detached: true, stdio: 'ignore', windowsHide: false });
  await new Promise<void>((resolve, reject) => {
    child.once('spawn', () => resolve());
    child.once('error', reject);
  });
  child.unref();
  return { onExit: (cb) => void child.once('exit', (code) => cb(code)) };
}

export class Mk42Updater {
  #opts: Mk42UpdaterOptions;
  #log: Logger | undefined;
  #fetch: FetchLike;
  #timers: Timers;
  #now: () => number;
  #status: Mk42UpdateStatus = { state: 'disabled', current: 'unknown' };
  #ready: ReadyUpdate | undefined;
  #checking: Promise<Mk42UpdateStatus> | undefined;
  #downloading: Promise<void> | undefined;
  #installing = false;
  /** 지금 도는 확인이 ready에서 시작했는지 — 그 동안에도 받아 둔 판은 설치할 수 있어요 */
  #checkFromReady = false;
  /** 지난 실행에서 자동 설치가 끝나지 않은 판(시작할 때 auto-install.json에서) */
  #failedAuto: { version: string; sha256?: string } | undefined;
  /** 받기가 끝난 뒤 자동 설치를 미룬 판의 sha256(받는 동안 서버를 다시 확인하지 못했어요) — 다음 확인이 같은 판을 다시 확인하면 그때 설치해요 */
  #autoDeferred: string | undefined;
  /** 받기가 끝나면 곧 한 번 더 확인해요(받는 동안 배포가 멈췄거나 바뀌었어요) */
  #recheckAfterDownload = false;
  #timer: unknown;
  #closed = false;
  #lastProgressAt = 0;
  #arch: string;

  constructor(opts: Mk42UpdaterOptions) {
    this.#opts = opts;
    this.#arch = opts.arch ?? process.arch;
    this.#log = opts.log;
    this.#fetch = opts.fetch ?? ((url, init) => fetch(url, init));
    this.#timers = opts.timers ?? realTimers;
    this.#now = opts.now ?? Date.now;
  }

  get updatesDir(): string {
    return join(this.#opts.home, UPDATES_DIR);
  }

  /** 지난 실행의 반쯤 받은 파일을 치우고 설치 기록을 읽어 상태를 정한 뒤, 2분 뒤 한 번·그 뒤 6시간마다 */
  async start(): Promise<void> {
    void osUiLanguage().catch(() => undefined);
    await this.#sweepPartials();
    const cfg = await this.#loadConfig();
    await this.#loadAutoInstallMarker(cfg.current);
    this.#applyConfig(cfg);
    if (cfg.config) this.#log?.info(`self-update: channel ${cfg.config.channel}, installed ${cfg.current}`);
    else this.#log?.info(`self-update disabled for now (${cfg.reason})`);
    // 꺼져 있어도 정해진 확인은 돌려요 — 설치 엔진은 새 데몬을 띄운 **뒤에** install.json을 써서, 막 뜬 데몬은 옛 기록을 읽을 수 있어요
    this.#schedule(this.#opts.firstDelayMs ?? DEFAULT_FIRST_DELAY_MS);
  }

  /** 네트워크 없이 설치 기록만 다시 읽어 current·channel·disabled↔idle을 맞춘 상태(update.status) */
  async refreshStatus(): Promise<Mk42UpdateStatus> {
    if (!this.#checking && !this.#downloading && !this.#installing) {
      const s = this.#status.state;
      if (s === 'disabled' || s === 'idle' || s === 'error') this.#applyConfig(await this.#loadConfig());
    }
    return this.status();
  }

  #applyConfig(cfg: { config?: UpdateConfig; current: string }): void {
    if (this.#installStarted()) return;
    if (!cfg.config) {
      this.#ready = undefined;
      this.#set({ state: 'disabled', current: cfg.current }, true);
    } else if (this.#status.state === 'disabled' || this.#status.current !== cfg.current || this.#status.channel !== cfg.config.channel) {
      this.#set({ state: 'idle', current: cfg.current, channel: cfg.config.channel }, true);
    }
  }

  close(): void {
    this.#closed = true;
    if (this.#timer !== undefined) this.#timers.clearTimeout(this.#timer);
    this.#timer = undefined;
  }

  /** 지금 상태 + 자동 받기·자동 설치 설정(읽을 때마다 — 설정을 바꾸면 settingsChanged로 다시 알려요) */
  status(): Mk42UpdateStatus {
    // arch: 이 설치본의 아키텍처(arm64는 시험판 — 창·통합 창이 늘 «ARM64 (시험판)» 을 보여요). 모르는 값이면 싣지 않아요
    const arch = this.#arch === 'x64' || this.#arch === 'arm64' ? { arch: this.#arch } : {};
    return { ...structuredClone(this.#status), ...arch, auto: this.auto() } as Mk42UpdateStatus;
  }

  auto(): Mk42UpdateAuto {
    return { download: this.#autoDownload(), install: this.#opts.autoInstall?.() === true };
  }

  #autoDownload(): boolean {
    return this.#opts.autoDownload?.() !== false;
  }

  /** 지금 확인해요(서명 확인까지 기다리고, 받기는 이어서 백그라운드). 이미 확인 중이면 그 결과를 같이 기다려요 */
  check(): Promise<Mk42UpdateStatus> {
    this.#checking ??= this.#check(false).finally(() => (this.#checking = undefined));
    return this.#checking;
  }

  /**
   * 자동 받기가 꺼져 있어 기다리는 새 판을 지금 받아요(update.download). 서버를 다시 확인하고(서명) 받기는 백그라운드로.
   * 받는 중·받아 둠·설치 중·꺼짐이면 그대로. 도는 확인이 있으면 끝난 뒤에 해요(그 확인이 available로 끝났을 수 있어서).
   */
  async download(): Promise<Mk42UpdateStatus> {
    if (this.#checking) await this.#checking.catch(() => undefined);
    const s = this.#status.state;
    if (this.#downloading || this.#installStarted() || s === 'ready' || s === 'disabled') return this.status();
    this.#checking ??= this.#check(true).finally(() => (this.#checking = undefined));
    return this.#checking;
  }

  /**
   * 설정(자동 받기·자동 설치)이 바뀌었어요 — 상태를 다시 알리고, 자동 받기를 켰는데 기다리는 새 판이 있으면 받기를 **시작만** 하고 바로 답해요
   * (update.setAuto가 서버 확인·받기를 기다리면 느린 서버에서 요청 시간이 넘어 «설정 실패»로 보여요 — 진행은 update.changed로).
   * 도는 확인이 available로 끝나는 사이에 켠 경우는 #checkWith가 정리 뒤에 설정을 다시 읽어 받아요.
   */
  async settingsChanged(): Promise<Mk42UpdateStatus> {
    this.#notify();
    if (this.#status.state === 'available' && this.#autoDownload()) {
      void this.download().catch((e) => this.#log?.warn(`self-update download after enabling auto download failed: ${errMsg(e)}`));
    }
    return this.status();
  }

  /** 받은 판의 받기가 끝날 때까지(시험·자동 설치용) */
  async whenIdle(): Promise<void> {
    await this.#checking;
    await this.#downloading;
  }

  /** 받아 둔 설치 파일을 sha256을 다시 맞춘 뒤 띄워요 */
  install(): Promise<Mk42UpdateInstallResult> {
    return this.#install(false);
  }

  /** 설치를 시작했거나(installing) 시작하는 중(sha256 다시 맞추는 중) — 확인·설정 반영이 상태를 덮지 않게 */
  #installStarted(): boolean {
    return this.#installing || this.#status.state === 'installing';
  }

  async #install(auto: boolean): Promise<Mk42UpdateInstallResult> {
    if (this.#installStarted()) return { started: false, error: 'an update is already being installed' };
    const r = this.#ready;
    // ready에서 시작한 확인이 도는 중(checking)이어도 받아 둔 판은 설치해요 — 그 확인은 installing을 덮지 않아요
    const readyNow = this.#status.state === 'ready' || (this.#status.state === 'checking' && this.#checkFromReady);
    if (!r || !readyNow) return { started: false, error: 'no downloaded update is ready' };
    this.#installing = true;
    try {
      if (!(await this.#fileMatches(r.file, r.manifest))) {
        this.#ready = undefined;
        await fsp.rm(r.file, { force: true }).catch(() => undefined);
        this.#log?.warn(`self-update: ${r.manifest.file} changed after it was verified — removed`);
        this.#set({ state: 'error', error: 'the downloaded installer changed after it was verified; it was removed', latest: r.manifest.version });
        return { started: false, error: 'the downloaded installer changed after it was verified' };
      }
      const args = [...INSTALLER_ARGS, `/LOG=${join(this.#opts.home, 'logs', 'mk42-update-setup.log')}`];
      // 기본 home이 아니면 설치 위치를 알려 줘요(마법사의 {param:MK42HOME})
      if (!samePath(this.#opts.home, defaultMark42Home({ ...process.env, MARK42_HOME: undefined }))) args.push(`/MK42HOME=${this.#opts.home}`);
      // 자동 설치는 띄우기 전에 기록해요 — 기록을 못 남기면 띄우지 않아요(엔진이 데몬을 끈 뒤 실패하면 끝없이 되풀이할 수 있어서)
      if (auto) await this.#writeAutoInstallMarker(r.manifest);
      const child = await (this.#opts.spawnInstaller ?? spawnDetachedInstaller)(r.file, args);
      this.#log?.info(`self-update: started installer ${r.manifest.file} (${r.manifest.version}) — the setup engine will restart this daemon`);
      this.#set({ state: 'installing', latest: r.manifest.version, error: undefined, progress: undefined });
      child.onExit((code) => {
        if (this.#closed || this.#status.state !== 'installing') return;
        // 데몬이 아직 살아 있어요 — 엔진이 데몬을 끄기 전에 멈췄거나(사용자 취소·실패) 되돌렸어요
        this.#log?.warn(`self-update: installer exited with code ${String(code)} while this daemon kept running`);
        this.#set({ state: 'ready', error: `the installer exited with code ${String(code)}` });
      });
      return { started: true };
    } catch (e) {
      if (auto && errCode(e) === 'MK42_AUTO_MARKER') {
        this.#log?.warn(`self-update: ${errMsg(e)} — not installing automatically`);
        this.#set({ state: 'ready', error: `automatic install skipped (${errMsg(e)}); install it manually`.slice(0, 300) });
        return { started: false, error: errMsg(e) };
      }
      this.#log?.error(`self-update: could not start the installer: ${errMsg(e)}`);
      this.#set({ state: 'ready', error: `could not start the installer (${errMsg(e)})`.slice(0, 300) });
      return { started: false, error: errMsg(e) };
    } finally {
      this.#installing = false;
    }
  }

  // ---- 내부 ----

  #schedule(ms: number): void {
    if (this.#closed) return;
    this.#timer = this.#timers.setTimeout(() => {
      this.#timer = undefined;
      void this.check()
        .catch((e) => this.#log?.warn(`self-update check failed: ${errMsg(e)}`))
        .finally(() => this.#schedule(this.#opts.intervalMs ?? DEFAULT_INTERVAL_MS));
    }, ms);
  }

  #set(patch: Partial<Mk42UpdateStatus>, replace = false): void {
    const next: Mk42UpdateStatus = replace ? ({ ...patch } as Mk42UpdateStatus) : { ...this.#status, ...patch };
    for (const k of Object.keys(next) as (keyof Mk42UpdateStatus)[]) if (next[k] === undefined) delete next[k];
    if (JSON.stringify(next) === JSON.stringify(this.#status)) return;
    this.#status = next;
    this.#notify();
  }

  #notify(): void {
    try {
      this.#opts.onChange?.(this.status());
    } catch (e) {
      this.#log?.warn(`self-update change listener failed: ${errMsg(e)}`);
    }
  }

  async #loadConfig(): Promise<{ config?: UpdateConfig; current: string; reason?: string }> {
    let rec: { package?: { version?: unknown }; update?: unknown } | undefined;
    try {
      rec = JSON.parse(await fsp.readFile(join(this.#opts.home, INSTALL_RECORD_FILE), 'utf8')) as typeof rec;
    } catch (e) {
      return { current: 'unknown', reason: errCode(e) === 'ENOENT' ? `no ${INSTALL_RECORD_FILE} (not installed by setup)` : `${INSTALL_RECORD_FILE} unreadable` };
    }
    const v = rec?.package?.version;
    const current = typeof v === 'string' && PACKAGE_VERSION_PATTERN.test(v) ? v : 'unknown';
    if (current === 'unknown') return { current, reason: `${INSTALL_RECORD_FILE} has no package version` };
    const cfg = parseUpdateConfig(rec?.update, { allowLoopbackHttp: this.#opts.allowLoopbackHttp });
    if ('error' in cfg) return { current, reason: cfg.error };
    return { config: cfg, current };
  }

  /** update.secret → Basic 헤더(없으면 undefined). 내용은 로그에 쓰지 않아요 */
  async #authHeader(): Promise<string | undefined> {
    let text: string;
    try {
      text = await fsp.readFile(join(this.#opts.home, UPDATE_SECRET_FILE), 'utf8');
    } catch (e) {
      if (errCode(e) !== 'ENOENT') this.#log?.warn(`self-update: ${UPDATE_SECRET_FILE} not readable (${errCode(e) || 'error'})`);
      return undefined;
    }
    const h = basicAuthHeader(text);
    if (!h) this.#log?.warn(`self-update: ${UPDATE_SECRET_FILE} is not in user:password form — ignored`);
    return h;
  }

  async #get(cfg: UpdateConfig, url: URL, auth: string | undefined, signal: AbortSignal): Promise<Response> {
    const headers: Record<string, string> = { 'cache-control': 'no-cache', 'user-agent': `Mk42-updater/${this.#status.current}` };
    // 설정한 주소의 origin에만 자격 증명을 실어요
    if (auth && url.origin === new URL(cfg.url).origin) headers.authorization = auth;
    const res = await this.#fetch(url.href, { headers, redirect: 'error', signal });
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      const hint = res.status === 401 || res.status === 403 ? ' (check update.secret)' : res.status === 404 ? ' (nothing published on this channel)' : '';
      throw new Error(`${url.pathname} answered HTTP ${res.status}${hint}`);
    }
    return res;
  }

  async #readCapped(res: Response, max: number, what: string): Promise<Uint8Array> {
    const len = Number(res.headers.get('content-length') ?? NaN);
    if (Number.isFinite(len) && len > max) throw new Error(`${what} is too large`);
    const chunks: Uint8Array[] = [];
    let n = 0;
    const reader = res.body?.getReader();
    if (!reader) return new Uint8Array();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      n += value.byteLength;
      if (n > max) {
        await reader.cancel().catch(() => undefined);
        throw new Error(`${what} is too large`);
      }
      chunks.push(value);
    }
    return Buffer.concat(chunks);
  }

  async #fetchLatest(cfg: UpdateConfig): Promise<LatestManifest> {
    const auth = await this.#authHeader();
    const base = new URL(`${cfg.channel}/`, cfg.url);
    const fetchPair = async (): Promise<{ bytes: Uint8Array; i: number }> => {
      const signal = AbortSignal.timeout(MANIFEST_TIMEOUT_MS);
      const [bytes, sig] = await Promise.all([
        this.#get(cfg, new URL(LATEST_FILE, base), auth, signal).then((r) => this.#readCapped(r, MAX_MANIFEST_BYTES, LATEST_FILE)),
        this.#get(cfg, new URL(LATEST_SIG_FILE, base), auth, signal).then((r) => this.#readCapped(r, MAX_SIG_BYTES, LATEST_SIG_FILE)),
      ]);
      return { bytes, i: manifestSignatureKeyIndex(bytes, Buffer.from(sig).toString('latin1'), cfg.publicKeys) };
    };
    let { bytes, i } = await fetchPair();
    if (i < 0) {
      // 바꿔 끼우는 사이에 받았을 수 있어요 — 잠깐 뒤 짝을 한 번만 다시 받아요
      const wait = this.#opts.sigRetryMs ?? 2_000;
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      ({ bytes, i } = await fetchPair());
    }
    if (i < 0) throw new Error(`${LATEST_FILE} signature does not verify with the installed public keys — ignored`);
    if (i > 0) this.#log?.info(`self-update: ${LATEST_FILE} is signed with backup key #${i}`);
    return parseLatestManifest(bytes, cfg.channel, this.#opts.sizeLimits ?? DEFAULT_SIZE_LIMITS, this.#now());
  }

  #notesFor(m: LatestManifest): string | undefined {
    const lang = (this.#opts.lang ?? osUiLanguageSync)();
    return m.notes?.[lang] ?? m.notes?.en ?? m.notes?.ko;
  }

  async #check(download: boolean): Promise<Mk42UpdateStatus> {
    if (this.#installStarted()) return this.status();
    const cfg = await this.#loadConfig();
    // 기다리는 동안 설치가 시작됐으면 상태를 덮지 않아요(아래 await 뒤마다 같아요)
    if (this.#installStarted()) return this.status();
    if (!cfg.config) {
      this.#applyConfig(cfg);
      return this.status();
    }
    // 받는 중이면 그대로(같은 파일을 두 번 받지 않게)
    if (this.#downloading) return this.status();
    const before = this.#status;
    this.#checkFromReady = before.state === 'ready' && this.#ready !== undefined;
    try {
      return await this.#checkWith(cfg as { config: UpdateConfig; current: string }, before, download);
    } finally {
      this.#checkFromReady = false;
    }
  }

  async #checkWith(cfg: { config: UpdateConfig; current: string }, before: Mk42UpdateStatus, download: boolean): Promise<Mk42UpdateStatus> {
    this.#set({ state: 'checking', current: cfg.current, channel: cfg.config.channel, error: undefined, progress: undefined, noBuildFor: undefined });
    let m: LatestManifest;
    try {
      m = await this.#fetchLatest(cfg.config);
    } catch (e) {
      const error = errMsg(e).slice(0, 300);
      this.#log?.warn(`self-update check failed: ${error}`);
      if (this.#installStarted()) return this.status();
      // 이미 받아 둔 판은 그대로 설치할 수 있어요
      if (this.#ready && before.state === 'ready') this.#set({ state: 'ready', error, checkedAt: new Date(this.#now()).toISOString() });
      else this.#set({ state: 'error', error, checkedAt: new Date(this.#now()).toISOString() });
      return this.status();
    }
    if (this.#installStarted()) return this.status();
    const checkedAt = new Date(this.#now()).toISOString();
    // 배포를 멈춘 판은 받지도 자동 설치하지도 않고, 받아 둔 것도 지워요(되돌리기는 더 높은 판을 내는 것뿐이에요)
    if (m.halted === true) {
      this.#log?.info(`self-update: rollout of ${m.version} is halted — not downloading`);
      this.#ready = undefined;
      await this.#prune(undefined);
      if (this.#installStarted()) return this.status();
      this.#set({ state: 'idle', latest: undefined, notes: undefined, checkedAt, size: undefined, required: undefined, progress: undefined, preview: undefined }, false);
      return this.status();
    }
    // 이 PC 아키텍처의 판만(arm64 설치본에 x64 판을 대신 깔지 않아요)
    const picked = selectBuildFor(m, this.#arch);
    if (!picked) {
      this.#log?.info(`self-update: ${m.version} has no build for win32-${this.#arch} — not updating (no other build is installed in its place)`);
      this.#ready = undefined;
      await this.#prune(undefined);
      if (this.#installStarted()) return this.status();
      this.#set(
        { state: 'idle', latest: undefined, notes: undefined, checkedAt, size: undefined, required: undefined, progress: undefined, preview: undefined, noBuildFor: `win32-${this.#arch}` },
        false,
      );
      return this.status();
    }
    m = picked;
    const preview = m.preview === true ? true : undefined;
    const notes = this.#notesFor(m);
    // 설치된 판이 서명된 minVersion보다 낮으면 표시만 해요(받기·설치 동의는 바꾸지 않아요)
    const required = m.minVersion !== undefined && compareVersions(cfg.current, m.minVersion) < 0 ? true : undefined;
    if (compareVersions(m.version, cfg.current) <= 0) {
      this.#ready = undefined;
      await this.#prune(undefined);
      if (this.#installStarted()) return this.status();
      this.#set({ state: 'idle', latest: m.version, notes, checkedAt, size: undefined, required, preview }, false);
      return this.status();
    }
    const file = join(this.updatesDir, m.file);
    if (this.#ready && this.#ready.manifest.version === m.version && this.#ready.manifest.sha256 === m.sha256) {
      // 받기 뒤 다시 확인하지 못해 자동 설치를 미뤘던 판 — 방금 서명을 다시 확인했으니 이제 설치해요
      if (this.#autoDeferred === m.sha256) {
        this.#autoDeferred = undefined;
        await this.#becomeReady(m, this.#ready.file, notes, checkedAt, required);
        return this.status();
      }
      this.#set({ state: 'ready', latest: m.version, notes, checkedAt, size: m.size, required, preview, error: this.#autoBlockedError(m) });
      return this.status();
    }
    // 지난 실행에서 다 받은 파일이 있으면 다시 받지 않아요(서명한 sha256과 맞을 때만)
    const have = await this.#fileMatches(file, m);
    if (this.#installStarted()) return this.status();
    if (have) {
      await this.#becomeReady(m, file, notes, checkedAt, required);
      return this.status();
    }
    // 자동 받기가 꺼져 있으면 알리기만 해요(이 판을 받아 둔 게 있으면 위에서 그대로 ready). 지난 판을 받아 둔 게 있으면 새 판이 더 높아서 치워요
    if (!download && !this.#autoDownload()) {
      this.#ready = undefined;
      await this.#prune(undefined);
      if (this.#installStarted()) return this.status();
      // 정리하는 사이에 자동 받기를 켰으면(update.setAuto — 그때 상태는 아직 checking이라 settingsChanged가 받지 않아요) 아래로 받아요
      if (!this.#autoDownload()) {
        this.#set({ state: 'available', latest: m.version, notes, checkedAt, size: m.size, required, preview, progress: undefined });
        return this.status();
      }
    }
    this.#set({ state: 'downloading', latest: m.version, notes, checkedAt, size: m.size, required, preview, progress: { received: 0, total: m.size } });
    this.#downloading = this.#download(m, file, cfg.config)
      .then(() => this.#becomeReady(m, file, notes, checkedAt, required, cfg.config))
      .catch((e) => {
        const error = `download failed (${errMsg(e)})`.slice(0, 300);
        this.#log?.warn(`self-update ${m.version}: ${error}`);
        if (this.#installStarted()) return;
        this.#set({ state: 'error', error, progress: undefined });
      })
      .finally(() => {
        this.#downloading = undefined;
        if (this.#recheckAfterDownload) {
          this.#recheckAfterDownload = false;
          if (!this.#closed) void this.check().catch(() => undefined);
        }
      });
    return this.status();
  }

  /**
   * 받아 둔 판을 ready로. recheck(받기가 끝난 뒤 — 받는 몇 분 사이에 배포를 멈췄을 수 있어요)면 자동 설치 전에 서명된 latest.json을 다시 받아
   * 멈추지 않았고 같은 판·sha256일 때만 자동 설치해요. 다시 받기가 실패하면 미뤄 두고(다음 확인이 같은 판을 확인하면 그때),
   * 멈췄거나 바뀌었으면 받기가 끝나는 대로 한 번 더 확인해요(멈춤이면 그 확인이 받아 둔 파일을 치워요).
   */
  async #becomeReady(m: LatestManifest, file: string, notes: string | undefined, checkedAt: string, required?: true, recheck?: UpdateConfig): Promise<void> {
    if (this.#installStarted()) return;
    this.#ready = { manifest: m, file };
    this.#autoDeferred = undefined;
    await this.#prune(m.file);
    if (this.#installStarted()) return;
    this.#log?.info(`self-update ${m.version} ready (${m.file}, ${(m.size / 1048576).toFixed(0)} MB, sha256 verified)`);
    const blocked = this.#autoBlockedError(m);
    this.#set({ state: 'ready', latest: m.version, notes, checkedAt, size: m.size, required, preview: m.preview === true ? true : undefined, progress: undefined, error: blocked });
    if (this.#opts.autoInstall?.() === true) {
      if (blocked) {
        this.#log?.warn(`self-update: automatic install of ${m.version} did not finish last time — waiting for a manual install`);
        return;
      }
      if (recheck) {
        let again: LatestManifest;
        try {
          again = await this.#fetchLatest(recheck);
        } catch (e) {
          this.#autoDeferred = m.sha256;
          this.#log?.warn(`self-update: could not re-check ${LATEST_FILE} after downloading ${m.version} (${errMsg(e).slice(0, 200)}) — automatic install waits for the next check`);
          return;
        }
        if (this.#installStarted()) return;
        // 이 PC 아키텍처의 판으로 다시 맞춰 봐요(그 판이 빠졌으면 바뀐 것으로)
        const againPicked = again.halted === true ? undefined : selectBuildFor(again, this.#arch);
        if (!againPicked || againPicked.version !== m.version || againPicked.sha256 !== m.sha256) {
          this.#log?.info(
            `self-update: ${again.halted === true ? `rollout of ${again.version} was halted` : againPicked ? `the release changed to ${againPicked.version}` : `the release ${again.version} has no build for win32-${this.#arch}`} while ${m.version} was downloading — not installing it automatically`,
          );
          this.#recheckAfterDownload = true;
          return;
        }
      }
      this.#log?.info('self-update: settings.update.autoInstall is on — installing now');
      const r = await this.#install(true);
      if (!r.started) this.#log?.warn(`self-update auto install did not start: ${r.error ?? '?'}`);
    }
  }

  /** 자동 설치가 켜져 있고 이 판이 지난번에 자동 설치가 끝나지 않은 판(또는 그보다 낮은 판)이면 그 안내 한 줄 */
  #autoBlockedError(m: LatestManifest): string | undefined {
    const f = this.#failedAuto;
    if (!f || this.#opts.autoInstall?.() !== true) return undefined;
    if (compareVersions(m.version, f.version) > 0) return undefined;
    return `the automatic install of ${f.version} did not finish last time; install it manually`;
  }

  get autoInstallMarkerPath(): string {
    return join(this.updatesDir, AUTO_INSTALL_MARKER);
  }

  /** 시작할 때: 기록한 판이 설치된 판보다 높으면 그 자동 설치는 실패한 거예요. 같거나 낮으면(설치됨) 기록을 지워요 */
  async #loadAutoInstallMarker(current: string): Promise<void> {
    this.#failedAuto = undefined;
    let raw: unknown;
    try {
      raw = JSON.parse(await fsp.readFile(this.autoInstallMarkerPath, 'utf8'));
    } catch (e) {
      if (errCode(e) !== 'ENOENT') {
        // 읽을 수 없는 기록 — 지우고 넘어가요(다음 자동 설치 때 다시 써요)
        this.#log?.warn(`self-update: ${AUTO_INSTALL_MARKER} unreadable — removed`);
        await fsp.rm(this.autoInstallMarkerPath, { force: true }).catch(() => undefined);
      }
      return;
    }
    const r = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>;
    const version = typeof r.version === 'string' && PACKAGE_VERSION_PATTERN.test(r.version) ? r.version : undefined;
    // 설치된 판을 모르면 실패로 봐요(되풀이하지 않는 쪽)
    if (version && (current === 'unknown' || compareVersions(version, current) > 0)) {
      this.#failedAuto = { version, ...(typeof r.sha256 === 'string' ? { sha256: r.sha256 } : {}) };
      this.#log?.warn(`self-update: the automatic install of ${version} did not finish (installed: ${current}) — it will not be retried automatically`);
      return;
    }
    await fsp.rm(this.autoInstallMarkerPath, { force: true }).catch(() => undefined);
  }

  async #writeAutoInstallMarker(m: LatestManifest): Promise<void> {
    try {
      await atomicWriteFile(this.autoInstallMarkerPath, `${JSON.stringify({ version: m.version, sha256: m.sha256, at: new Date(this.#now()).toISOString() })}\n`);
    } catch (e) {
      throw Object.assign(new Error(`could not record the automatic install attempt (${errCode(e) || errMsg(e)})`), { code: 'MK42_AUTO_MARKER' });
    }
  }

  async #download(m: LatestManifest, file: string, cfg: UpdateConfig): Promise<void> {
    await fsp.mkdir(this.updatesDir, { recursive: true });
    const partial = `${file}.partial`;
    const ctrl = new AbortController();
    const idleMs = this.#opts.downloadIdleMs ?? DOWNLOAD_IDLE_MS;
    let idle = setTimeout(() => ctrl.abort(new Error('download stalled')), idleMs);
    const bump = () => {
      clearTimeout(idle);
      idle = setTimeout(() => ctrl.abort(new Error('download stalled')), idleMs);
    };
    const fh = await fsp.open(partial, 'w');
    let ok = false;
    try {
      const res = await this.#get(cfg, new URL(m.file, new URL(`${cfg.channel}/`, cfg.url)), await this.#authHeader(), ctrl.signal);
      const len = Number(res.headers.get('content-length') ?? NaN);
      if (Number.isFinite(len) && len !== m.size) throw new Error(`server sends ${len} bytes, ${LATEST_FILE} says ${m.size}`);
      const reader = res.body?.getReader();
      if (!reader) throw new Error('empty response');
      const h = createHash('sha256');
      let received = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        bump();
        received += value.byteLength;
        if (received > m.size) {
          await reader.cancel().catch(() => undefined);
          throw new Error(`more bytes than ${LATEST_FILE} says (${m.size})`);
        }
        h.update(value);
        await fh.write(value);
        const t = this.#now();
        if (t - this.#lastProgressAt >= PROGRESS_EVERY_MS) {
          this.#lastProgressAt = t;
          this.#set({ progress: { received, total: m.size } });
        }
      }
      if (received !== m.size) throw new Error(`got ${received} bytes, expected ${m.size}`);
      if (h.digest('hex') !== m.sha256) throw new Error('sha256 does not match the signed manifest');
      await fh.sync();
      ok = true;
    } finally {
      clearTimeout(idle);
      await fh.close().catch(() => undefined);
      if (!ok) await fsp.rm(partial, { force: true }).catch(() => undefined);
    }
    await fsp.rm(file, { force: true });
    await renameWithRetry(partial, file);
  }

  async #fileMatches(file: string, m: LatestManifest): Promise<boolean> {
    try {
      const st = await fsp.stat(file);
      return st.isFile() && st.size === m.size && (await sha256File(file)) === m.sha256;
    } catch {
      return false;
    }
  }

  /** updates\에서 keep 말고 다 지워요(지난 판 설치 파일은 서버·이 PC 어디에도 쌓지 않아요) */
  async #prune(keep: string | undefined): Promise<void> {
    let names: string[] = [];
    try {
      names = await fsp.readdir(this.updatesDir);
    } catch {
      return;
    }
    for (const n of names) {
      if (keep && n === keep) continue;
      // 자동 설치 기록은 시작할 때만 정리해요(새 판을 받아도 지난 실패를 잊지 않게)
      if (n === AUTO_INSTALL_MARKER || n.startsWith(`${AUTO_INSTALL_MARKER}.tmp-`)) continue;
      await fsp.rm(join(this.updatesDir, n), { recursive: true, force: true }).catch((e) => this.#log?.warn(`self-update: could not remove ${n}: ${errMsg(e)}`));
    }
  }

  async #sweepPartials(): Promise<void> {
    let names: string[] = [];
    try {
      names = await fsp.readdir(this.updatesDir);
    } catch {
      return;
    }
    for (const n of names.filter((x) => x.endsWith('.partial'))) await fsp.rm(join(this.updatesDir, n), { force: true }).catch(() => undefined);
  }
}
