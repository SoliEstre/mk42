// agent.openSession → «채울 텍스트 + 전송 여부» 단계 목록. 설정 복원은 패널에 입력하는 슬래시 명령이에요(보고서 4.4).
import { assertNever, type AgentKind, type AgentSettings, type ClaudeSettings, type CodexSettings } from '@mark42/protocol';

export interface PromptStep {
  text: string;
  send: boolean;
  /** 설정 명령인지(로그·보고용) */
  isSetting: boolean;
}

export interface AgentPlan {
  steps: PromptStep[];
  /** 전송이 막혀 적용하지 못한 설정 명령 */
  skipped: string[];
}

const CLAUDE_EFFORTS: ReadonlySet<string> = new Set(['low', 'medium', 'high', 'xhigh', 'max']);
const MODEL_RE = /^[A-Za-z0-9._:\-[\]]{1,80}$/;

/**
 * Claude 설정 → 슬래시 명령.
 * - ultracode: `/effort ultracode` (xhigh도 함께 켜져서 effort 명령은 따로 보내지 않아요)
 * - effort: `/effort <단계>` — 늘 명시해서 보내요(같은 단계를 다시 보내도 그대로라 «다르면만» 비교는 안 해요).
 *   ''·없음 = «기존 선택 유지»: 명령 없음
 * - model: 재개 때는 대화 기록의 모델이 복원돼서 새 세션일 때만 `/model <id>`
 */
export function claudeSettingCommands(settings: AgentSettings | undefined, newSession: boolean): string[] {
  if (!settings) return [];
  const s = settings as ClaudeSettings;
  const out: string[] = [];
  if (newSession && typeof s.model === 'string' && MODEL_RE.test(s.model)) out.push(`/model ${s.model}`);
  if (s.ultracode === true) out.push('/effort ultracode');
  else if (typeof s.effort === 'string' && CLAUDE_EFFORTS.has(s.effort)) out.push(`/effort ${s.effort}`);
  return out;
}

/**
 * Codex 입력창 슬래시 메뉴로 고르는 추론 강도(2026-12-07). 메뉴 항목 id가 이 값이라 언어와 상관없이 검색어로 맞아요.
 * 'ultra'는 빼요 — 전체 권한 모드에서 고르면 Codex가 확인 창을 띄워서 이어 치는 키가 그 창으로 갈 수 있어요.
 */
export const CODEX_EFFORTS: ReadonlySet<string> = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);

/** Codex 입력창 슬래시 메뉴(번들 26.1201: 메뉴 id 'model'·'reasoning', 둘 다 하위 메뉴가 있는 명령) */
export type CodexSettingMenu = 'model' | 'reasoning';

export interface CodexMenuPick {
  menu: CodexSettingMenu;
  /** 하위 메뉴 검색어 — 항목 id(모델 슬러그·추론 강도 키)와 같아서 맨 위 항목이 그것이 돼요 */
  query: string;
}

/**
 * Codex 설정 → 슬래시 메뉴 고르기(2026-12-07, 대표 결정 4: 재개 때 모델·추론 강도를 실제로 적용).
 * Codex 확장(openai.chatgpt)에는 스레드의 모델·추론 강도를 바꾸는 명령·URI 인자·설정이 없어요. 입력창 슬래시 메뉴 `/model`·`/reasoning`이
 * 그 대화의 다음 턴 설정(selectComposerModelAndReasoningEffort)을 바꾸는 유일한 길이라 그걸 키로 골라요(agents.ts CodexAdapter.applySetting).
 * 모델을 먼저(최근 구성을 고르면 추론 강도도 바뀌어서) 그다음 추론 강도. 재개·새 대화 모두 적용해요(스레드에 저장된 설정을 덮어써요).
 * 텍스트는 로그·보고용 `/model <슬러그>`·`/reasoning <강도>` 꼴이에요.
 */
export function codexSettingCommands(settings: AgentSettings | undefined): string[] {
  if (!settings) return [];
  const s = settings as CodexSettings;
  const out: string[] = [];
  if (typeof s.model === 'string' && MODEL_RE.test(s.model)) out.push(`/model ${s.model}`);
  // 대소문자는 맞춰 줘요(통합 창에서 «High»로 적어도 적용되게)
  const effort = typeof s.reasoningEffort === 'string' ? s.reasoningEffort.trim().toLowerCase() : '';
  if (CODEX_EFFORTS.has(effort)) out.push(`/reasoning ${effort}`);
  return out;
}

/** Codex 모델 목록(~/.codex/models_cache.json) — 슬러그 → 그 모델이 받는 추론 강도(모르면 빈 집합) */
export interface CodexCatalog {
  models: Map<string, Set<string>>;
}

