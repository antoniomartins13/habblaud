// Cliente do servidor do OpenCode (API v2, `opencode serve` 2.x): GETs de leitura e o stream SSE de /api/event para a
// fonte observar. As escritas (sessão nova, prompt, interromper, arquivar) só saem por ação do usuário no escritório
// (Novo agente e Encerrar), nunca pela observação.
import { tr } from '../../../shared/i18n';

/** Timeout dos GETs (o stream de eventos não tem: a fonte detecta a conexão parada pelo STALL_MS do readSse). */
const REQUEST_TIMEOUT_MS = 10_000;
/** Evento SSE maior que isto (sem fim de bloco) é tratado como erro: a conexão é refeita. */
const MAX_EVENT_CHARS = 8 * 1024 * 1024;

/** Sessão como o servidor a devolve (Session.Info; só os campos que a fonte usa). */
export interface OpenCodeSessionInfo {
  id: string;
  parentID?: string;
  title?: string;
  metadata?: Record<string, unknown>;
  model?: { id?: string };
  location?: { directory?: string };
  time?: { created?: number; updated?: number; archived?: number };
}

/** Uma parte do conteúdo de uma mensagem (texto, raciocínio, ferramenta). */
export interface OpenCodePart {
  type: string;
  id?: string;
  name?: string;
  text?: string;
  executed?: boolean;
  time?: { created?: number; completed?: number };
  state?: {
    status?: string;
    input?: Record<string, unknown>;
    content?: Array<{ type?: string; text?: string }>;
    error?: unknown;
  };
}

/** Mensagem da sessão (Session.Message.Info): só os campos que o terminal usa. */
export interface OpenCodeMessage {
  id: string;
  type: string;
  time?: { created?: number };
  text?: string;
  /** Preenchido quando o turno terminou (completed, interrupted, failed...); ausente enquanto roda. */
  finish?: string;
  content?: OpenCodePart[];
}

/** Arquivo anexado a um prompt (vira data: URL; até 20 MB no servidor do OpenCode). */
export interface OpenCodePromptFile {
  uri: string;
  name?: string;
}

/** Resposta HTTP que não é 2xx (o status basta para decidir; o começo do corpo, quando útil, vai na mensagem). */
export class OpenCodeHttpError extends Error {
  constructor(
    readonly status: number,
    readonly detail = '',
  ) {
    super(`HTTP ${status}`);
  }
}

/** O stream de eventos ficou mudo por tempo demais (conexão morta). */
export class OpenCodeStallError extends Error {
  constructor() {
    super('stall');
  }
}

export interface OpenCodeClientOptions {
  /** Origem do servidor (ex.: http://127.0.0.1:4096). */
  url: string;
  /** Senha do basic auth (usuário `opencode`); ausente = sem cabeçalho de autorização. */
  password?: string;
  fetch?: typeof fetch;
}

