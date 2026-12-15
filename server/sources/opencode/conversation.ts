// A conversa de uma sessão do OpenCode no terminal do escritório. Diferente do Claude Code, do Codex e do agy, aqui não
// há transcript em arquivo: o texto vem das mensagens da sessão (GET /api/session/:id/message), que o servidor devolve
// da mais nova para a mais antiga. Cada mensagem vira as TerminalEntry do Claude Code (prompt, raciocínio, texto,
// ferramenta e resultado), com ids estáveis para o terminal só acrescentar o que é novo.
//
// Regras que a conversa impõe:
// - a mensagem do assistente só tem `finish` quando o turno terminou: o texto e o raciocínio esperam por ele (durante a
//   execução eles ainda mudam e entrariam repetidos); as ferramentas entram assim que aparecem;
// - o resultado de uma ferramenta chega depois, no `state` dela (running → completed/error): a entrada 'result' só sai
//   quando a ferramenta terminou, apontando para a 'tool' pelo `toolUseId`;
// - a mensagem `idle` fecha o turno e não vira entrada; `system`/`synthetic` (compactação, erro da API) viram 'system'.
import { maskSecrets, truncate } from '../../../shared/activity';
import type { AgentConversation } from '../source';
import { INPUT_MAX, RESULT_MAX, RESULT_MAX_LINES, TEXT_MAX, THINKING_MAX, toolView } from '../terminal';
import type { TerminalEntry, TerminalInit } from '../../../shared/types';
import { openCodeToolName } from './activity';
import type { OpenCodeClient, OpenCodeMessage, OpenCodePart } from './client';

/** Entradas mandadas no init (as mais recentes), como no terminal do transcript. */
export const CONVERSATION_ENTRIES = 500;
/** Mensagens pedidas por ciclo: cobre com folga o init e os turnos recentes. */
export const CONVERSATION_MESSAGES = 200;
/** Ferramentas cujo `input` o terminal mostra como comando. */
const SHELL_TOOLS = new Set(['shell', 'bash']);

/** Entrada de texto longa, mascarada e cortada, com o "…" quando cortou. */
function clipped(raw: string, max: number, maxLines = Infinity): string {
  const text = maskSecrets(raw.replace(/\r\n?/g, '\n')).replace(/^\n+|\s+$/g, '');
  const lines = maxLines === Infinity ? text.split('\n') : text.split('\n').slice(0, maxLines);
  let out = lines.join('\n');
  const cut = text.split('\n').length > maxLines || out.length > max;
  if (out.length > max) out = out.slice(0, max);
  return cut && out ? `${out.replace(/\s+$/, '')}\n…` : out;
}

/** O `input` no vocabulário do Claude Code (o toolView espera file_path/old_string/new_string). */
function normalizedInput(raw: Record<string, unknown> | undefined): Record<string, unknown> {
  if (!raw) return {};
  const out: Record<string, unknown> = { ...raw };
  if (out.file_path === undefined && typeof out.filePath === 'string') out.file_path = out.filePath;
  if (out.old_string === undefined && typeof out.oldString === 'string') out.old_string = out.oldString;
  if (out.new_string === undefined && typeof out.newString === 'string') out.new_string = out.newString;
  return out;
}

/** Título e argumentos da chamada no estilo do Claude Code; ferramenta desconhecida cai no nome bruto + JSON. */
function toolEntry(part: OpenCodePart, at: number, id: string): TerminalEntry {
  const input = normalizedInput(part.state?.input);
  const tool = openCodeToolName(part.name ?? 'ferramenta');
  const view = toolView(tool, input);
  const shell = SHELL_TOOLS.has((part.name ?? '').toLowerCase()) && typeof input.command === 'string' ? clipped(input.command, INPUT_MAX) : undefined;
  const shown = shell ? { input: shell, inputKind: 'command' as const } : view.inputKind ? { input: view.input, inputKind: view.inputKind } : {};
  return { kind: 'tool', id, at, tool, title: view.title.slice(0, 200), ...shown };
}

/** Texto do resultado de uma ferramenta: os blocos de texto do `content` (arquivos ficam de fora). */
function resultText(part: OpenCodePart): string {
  const chunks = (part.state?.content ?? []).map((c) => (typeof c.text === 'string' ? c.text : ''));
  return chunks.filter((c) => c.trim()).join('\n');
}

