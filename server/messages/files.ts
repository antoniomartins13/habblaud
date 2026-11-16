// Anexos das mensagens pelo escritório (imagens coladas com Ctrl+V ou anexadas na caixa de mensagem). A sessão só
// recebe texto, então os arquivos são gravados no computador, em ~/.habblaud/attachments/<data>-<id>/, e a mensagem
// leva a lista dos caminhos para o agente ler (o mesmo formato do "Novo agente"). Os arquivos sobem antes, um por
// POST /api/spawn/attachments (o mesmo depósito do Novo agente), e a mensagem leva os ids.
//
// Quem grava: o servidor no modo Node; no Docker, o auxiliar do host (scripts/codex-bridge.ts), que busca o trabalho
// em POST /api/host/msgfiles/poll e devolve os caminhos em /ack. O envio da mensagem espera essa gravação (até
// MSGFILES_TIMEOUT_MS); sem resposta, a mensagem é recusada e o texto continua na caixa.
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { attachmentsRoot, writeAttachments, type Attachment, type AttachmentStore } from '../spawn/attachments';
import { tr } from '../../shared/i18n';

export const MSGFILES_TIMEOUT_MS = 15_000;

/** Subpasta da sessão: "<Nome>-<sessão8>", só letras, números, ponto, hífen e sublinhado (nunca sobe de pasta). */
export function sessionFolder(name: string | undefined, sessionId: string | undefined): string | undefined {
  const clean = (v: string) => v.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^\w.-]+/g, '_').replace(/^[._-]+|[._-]+$/g, '');
  const parts = [clean(name ?? '').slice(0, 40), clean(sessionId ?? '').slice(0, 8)].filter(Boolean);
  const out = parts.join('-');
  return out && out !== '.' && out !== '..' ? out : undefined;
}

interface Job {
  id: string;
  folder?: string;
  files: Attachment[];
  sent: boolean;
  done: (r: string[] | { error: string }) => void;
  timer: ReturnType<typeof setTimeout>;
}

export interface MessageFilesOptions {
  store: AttachmentStore;
  /** true = o próprio servidor grava (modo Node); false = o auxiliar do host grava (Docker). */
  direct: boolean;
  writeFiles?: (id: string, files: readonly Attachment[], folder?: string) => string[];
  /** Subpasta (por sessão) do agente que recebe a mensagem. */
  folderOf?: (agentId: string) => string | undefined;
  timeoutMs?: number;
  newId?: () => string;
}

export class MessageFiles {
  private readonly jobs = new Map<string, Job>();

  constructor(private readonly opts: MessageFilesOptions) {}

  /** Grava os anexos `ids` e devolve os caminhos no computador; sem ids, nada a fazer. Nunca lança. */
  async prepare(ids: unknown, agentId?: string): Promise<string[] | { error: string }> {
    if (ids === undefined || (Array.isArray(ids) && !ids.length)) return [];
    const taken = this.opts.store.take(ids);
    if ('error' in taken) return taken;
    const bytes = taken.reduce((n, f) => n + f.data.length, 0);
    const id = (this.opts.newId ?? randomUUID)();
    const folder = agentId ? this.opts.folderOf?.(agentId) : undefined;
    try {
      if (this.opts.direct) {
        try {
          return (this.opts.writeFiles ?? ((i, f, d) => writeAttachments(d ? join(attachmentsRoot(), d) : attachmentsRoot(), i, f)))(id, taken, folder);
        } catch (err) {
          return { error: tr('não consegui gravar os anexos: {0}', [String((err as Error)?.message ?? err)]) };
        }
      }
      return await new Promise<string[] | { error: string }>((resolve) => {
        const timer = setTimeout(() => {
          this.jobs.delete(id);
          resolve({ error: tr('o auxiliar do host não gravou os anexos (npm run codex:bridge está rodando?)') });
        }, this.opts.timeoutMs ?? MSGFILES_TIMEOUT_MS);
        timer.unref?.();
        this.jobs.set(id, {
          id,
          folder,
          files: taken,
          sent: false,
          timer,
          done: (r) => {
            clearTimeout(timer);
            this.jobs.delete(id);
            resolve(r);
          },
        });
      });
    } finally {
      this.opts.store.release(bytes);
    }
  }

  /** Trabalhos para o auxiliar do host: cada um vai uma vez só. */
  poll(): Array<{ id: string; folder?: string; files: Array<{ name: string; type: string; data: string }> }> {
    const out = [];
    for (const job of this.jobs.values()) {
      if (job.sent) continue;
      job.sent = true;
      out.push({ id: job.id, ...(job.folder ? { folder: job.folder } : {}), files: job.files.map((f) => ({ name: f.name, type: f.type, data: f.data.toString('base64') })) });
    }
    return out;
  }

  /** Resultado do auxiliar: {results: [{id, ok, paths?, error?}]}. Desconhecido ou repetido = ignorado. */
  ack(raw: unknown): void {
    const results = raw && typeof raw === 'object' ? (raw as { results?: unknown }).results : undefined;
    if (!Array.isArray(results)) return;
    for (const r of results) {
      if (!r || typeof r !== 'object') continue;
      const x = r as { id?: unknown; ok?: unknown; paths?: unknown; error?: unknown };
      const job = typeof x.id === 'string' ? this.jobs.get(x.id) : undefined;
      if (!job || !job.sent) continue;
      const paths = Array.isArray(x.paths) && x.paths.every((p) => typeof p === 'string' && p.startsWith('/')) ? (x.paths as string[]) : undefined;
      if (x.ok === true && paths && paths.length === job.files.length) job.done(paths);
      else job.done({ error: typeof x.error === 'string' ? x.error.slice(0, 300) : tr('o auxiliar do host não gravou os anexos') });
    }
  }
}