export class OpenCodeClient {
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly opts: OpenCodeClientOptions) {
    this.fetchImpl = opts.fetch ?? fetch;
  }

  /** Versão do servidor (GET /api/info, sem envelope). */
  async info(): Promise<{ version: string }> {
    const body = (await (await this.get('/api/info')).json()) as { version?: unknown };
    return { version: typeof body.version === 'string' ? body.version : '?' };
  }

  /** Ids das sessões com um turno rodando agora (GET /api/session/active: { data: { [id]: { type: 'running' } } }). */
  async activeIds(): Promise<string[]> {
    const body = (await (await this.get('/api/session/active')).json()) as { data?: Record<string, unknown> };
    return Object.keys(body.data ?? {});
  }

  /** As sessões mais novas (GET /api/session), da primeira página. */
  async recentSessions(limit: number): Promise<OpenCodeSessionInfo[]> {
    const body = (await (await this.get('/api/session', { limit: String(limit), order: 'desc' })).json()) as { data?: unknown };
    return Array.isArray(body.data) ? (body.data as OpenCodeSessionInfo[]) : [];
  }

  /** Uma sessão pelo id; undefined se o servidor não a conhece (404). */
  async session(id: string): Promise<OpenCodeSessionInfo | undefined> {
    try {
      const body = (await (await this.get(`/api/session/${encodeURIComponent(id)}`)).json()) as { data?: OpenCodeSessionInfo };
      return body.data;
    } catch (err) {
      if (err instanceof OpenCodeHttpError && err.status === 404) return undefined;
      throw err;
    }
  }

  /** Abre o stream SSE de /api/event (resolve com o corpo quando o servidor responde). */
  async openEvents(signal: AbortSignal): Promise<ReadableStream<Uint8Array>> {
    const res = await this.get('/api/event', undefined, { signal, accept: 'text/event-stream', timeout: false });
    if (!res.body) throw new Error(tr('resposta sem corpo'));
    return res.body;
  }

  /**
   * As mensagens da sessão, da mais nova para a mais antiga (GET /api/session/:id/message). É a conversa inteira que o
   * terminal mostra e que o detalhe da última mensagem usa; o servidor devolve no máximo `limit`.
   */
  async messages(id: string, limit = 200): Promise<OpenCodeMessage[]> {
    const res = await this.get(`/api/session/${encodeURIComponent(id)}/message`, { limit: String(limit) });
    const body = (await res.json()) as { data?: unknown };
    return Array.isArray(body.data) ? (body.data as OpenCodeMessage[]) : [];
  }

  /** Cria uma sessão nova numa pasta (POST /api/session). Sem título, o servidor batiza com o começo do pedido. */
  async createSession(input: { directory: string; title?: string }): Promise<OpenCodeSessionInfo> {
    const res = await this.send('POST', '/api/session', {
      location: { directory: input.directory },
      ...(input.title ? { title: input.title } : {}),
    });
    const body = (await res.json()) as { data?: OpenCodeSessionInfo };
    if (!body.data?.id) throw new Error(tr('o OpenCode não devolveu a sessão criada'));
    return body.data;
  }

  /** Manda um prompt na sessão e já começa o turno (resume: true; o padrão do servidor seria só enfileirar). */
  async prompt(id: string, input: { text: string; files?: readonly OpenCodePromptFile[] }): Promise<void> {
    await this.send('POST', `/api/session/${encodeURIComponent(id)}/prompt`, {
      text: input.text,
      ...(input.files?.length ? { files: input.files } : {}),
      resume: true,
    });
  }

  /** Interrompe o turno em andamento (POST /api/session/:id/interrupt). Devolve se havia um turno para interromper. */
  async interrupt(id: string): Promise<boolean> {
    const res = await this.send('POST', `/api/session/${encodeURIComponent(id)}/interrupt`);
    const body = (await res.json().catch(() => ({}))) as { interrupted?: unknown };
    return body.interrupted === true;
  }

  /** Arquiva a sessão (PATCH /api/session/:id): sai do escritório e do histórico; a conversa fica guardada. */
  async archive(id: string): Promise<void> {
    await this.send('PATCH', `/api/session/${encodeURIComponent(id)}`, { archived: true });
  }

  private async get(path: string, query?: Record<string, string>, o: { signal?: AbortSignal; accept?: string; timeout?: boolean } = {}): Promise<Response> {
    return this.request('GET', path, { query, ...o });
  }

  /** POST/PATCH com corpo JSON (as ações do usuário: sessão nova, prompt, interrupção, arquivar). */
  private async send(method: 'POST' | 'PATCH' | 'DELETE', path: string, body?: unknown, o: { signal?: AbortSignal; timeout?: boolean } = {}): Promise<Response> {
    return this.request(method, path, { ...o, body });
  }

  private async request(
    method: string,
    path: string,
    o: { query?: Record<string, string>; body?: unknown; signal?: AbortSignal; accept?: string; timeout?: boolean } = {},
  ): Promise<Response> {
    const url = new URL(path, this.opts.url);
    for (const [k, v] of Object.entries(o.query ?? {})) url.searchParams.set(k, v);
    const headers: Record<string, string> = { Accept: o.accept ?? 'application/json' };
    if (o.body !== undefined) headers['Content-Type'] = 'application/json';
    if (this.opts.password !== undefined) headers.Authorization = `Basic ${Buffer.from(`opencode:${this.opts.password}`).toString('base64')}`;
    const timeout = o.timeout === false ? undefined : AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    const signal = o.signal && timeout ? AbortSignal.any([o.signal, timeout]) : (o.signal ?? timeout);
    const res = await this.fetchImpl(url, {
      method,
      headers,
      ...(o.body !== undefined ? { body: JSON.stringify(o.body) } : {}),
      ...(signal ? { signal } : {}),
    });
    if (!res.ok) {
      // O corpo costuma trazer { message }: só o começo, e nunca o eco de credenciais.
      const detail = await res.text().catch(() => '');
      throw new OpenCodeHttpError(res.status, detail.replace(/\s+/g, ' ').trim().slice(0, 200));
    }
    return res;
  }
}

/**
 * Lê um stream SSE e chama `onEvent` com o JSON de cada `data:` (comentários, como o heartbeat, e linhas `event:`/`id:`
 * são ignorados; JSON inválido também). Resolve quando o stream acaba; lança se ficar mudo por `stallMs`.
 */
export async function readSse(body: ReadableStream<Uint8Array>, onEvent: (data: unknown) => void, stallMs: number): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  try {
    for (;;) {
      const chunk = await readWithStall(reader, stallMs);
      if (chunk.done) return;
      buf += decoder.decode(chunk.value, { stream: true }).replace(/\r\n?/g, '\n');
      let end: number;
      while ((end = buf.indexOf('\n\n')) >= 0) {
        const block = buf.slice(0, end);
        buf = buf.slice(end + 2);
        const data = block
          .split('\n')
          .filter((line) => line.startsWith('data:'))
          .map((line) => line.slice(5).replace(/^ /, ''))
          .join('\n');
        if (!data) continue;
        let parsed: unknown;
        try {
          parsed = JSON.parse(data);
        } catch {
          continue;
        }
        onEvent(parsed);
      }
      if (buf.length > MAX_EVENT_CHARS) throw new Error(tr('evento grande demais'));
    }
  } finally {
    reader.cancel().catch(() => undefined);
  }
}

async function readWithStall(reader: ReadableStreamDefaultReader<Uint8Array>, stallMs: number): Promise<ReadableStreamReadResult<Uint8Array>> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const read = reader.read();
  // Se o stall ganhar a corrida, a leitura pendente é descartada com o cancel do finally de readSse.
  read.catch(() => undefined);
  const stalled = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new OpenCodeStallError()), stallMs);
    timer.unref?.();
  });
  try {
    return await Promise.race([read, stalled]);
  } finally {
    clearTimeout(timer);
  }
}