function errorText(part: OpenCodePart): string {
  const e = part.state?.error;
  if (typeof e === 'string') return e;
  if (e && typeof e === 'object') {
    const o = e as Record<string, unknown>;
    for (const k of ['message', 'detail', 'name']) if (typeof o[k] === 'string' && o[k]) return o[k] as string;
  }
  return '';
}

/**
 * As TerminalEntry de uma lista de mensagens (da mais nova para a mais antiga, como o servidor devolve), na ordem da
 * conversa. Puro: os testes chamam direto.
 */
export function openCodeEntries(messages: readonly OpenCodeMessage[]): TerminalEntry[] {
  const out: TerminalEntry[] = [];
  let last = 0;
  for (const m of [...messages].reverse()) {
    const at = typeof m.time?.created === 'number' ? m.time.created : last;
    last = at;
    switch (m.type) {
      case 'user': {
        const text = clipped(m.text ?? '', TEXT_MAX);
        if (text) out.push({ kind: 'user', id: `oc:${m.id}`, at, text });
        break;
      }
      case 'assistant': {
        const done = !!m.finish;
        (m.content ?? []).forEach((p, i) => {
          const partId = p.id ?? `${m.id}:${i}`;
          switch (p.type) {
            case 'reasoning': {
              if (!done) break;
              const text = clipped(p.text ?? '', THINKING_MAX);
              if (text) out.push({ kind: 'thinking', id: `oc:${m.id}:r${i}`, at, text });
              break;
            }
            case 'text': {
              if (!done) break;
              const text = clipped(p.text ?? '', TEXT_MAX);
              if (text) out.push({ kind: 'assistant', id: `oc:${m.id}:t${i}`, at, text });
              break;
            }
            case 'tool': {
              out.push(toolEntry(p, at, `oc:${partId}`));
              const status = p.state?.status;
              if (status === 'completed' || status === 'error') {
                const error = status === 'error';
                const text = clipped(error ? errorText(p) || resultText(p) : resultText(p), RESULT_MAX, RESULT_MAX_LINES);
                if (text || error) out.push({ kind: 'result', id: `oc:${partId}:r`, at, toolUseId: `oc:${partId}`, text, ...(error ? { error: true } : {}) });
              }
              break;
            }
            default:
              break;
          }
        });
        break;
      }
      case 'system':
      case 'synthetic': {
        const text = clipped(m.text ?? '', 300, 4);
        if (text) out.push({ kind: 'system', id: `oc:${m.id}`, at, text: truncate(text, 300), level: 'info' });
        break;
      }
      default:
        // idle (fim de turno), compaction e afins não têm o que mostrar.
        break;
    }
  }
  return out;
}

export interface OpenCodeConversationOptions {
  client: OpenCodeClient;
  /** sessionID da sessão (o `Track.id` da fonte). */
  sessionId: string;
  /** Id no escritório (o `agentId` do TerminalInit). */
  agentId: string;
  /** Ritmo do polling (o do terminal, ~400 ms). */
  intervalMs?: number;
  /** Mensagens pedidas por ciclo (testes encurtam). */
  limit?: number;
  /** Entradas guardadas no init (testes encurtam). */
  initEntries?: number;
}

/** A conversa ao vivo de uma sessão do OpenCode, para o terminal do escritório. */
export class OpenCodeConversation implements AgentConversation {
  readonly intervalMs: number;
  private readonly limit: number;
  private readonly initEntries: number;
  private sent = new Set<string>();

  constructor(private readonly opts: OpenCodeConversationOptions) {
    this.intervalMs = opts.intervalMs ?? 400;
    this.limit = opts.limit ?? CONVERSATION_MESSAGES;
    this.initEntries = opts.initEntries ?? CONVERSATION_ENTRIES;
  }

  async load(): Promise<TerminalInit> {
    const all = await this.fetch();
    const entries = all.slice(-this.initEntries);
    this.sent = new Set(entries.map((e) => e.id));
    return { agentId: this.opts.agentId, entries, truncated: entries.length < all.length };
  }

  async poll(): Promise<{ append: TerminalEntry[] }> {
    const all = await this.fetch();
    const fresh = all.filter((e) => !this.sent.has(e.id));
    for (const e of fresh) this.sent.add(e.id);
    return { append: fresh };
  }

  private async fetch(): Promise<TerminalEntry[]> {
    return openCodeEntries(await this.opts.client.messages(this.opts.sessionId, this.limit));
  }
}
