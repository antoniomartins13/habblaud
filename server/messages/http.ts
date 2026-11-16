// Rotas das mensagens pelo escritório. A trava (recurso ligado + Host local) já foi conferida em http/app.ts; o
// guard (http/guard.ts) já exigiu JSON e Origin local nos POST (contra CSRF).
//
//   POST /api/messages          (página)  {agentId, text}: 201 OutboxMessage (queued) | 400 | 404 | 409 | 429
//   GET  /api/messages/:id      (página)  situação da mensagem: 200 OutboxMessage | 404
//   POST /api/mod/inbox         (plugin)  {session, account?}: 200 {messages: InboxMessage[]} (e marca a presença)
//   POST /api/mod/inbox/ack     (plugin)  {session, results: [{id, ok, error?}]}: 200 {ok: true}
//   POST /api/codex/bridge/poll (auxiliar do Codex no host, npm run codex:bridge)
//                                         {}: 200 {messages: [{id, account, codexHome, thread, text}]} (marca a presença)
//   POST /api/codex/bridge/ack  (auxiliar) {results: [{id, ok, error?}]}: 200 {ok: true}
//   POST /api/opencode/bridge/poll (plugin do OpenCode) {session}: 200 {messages: [{id, text}]} (só as da sessão; marca a presença)
//   POST /api/opencode/bridge/ack  (plugin) {session, results: [{id, ok, error?}]}: 200 {ok: true}
//   POST /api/host/msgfiles/poll   (auxiliar do host) {}: 200 {jobs: [{id, files: [{name, type, data}]}]}
//   POST /api/host/msgfiles/ack    (auxiliar) {results: [{id, ok, paths?, error?}]}: 200 {ok: true}
//   POST /api/messages aceita também `attachments: [id]` (ids de POST /api/spawn/attachments): os arquivos são
//   gravados no computador (messages/files.ts) e os caminhos vão no fim do texto.
import type { IncomingMessage, ServerResponse } from 'node:http';
import { HttpError, readJson, sendJson } from '../http/app';
import { InvalidRequest, MAX_OPEN, type MessageRegistry } from './registry';
import type { MessageFiles } from './files';
import { promptWithAttachments } from '../spawn/attachments';
import { tr } from '../../shared/i18n';

const ITEM = /^\/api\/messages\/([^/]+)$/;

function methodNotAllowed(res: ServerResponse, allow: string): void {
  res.setHeader('Allow', allow);
  sendJson(res, 405, { error: tr('método não permitido') });
}

function fail(res: ServerResponse, err: unknown): void {
  if (res.headersSent) return void res.destroy();
  if (err instanceof HttpError) sendJson(res, err.status, { error: err.message });
  else if (err instanceof InvalidRequest) sendJson(res, 400, { error: err.message });
  else sendJson(res, 500, { error: tr('erro interno') });
}

