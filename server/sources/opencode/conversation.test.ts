// A conversa do OpenCode no terminal: o mapeamento das mensagens para as TerminalEntry do Claude Code (texto,
// raciocínio, ferramenta e resultado, com ids estáveis) e o leitor incremental (init/poll) contra o servidor simulado.
import { describe, expect, it } from 'vitest';
import { setQuiet } from '../../log';
import { FakeOpenCode } from '../../test/opencode-fake';
import { OpenCodeClient } from './client';
import { openCodeEntries, OpenCodeConversation } from './conversation';

setQuiet(true);

const SESSION = 'ses_teste';

describe('openCodeEntries', () => {
  it('prompt, ferramenta, resultado e o texto do assistente só quando o turno termina', () => {
    // Da mais nova para a mais antiga, como o servidor devolve.
    const entries = openCodeEntries([
      { id: 'm3', type: 'assistant', finish: 'completed', time: { created: 300 }, content: [{ id: 'p3', type: 'text', text: 'Pronto.' }] },
      {
        id: 'm2',
        type: 'assistant',
        finish: 'completed',
        time: { created: 200 },
        content: [
          { id: 'p1', type: 'tool', name: 'bash', state: { status: 'completed', input: { command: 'ls -la' }, content: [{ type: 'text', text: 'a.txt\nb.txt' }] } },
          { id: 'p2', type: 'reasoning', text: 'Vou listar a pasta.' },
        ],
      },
      { id: 'm1', type: 'user', time: { created: 100 }, text: 'Liste a pasta.' },
      { id: 'm0', type: 'idle', time: { created: 50 } },
    ]);
    expect(entries.map((e) => [e.kind, e.id])).toEqual([
      ['user', 'oc:m1'],
      ['tool', 'oc:p1'],
      ['result', 'oc:p1:r'],
      ['thinking', 'oc:m2:r1'],
      ['assistant', 'oc:m3:t0'],
    ]);
    expect(entries[1]).toMatchObject({ kind: 'tool', tool: 'Bash', input: 'ls -la', inputKind: 'command' });
    expect(entries[2]).toMatchObject({ kind: 'result', toolUseId: 'oc:p1', text: 'a.txt\nb.txt' });
    expect(entries[4]).toMatchObject({ kind: 'assistant', text: 'Pronto.' });
  });

  it('mensagem ainda rodando: texto e raciocínio não entram, mas a ferramenta sim (e o resultado só ao terminar)', () => {
    const running = openCodeEntries([
      {
        id: 'm1',
        type: 'assistant',
        time: { created: 100 },
        content: [
          { id: 'p1', type: 'tool', name: 'read', state: { status: 'running', input: { filePath: '/p/a.txt' } } },
          { id: 'p2', type: 'text', text: 'texto parcial' },
          { id: 'p3', type: 'reasoning', text: 'pensando' },
        ],
      },
    ]);
    expect(running.map((e) => e.kind)).toEqual(['tool']);
    const done = openCodeEntries([
      {
        id: 'm1',
        type: 'assistant',
        finish: 'completed',
        time: { created: 100 },
        content: [{ id: 'p1', type: 'tool', name: 'read', state: { status: 'error', input: { filePath: '/p/a.txt' }, error: { message: 'sem permissão' } } }],
      },
    ]);
    expect(done.map((e) => e.kind)).toEqual(['tool', 'result']);
    expect(done[1]).toMatchObject({ kind: 'result', toolUseId: 'oc:p1', error: true, text: 'sem permissão' });
  });
});

describe('OpenCodeConversation', () => {
  it('init com a conversa recente e poll só com o que é novo', async () => {
    const fake = new FakeOpenCode();
    await fake.start();
    try {
      fake.sessions.set(SESSION, { id: SESSION, directory: '/p', created: 1, updated: 1 });
      fake.addMessage(SESSION, { id: 'm1', type: 'user', time: { created: 100 }, text: 'Oi' });
      const client = new OpenCodeClient({ url: fake.url });
      const conv = new OpenCodeConversation({ client, sessionId: SESSION, agentId: 'agente', limit: 50 });

      const init = await conv.load();
      expect(init.agentId).toBe('agente');
      expect(init.entries.map((e) => e.id)).toEqual(['oc:m1']);

      // Nada mudou: poll vazio.
      expect(await conv.poll()).toEqual({ append: [] });

      fake.addMessage(SESSION, {
        id: 'm2',
        type: 'assistant',
        finish: 'completed',
        time: { created: 200 },
        content: [{ id: 'p1', type: 'text', text: 'Olá' }],
      });
      expect((await conv.poll()).append.map((e) => e.id)).toEqual(['oc:m2:t0']);
      // O mesmo poll de novo não repete.
      expect((await conv.poll()).append).toEqual([]);
    } finally {
      await fake.stop();
    }
  });

  it('init limitado às últimas entradas, marcando truncated', async () => {
    const fake = new FakeOpenCode();
    await fake.start();
    try {
      fake.sessions.set(SESSION, { id: SESSION, directory: '/p', created: 1, updated: 1 });
      for (let i = 1; i <= 5; i++) fake.addMessage(SESSION, { id: `m${i}`, type: 'user', time: { created: i }, text: `pedido ${i}` });
      const conv = new OpenCodeConversation({ client: new OpenCodeClient({ url: fake.url }), sessionId: SESSION, agentId: 'a', limit: 50, initEntries: 3 });
      const init = await conv.load();
      expect(init.entries.map((e) => e.id)).toEqual(['oc:m3', 'oc:m4', 'oc:m5']);
      expect(init.truncated).toBe(true);
    } finally {
      await fake.stop();
    }
  });
});
