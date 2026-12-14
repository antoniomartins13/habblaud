// Funções puras de scripts/opencode-install.ts e a montagem do OpenCode no override do Compose (importar os módulos
// não instala nem sobe nada).
import { describe, expect, it } from 'vitest';
import { join } from 'node:path';
import { buildUnit, installedEndpoint, isOurUnit, MARK, passwordEnvText, SERVICE_NAME, userUnitDir } from '../../scripts/opencode-install';
import { CONTAINER_OPENCODE_PASSWORD, containerOpenCodeUrl, renderOverride } from '../../scripts/docker-up-mounts';

const unit = (extra: Partial<Parameters<typeof buildUnit>[0]> = {}) =>
  buildUnit({ opencodePath: '/home/ana/.nvm/versions/node/v24.22.0/bin/opencode', envFile: '/home/ana/.habblaud/opencode-serve.env', host: '172.17.0.1', port: 4096, ...extra });

describe('opencode-install', () => {
  it('a unit leva a marca, o caminho do opencode, o EnvironmentFile e o endereço; nunca a senha', () => {
    const text = unit();
    expect(text.startsWith(`${MARK}\n`)).toBe(true);
    expect(isOurUnit(text)).toBe(true);
    expect(text).toContain('EnvironmentFile=/home/ana/.habblaud/opencode-serve.env');
    expect(text).toContain('ExecStart="/home/ana/.nvm/versions/node/v24.22.0/bin/opencode" serve --hostname "172.17.0.1" --port 4096');
    expect(text).toContain('Restart=always');
    expect(text).not.toContain('OPENCODE_SERVER_PASSWORD=');
    expect(SERVICE_NAME).toBe('opencode-serve.service');
  });

  it('a unit escapa % (especificador do systemd) e recusa quebra de linha e porta inválida', () => {
    const text = unit({ opencodePath: '/home/an%a/bin/opencode', envFile: '/home/ana/%h/opencode-serve.env', host: '10.0.0.1' });
    expect(text).toContain('EnvironmentFile=/home/ana/%%h/opencode-serve.env');
    expect(text).toContain('ExecStart="/home/an%%a/bin/opencode"');
    expect(() => unit({ host: '172.17.0.1\nExecStartPre=/bin/false' })).toThrow();
    expect(() => unit({ port: 0 })).toThrow();
  });

  it('o EnvironmentFile tem só a senha (com aspa simples quando precisa)', () => {
    expect(passwordEnvText('abc123_-')).toBe('OPENCODE_SERVER_PASSWORD=abc123_-\n');
    expect(() => passwordEnvText("a b'c")).toThrow();
    expect(() => passwordEnvText('a\nb')).toThrow();
    expect(() => passwordEnvText('  ')).toThrow();
  });

  it('lê o endereço de volta da unit', () => {
    expect(installedEndpoint(unit())).toEqual({ host: '172.17.0.1', port: 4096 });
    expect(installedEndpoint(unit({ host: '127.0.0.1', port: 5000 }))).toEqual({ host: '127.0.0.1', port: 5000 });
    expect(installedEndpoint('[Service]\nExecStart=opencode serve')).toBeUndefined();
  });

  it('a pasta das units respeita XDG_CONFIG_HOME', () => {
    expect(userUnitDir({}, '/home/ana')).toBe(join('/home/ana', '.config', 'systemd', 'user'));
    expect(userUnitDir({ XDG_CONFIG_HOME: '/x' }, '/home/ana')).toBe(join('/x', 'systemd', 'user'));
  });
});

describe('OpenCode no container', () => {
  it('o localhost do host vira host.docker.internal (o Compose já declara extra_hosts)', () => {
    expect(containerOpenCodeUrl('127.0.0.1', 4096)).toBe('http://host.docker.internal:4096');
    expect(containerOpenCodeUrl('172.17.0.1', 4096)).toBe('http://172.17.0.1:4096');
    expect(containerOpenCodeUrl('::1', 4096)).toBe('http://host.docker.internal:4096');
  });

  it('com a senha, o override passa a URL e monta SÓ o arquivo, somente leitura', () => {
    const yml = renderOverride([], new Date(0), undefined, undefined, [], undefined, [], undefined, undefined, undefined, undefined, {
      passwordFile: '/home/ana/.habblaud/opencode-password',
      host: '127.0.0.1',
      port: 4096,
    });
    expect(yml).toContain('HABBLAUD_OPENCODE_URL: "http://host.docker.internal:4096"');
    expect(yml).toContain(`HABBLAUD_OPENCODE_PASSWORD_FILE: "${CONTAINER_OPENCODE_PASSWORD}"`);
    expect(yml).toContain(`source: "/home/ana/.habblaud/opencode-password"\n        target: "${CONTAINER_OPENCODE_PASSWORD}"\n        read_only: true`);
    expect(CONTAINER_OPENCODE_PASSWORD).toBe('/opencode/opencode-password');
    // Sem OpenCode: nada dele no override.
    const sem = renderOverride([]);
    expect(sem).not.toContain('OPENCODE');
  });
});