export function createMessageRoutes(registry: MessageRegistry, files?: MessageFiles): (req: IncomingMessage, res: ServerResponse, path: string) => void {
  const send = async (req: IncomingMessage, res: ServerResponse) => {
    let body = await readJson(req);
    const ids = body && typeof body === 'object' ? (body as { attachments?: unknown }).attachments : undefined;
    if (ids !== undefined && !(Array.isArray(ids) && !ids.length)) {
      if (!files) return sendJson(res, 400, { error: tr('anexos desligados') });
      const b = body as { agentId?: unknown; text?: unknown };
      // Antes de gravar: o agente recebe mensagens agora (senão os arquivos ficariam no disco à toa).
      if (typeof b.agentId !== 'string' || !registry.canMessage(b.agentId)) return sendJson(res, 409, { error: tr('este agente não recebe mensagens agora') });
      const paths = await files.prepare(ids, b.agentId);
      if ('error' in paths) return sendJson(res, 400, { error: paths.error });
      body = { agentId: b.agentId, text: promptWithAttachments(typeof b.text === 'string' ? b.text : '', paths) };
    } else if (body && typeof body === 'object' && 'attachments' in body) {
      const { attachments: _drop, ...rest } = body as Record<string, unknown>;
      body = rest;
    }
    const r = registry.send(body);
    if ('message' in r) return sendJson(res, 201, r.message);
    switch (r.error) {
      case 'not-found':
        return sendJson(res, 404, { error: tr('agente desconhecido: ele já saiu do escritório?') });
      case 'unavailable':
        return sendJson(res, 409, { error: r.reason });
      case 'too-many':
        return sendJson(res, 429, { error: tr('já há {0} mensagens esperando a entrega para este agente: espere a sessão buscar', [MAX_OPEN]) });
    }
  };

  const inbox = async (req: IncomingMessage, res: ServerResponse) => {
    sendJson(res, 200, { messages: registry.inbox(await readJson(req)) });
  };

  const ack = async (req: IncomingMessage, res: ServerResponse) => {
    registry.ack(await readJson(req));
    sendJson(res, 200, { ok: true });
  };

  const codexPoll = async (req: IncomingMessage, res: ServerResponse) => {
    sendJson(res, 200, { messages: registry.codexPoll(await readJson(req)) });
  };

  const codexAck = async (req: IncomingMessage, res: ServerResponse) => {
    registry.codexAck(await readJson(req));
    sendJson(res, 200, { ok: true });
  };

  const opencodePoll = async (req: IncomingMessage, res: ServerResponse) => {
    sendJson(res, 200, { messages: registry.opencodePoll(await readJson(req)) });
  };

  const opencodeAck = async (req: IncomingMessage, res: ServerResponse) => {
    registry.opencodeAck(await readJson(req));
    sendJson(res, 200, { ok: true });
  };

  const antigravityPoll = async (req: IncomingMessage, res: ServerResponse) => {
    sendJson(res, 200, { messages: registry.antigravityPoll(await readJson(req)) });
  };

  const antigravityAck = async (req: IncomingMessage, res: ServerResponse) => {
    registry.antigravityAck(await readJson(req));
    sendJson(res, 200, { ok: true });
  };

  const post = (req: IncomingMessage, res: ServerResponse, handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>) => {
    if ((req.method ?? 'GET') !== 'POST') return methodNotAllowed(res, 'POST');
    handler(req, res).catch((err) => fail(res, err));
  };

  return (req, res, path) => {
    if (path === '/api/messages') return post(req, res, send);
    if (path === '/api/mod/inbox') return post(req, res, inbox);
    if (path === '/api/mod/inbox/ack') return post(req, res, ack);
    if (path === '/api/codex/bridge/poll') return post(req, res, codexPoll);
    if (path === '/api/codex/bridge/ack') return post(req, res, codexAck);
    if (path === '/api/opencode/bridge/poll') return post(req, res, opencodePoll);
    if (path === '/api/opencode/bridge/ack') return post(req, res, opencodeAck);
    if (path === '/api/host/msgfiles/poll') {
      if (!files) return sendJson(res, 404, { error: tr('rota desconhecida') });
      return post(req, res, async (_q, r) => sendJson(r, 200, { jobs: files.poll() }));
    }
    if (path === '/api/host/msgfiles/ack') {
      if (!files) return sendJson(res, 404, { error: tr('rota desconhecida') });
      return post(req, res, async (q, r) => {
        files.ack(await readJson(q));
        sendJson(r, 200, { ok: true });
      });
    }
    if (path === '/api/antigravity/bridge/poll') return post(req, res, antigravityPoll);
    if (path === '/api/antigravity/bridge/ack') return post(req, res, antigravityAck);
    const m = ITEM.exec(path);
    if (!m) return sendJson(res, 404, { error: tr('rota desconhecida') });
    const method = req.method ?? 'GET';
    if (method !== 'GET' && method !== 'HEAD') return methodNotAllowed(res, 'GET');
    let id: string;
    try {
      id = decodeURIComponent(m[1]);
    } catch {
      return sendJson(res, 400, { error: tr('id inválido') });
    }
    const msg = registry.get(id);
    if (msg) sendJson(res, 200, msg);
    else sendJson(res, 404, { error: tr('mensagem desconhecida: ela já foi resolvida há mais de 10 min ou o Habblaud reiniciou') });
  };
}