/** models_cache.json 내용 → 목록. 꼴이 다르면 undefined(그때는 확인 없이 메뉴로 골라요 — 고른 뒤 입력창 확인이 남아요) */
export function parseCodexCatalog(json: unknown): CodexCatalog | undefined {
  const list = (json as { models?: unknown } | null)?.models;
  if (!Array.isArray(list)) return undefined;
  const models = new Map<string, Set<string>>();
  for (const m of list) {
    const slug = (m as { slug?: unknown } | null)?.slug;
    if (typeof slug !== 'string' || !slug) continue;
    const levels = (m as { supported_reasoning_levels?: unknown }).supported_reasoning_levels;
    const efforts = new Set<string>();
    if (Array.isArray(levels)) {
      for (const l of levels) {
        const e = (l as { effort?: unknown } | null)?.effort;
        if (typeof e === 'string') efforts.add(e.toLowerCase());
      }
    }
    models.set(slug, efforts);
  }
  return models.size > 0 ? { models } : undefined;
}

/**
 * 메뉴로 고르기 전에 Codex 모델 목록으로 걸러요(2026-12-07 검토) — 메뉴에 맞는 항목이 없으면 Enter가 메뉴만 닫고 «/검색어»가 입력창에 남아요.
 * - 목록에 없는 모델 슬러그는 빼요.
 * - 추론 강도는 고를 모델(같이 고르는 모델, 없으면 currentModel)이 목록에 있고 받는 강도를 알 때 그 안에 없으면 빼요.
 * 목록이 없으면 그대로(고른 뒤 입력창 확인이 남아요).
 */
export function vetCodexSettingCommands(
  commands: readonly string[],
  catalog: CodexCatalog | undefined,
  currentModel?: string,
): { keep: string[]; dropped: string[] } {
  if (!catalog) return { keep: [...commands], dropped: [] };
  const keep: string[] = [];
  const dropped: string[] = [];
  let model = currentModel;
  for (const c of commands) {
    const pick = parseCodexSettingCommand(c);
    if (!pick) {
      dropped.push(`${c} (invalid)`);
      continue;
    }
    if (pick.menu === 'model') {
      if (!catalog.models.has(pick.query)) {
        dropped.push(`${c} (not in the Codex model list)`);
        continue;
      }
      model = pick.query;
      keep.push(c);
      continue;
    }
    const efforts = model ? catalog.models.get(model) : undefined;
    if (efforts && efforts.size > 0 && !efforts.has(pick.query)) {
      dropped.push(`${c} (${model} does not support it)`);
      continue;
    }
    keep.push(c);
  }
  return { keep, dropped };
}

/** codexSettingCommands가 만든 텍스트 → 메뉴·검색어(다른 꼴이면 undefined — 엉뚱한 글을 입력창에 치지 않게) */
export function parseCodexSettingCommand(text: string): CodexMenuPick | undefined {
  const m = /^\/(model|reasoning) (\S+)$/.exec(text);
  if (!m) return undefined;
  const menu = m[1] as CodexSettingMenu;
  const query = m[2]!;
  if (menu === 'model' ? !MODEL_RE.test(query) : !CODEX_EFFORTS.has(query)) return undefined;
  return { menu, query };
}

/** 에이전트별 설정 복원 명령 — 빠진 에이전트가 있으면 컴파일러가 잡아요 */
export function settingCommands(agent: AgentKind, settings: AgentSettings | undefined, newSession: boolean): string[] {
  switch (agent) {
    case 'claude':
      return claudeSettingCommands(settings, newSession);
    case 'codex':
      // app-server가 스레드별로 저장·복원하는 설정(보고서 5.3)을 재개 때 고정 세션 값으로 덮어써요. approval·sandbox 등은 건드리지 않아요
      return codexSettingCommands(settings);
    case 'antigravity':
      // Antigravity는 모델·모드를 확장(hub)이 대화마다 쥐고 있고 밖에서 바꿀 명령이 없어요 — 복원하지 않아요(D56).
      return [];
    default:
      return assertNever(agent, 'agent');
  }
}

/**
 * 단계 계획.
 * - sendAllowed: 재개 프롬프트를 보낼 수 있는지(끄면 채우기만)
 * - settingsAllowed: 설정 명령을 보낼 수 있는지(applySettings, 2026-12-07). 없으면 옛 규칙 = sendAllowed.
 *   설정 명령은 하나씩 보내서(Enter) 입력창을 비운 뒤 프롬프트를 채우거나 보내요 — 프롬프트를 채우기만 해도 설정은 적용돼요.
 */
export function planAgentSteps(input: {
  agent: AgentKind;
  settings?: AgentSettings | undefined;
  prompt?: string | undefined;
  newSession: boolean;
  sendAllowed: boolean;
  settingsAllowed?: boolean | undefined;
}): AgentPlan {
  const commands = settingCommands(input.agent, input.settings, input.newSession);
  const prompt = typeof input.prompt === 'string' && input.prompt.trim().length > 0 ? input.prompt : undefined;
  const settingsAllowed = input.settingsAllowed ?? input.sendAllowed;
  const steps: PromptStep[] = settingsAllowed ? commands.map((text) => ({ text, send: true, isSetting: true })) : [];
  if (prompt) steps.push({ text: prompt, send: input.sendAllowed, isSetting: false });
  return { steps, skipped: settingsAllowed ? [] : commands };
}
