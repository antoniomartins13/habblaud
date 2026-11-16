// Anexos das mensagens pelo escritório (imagem colada na caixa): os arquivos sobem para o depósito do Novo agente,
// são gravados no computador (pelo servidor no modo Node, pelo auxiliar do host no Docker) e a mensagem leva os
// caminhos no fim do texto. Dados sintéticos; rotas de verdade numa porta local.
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { msgFilesRound, type Post } from '../../scripts/codex-bridge';
import { AccountsService } from '../accounts/service';
import { createApiHandler } from '../http/app';
import { createRequestGuard } from '../http/guard';
import { Hub } from '../http/sse';
import { setQuiet } from '../log';
import { MessageFiles, sessionFolder } from '../messages/files';
import { createMessageRoutes } from '../messages/http';
import { MessageRegistry } from '../messages/registry';
import { NameStore } from '../model/names';
import { Office } from '../model/office';
import { AttachmentStore, type Attachment } from '../spawn/attachments';
import { tempDir } from './fixtures';
import { request } from './permission-server';

setQuiet(true);

const PNG = { name: 'print.png', type: 'image/png', data: Buffer.from('png-falso') };
const SES = '1860b7ff-020a-4907-8d44-6000ecb598e5';
const A = `antigravity:${SES}`;

describe('MessageFiles', () => {
  it('modo Node: grava direto e devolve os caminhos', async () => {
    const store = new AttachmentStore();
    const put = store.put(PNG) as { id: string };
    const seen: Attachment[][] = [];
    const files = new MessageFiles({ store, direct: true, writeFiles: (_id, f) => (seen.push([...f]), ['/home/x/.habblaud/attachments/a/print.png']) });
    expect(await files.prepare([put.id])).toEqual(['/home/x/.habblaud/attachments/a/print.png']);
    expect(seen[0]![0]!.data.toString()).toBe('png-falso');
    // cada anexo serve uma vez só
    expect(await files.prepare([put.id])).toEqual({ error: expect.any(String) });
  });

  it('Docker: o auxiliar busca, grava e confirma; sem resposta, erro no prazo', async () => {
    const store = new AttachmentStore();
    const files = new MessageFiles({ store, direct: false, timeoutMs: 50 });
    const p = files.prepare([(store.put(PNG) as { id: string }).id]);
    await Promise.resolve();
    const jobs = files.poll();
    expect(jobs).toHaveLength(1);
    expect(Buffer.from(jobs[0]!.files[0]!.data, 'base64').toString()).toBe('png-falso');
    expect(files.poll()).toEqual([]);
    files.ack({ results: [{ id: jobs[0]!.id, ok: true, paths: ['/h/print.png'] }] });
    expect(await p).toEqual(['/h/print.png']);

    const late = files.prepare([(store.put(PNG) as { id: string }).id]);
    expect(await late).toEqual({ error: expect.stringContaining('auxiliar') });
  });

  it('auxiliar: caminho relativo ou quantidade errada não vale', async () => {
    const store = new AttachmentStore();
    const files = new MessageFiles({ store, direct: false, timeoutMs: 1000 });
    const p = files.prepare([(store.put(PNG) as { id: string }).id]);
    await Promise.resolve();
    const [job] = files.poll();
    files.ack({ results: [{ id: job!.id, ok: true, paths: ['relativo.png'] }] });
    expect(await p).toEqual({ error: expect.any(String) });
  });
});

describe('pasta por sessão', () => {
  it('sessionFolder: <Nome>-<sessão8>, sem acento nem separador', () => {
    expect(sessionFolder('Noemi', 'f443e520-f36c-4fff-9d48-b850a898a537')).toBe('Noemi-f443e520');
    expect(sessionFolder('Flávia', '62db5fc0-15f2')).toBe('Flavia-62db5fc0');
    expect(sessionFolder('../../etc', undefined)).toBe('etc');
    expect(sessionFolder(undefined, undefined)).toBeUndefined();
  });

  it('o trabalho do auxiliar leva a pasta do agente', async () => {
    const store = new AttachmentStore();
    const files = new MessageFiles({ store, direct: false, timeoutMs: 1000, folderOf: () => 'Noemi-f443e520' });
    const p = files.prepare([(store.put(PNG) as { id: string }).id], 'claude:x');
    await Promise.resolve();
    const [job] = files.poll();
    expect(job!.folder).toBe('Noemi-f443e520');
    files.ack({ results: [{ id: job!.id, ok: true, paths: ['/h/Noemi-f443e520/a/print.png'] }] });
    expect(await p).toEqual(['/h/Noemi-f443e520/a/print.png']);
  });
});

