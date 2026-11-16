// Mensagens ao agy (Antigravity CLI): o servidor enfileira, o auxiliar do host busca em POST
// /api/antigravity/bridge/poll e confirma em /ack; entrega por tmux só no pane do agy interativo da conversa (achado
// pelo processo, como no Encerrar). Fase headless do runner não tem pane: falha com o motivo, sem cair em outro tmux.
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { findTmuxTarget } from '../../scripts/codex-bridge';
import { AccountsService } from '../accounts/service';
import { createApiHandler } from '../http/app';
import { createRequestGuard } from '../http/guard';
import { Hub } from '../http/sse';
import { setQuiet } from '../log';
import { createMessageRoutes } from '../messages/http';
import { MessageRegistry } from '../messages/registry';
import { NameStore } from '../model/names';
import { Office } from '../model/office';
import { tempDir } from './fixtures';
import { request } from './permission-server';

setQuiet(true);

const SES = '1860b7ff-020a-4907-8d44-6000ecb598e5';
const A = `antigravity:${SES}`;

describe('findTmuxTarget', () => {
  // árvore: tmux pane %3 (pid 100) → shell 200 → agy 300; pane %7 (pid 900) é outra sessão (ex.: coordenadora Claude)
  const parents: Record<number, number> = { 300: 200, 200: 100, 100: 1 };
  const panes = () => '%3\t100\n%7\t900\n';

  it('acha o pane subindo pelos pais do processo do agy da conversa', () => {
    expect(findTmuxTarget(SES, { findAgy: () => ({ pid: 300 }), panes, parentOf: (p) => parents[p] })).toEqual({ target: '%3' });
  });

  it('agy sem pane (fora do tmux) não cai em outro tmux', () => {
    const r = findTmuxTarget(SES, { findAgy: () => ({ pid: 300 }), panes: () => '%7\t900\n', parentOf: (p) => parents[p] });
    expect(r).toEqual({ error: expect.stringContaining('tmux') });
  });

  it('conversa sem agy interativo (fase headless do runner) devolve o motivo', () => {
    const r = findTmuxTarget(SES, { findAgy: () => ({ error: 'o agy dessa conversa não está rodando neste computador' }), panes });
    expect('error' in r && r.error).toMatch(/headless/);
  });
});

describe('rotas /api/antigravity/bridge', () => {
  let close: (() => Promise<void>) | undefined;
  const late: { office?: Office } = {};
  afterEach(async () => {
    await close?.();
    close = undefined;
  });

  async function serve() {
    const tmp = tempDir();
    const reg: { registry?: MessageRegistry } = {};
    const office = new Office({
      names: new NameStore(null),
      version: 't',
      startedAt: Date.now(),
      accounts: () => [],
      sources: () => [],
      accountName: () => undefined,
      messages: () => reg.registry?.reachable() ?? new Set(),
    });
    late.office = office;
    const hub = new Hub(office, { throttleMs: 10 });
    const registry = new MessageRegistry({ office });
    reg.registry = registry;
    const accounts = new AccountsService({ dirs: [], home: tmp.dir, env: {}, onChange: () => {} });
    const api = createApiHandler({ office, hub, accounts, sources: () => [], version: 't', inDocker: false, terminal: true, messages: createMessageRoutes(registry) });
    const guard = createRequestGuard({ allowedHosts: new Set(['habblaud.lan']) });
    const server = http.createServer((req, res) => {
      if (guard(req, res)) return;
      if (!api(req, res, new URL(req.url ?? '/', 'http://x'))) res.writeHead(404).end();
    });
    await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
    office.addMain({ id: A, provider: 'antigravity', account: 'antigravity', sessionId: SES, cwd: '/p/loja', role: 'Agente principal', startedAt: Date.now(), status: 'idle' });
    close = () =>
      new Promise((ok) => {
        hub.stop();
        server.closeAllConnections();
        server.close(() => {
          tmp.cleanup();
          ok();
        });
      });
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  it('página manda, o auxiliar busca e confirma, a página vê entregue', async () => {
    const base = await serve();
    const sent = await request(base, '/api/messages', { method: 'POST', body: { agentId: A, text: 'oi agy' } });
    expect(sent.status).toBe(201);
    const id = (sent.json as { id: string }).id;
    const polled = await request(base, '/api/antigravity/bridge/poll', { method: 'POST', body: {} });
    expect(polled.status).toBe(200);
    expect((polled.json as { messages: Array<{ id: string; sessionId: string; text: string }> }).messages).toMatchObject([{ id, sessionId: SES, text: 'oi agy' }]);
    const ack = await request(base, '/api/antigravity/bridge/ack', { method: 'POST', body: { results: [{ id, ok: true }] } });
    expect(ack.json).toEqual({ ok: true });
    expect(((await request(base, `/api/messages/${id}`)).json as { status: string }).status).toBe('delivered');
  });

  it('snapshot: agy interativo recebe mensagem; fase do runner (headless) não', async () => {
    const base = await serve();
    const snap = async () => ((await request(base, '/api/snapshot')).json as { agents: Array<{ id: string; canMessage?: boolean }> }).agents.find((a) => a.id === A);
    expect((await snap())?.canMessage).toBe(true);
    late.office!.setPipelinePhase(A, 'dev');
    expect((await snap())?.canMessage).toBeFalsy();
  });

  it('405 fora do POST e 403 com Host que não é local', async () => {
    const base = await serve();
    for (const path of ['/api/antigravity/bridge/poll', '/api/antigravity/bridge/ack']) {
      expect((await request(base, path)).status, path).toBe(405);
      const r = await request(base, path, { method: 'POST', body: { results: [] }, headers: { Host: 'habblaud.lan' } });
      expect(r.status, path).toBe(403);
    }
  });
});

describe('Encerrar agy que já não roda (fantasma)', () => {
  it('auxiliar diz gone: o pedido conta como encerrado e o escritório tira o agente', async () => {
    const { StopService } = await import('../spawn/stop');
    const gone: string[] = [];
    const stop = new StopService({ onGone: (sid) => gone.push(sid) });
    stop.poll();
    const r = stop.submit(SES, 'antigravity');
    if (!('stop' in r)) throw new Error('sem pedido');
    stop.poll();
    stop.ack({ results: [{ id: r.stop.id, ok: false, error: 'não está rodando', gone: true }] });
    expect(stop.get(r.stop.id)?.status).toBe('stopped');
    expect(gone).toEqual([SES]);
  });

  it('Claude com gone não sai por isso (só agy)', async () => {
    const { StopService } = await import('../spawn/stop');
    const gone: string[] = [];
    const stop = new StopService({ onGone: (sid) => gone.push(sid) });
    stop.poll();
    const r = stop.submit(SES);
    if (!('stop' in r)) throw new Error('sem pedido');
    stop.poll();
    stop.ack({ results: [{ id: r.stop.id, ok: false, error: 'x', gone: true }] });
    expect(stop.get(r.stop.id)?.status).toBe('failed');
    expect(gone).toEqual([]);
  });
});