describe('msgFilesRound (auxiliar do host)', () => {
  it('pasta da sessão segura vai para a gravação; com "..", fica na raiz', async () => {
    const seen: Array<string | undefined> = [];
    for (const folder of ['Noemi-f443e520', '../fora', 'a/b']) {
      const post: Post = async (path) => (path === '/api/host/msgfiles/poll' ? { status: 200, json: { jobs: [{ id: 'j', folder, files: [{ name: 'x.png', type: 'image/png', data: PNG.data.toString('base64') }] }] } } : { status: 200, json: {} });
      await msgFilesRound(post, () => {}, (_id, _f, d) => (seen.push(d), ['/h/x.png']));
    }
    expect(seen).toEqual(['Noemi-f443e520', undefined, undefined]);
  });

  it('grava os anexos do trabalho e devolve os caminhos', async () => {
    const calls: Array<[string, unknown]> = [];
    const post: Post = async (path, body) => {
      calls.push([path, body]);
      if (path === '/api/host/msgfiles/poll') return { status: 200, json: { jobs: [{ id: 'j1', files: [{ name: '../x.png', type: 'image/png', data: PNG.data.toString('base64') }] }] } };
      return { status: 200, json: { ok: true } };
    };
    const r = await msgFilesRound(post, () => {}, (id, f) => f.map((x) => `/h/${id}/${x.name}`));
    expect(r.state).toBe('ok');
    expect(calls[1]).toEqual(['/api/host/msgfiles/ack', { results: [{ id: 'j1', ok: true, paths: ['/h/j1/x.png'] }] }]);
  });
});

describe('POST /api/messages com anexos', () => {
  let close: (() => Promise<void>) | undefined;
  afterEach(async () => {
    await close?.();
    close = undefined;
  });

  async function serve(files?: MessageFiles) {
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
    const hub = new Hub(office, { throttleMs: 10 });
    const registry = new MessageRegistry({ office });
    reg.registry = registry;
    const accounts = new AccountsService({ dirs: [], home: tmp.dir, env: {}, onChange: () => {} });
    const api = createApiHandler({ office, hub, accounts, sources: () => [], version: 't', inDocker: false, terminal: true, messages: createMessageRoutes(registry, files) });
    const guard = createRequestGuard({ allowedHosts: new Set(['habblaud.lan']) });
    const server = http.createServer((req, res) => {
      if (guard(req, res)) return;
      if (!api(req, res, new URL(req.url ?? '/', 'http://x'))) res.writeHead(404).end();
    });
    await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
    office.addMain({ id: A, provider: 'antigravity', account: 'antigravity', sessionId: SES, cwd: '/p', role: 'Agente principal', startedAt: Date.now(), status: 'idle' });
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

  it('só imagem (texto vazio): a mensagem leva o caminho gravado', async () => {
    const store = new AttachmentStore();
    const id = (store.put(PNG) as { id: string }).id;
    const base = await serve(new MessageFiles({ store, direct: true, writeFiles: () => ['/h/print.png'] }));
    const sent = await request(base, '/api/messages', { method: 'POST', body: { agentId: A, text: '', attachments: [id] } });
    expect(sent.status).toBe(201);
    const polled = (await request(base, '/api/antigravity/bridge/poll', { method: 'POST', body: {} })).json as { messages: Array<{ text: string }> };
    expect(polled.messages[0]!.text).toContain('/h/print.png');
  });

  it('sem depósito de anexos: 400; agente desconhecido: 409 sem gravar nada', async () => {
    const base = await serve();
    expect((await request(base, '/api/messages', { method: 'POST', body: { agentId: A, text: 'oi', attachments: ['x'] } })).status).toBe(400);
    await close?.();
    const store = new AttachmentStore();
    const id = (store.put(PNG) as { id: string }).id;
    let wrote = false;
    const base2 = await serve(new MessageFiles({ store, direct: true, writeFiles: () => ((wrote = true), ['/h/a.png']) }));
    expect((await request(base2, '/api/messages', { method: 'POST', body: { agentId: 'antigravity:outro', text: 'oi', attachments: [id] } })).status).toBe(409);
    expect(wrote).toBe(false);
  });
});
