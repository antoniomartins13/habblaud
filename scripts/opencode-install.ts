// Instala (ou remove) no HOST o servidor do OpenCode que o Habblaud observa. Roda com tsx:
//
//   npm run opencode:install     # cria a senha, grava a unit do systemd de usuário e liga o `opencode serve`
//   npm run opencode:uninstall   # desliga o serviço, apaga a unit (a senha e as conversas ficam)
//   npm run opencode:status      # mostra a unit, se está ligada, a senha e se o servidor responde
//   (opções: --port <n>, --host <ip>, --dry-run, --force)
//
// A fonte do Habblaud (server/sources/opencode/) só lê o servidor do OpenCode pela API v2 (`opencode serve`): não manda
// prompt, comando nem permissão. Este instalador cuida do lado do OpenCode:
//
//   1. gera uma senha local em ~/.habblaud/opencode-password (modo 0600; reaproveita a que já existe);
//   2. grava ~/.habblaud/opencode-serve.env (0600) com OPENCODE_SERVER_PASSWORD, que a unit lê por EnvironmentFile
//      (a senha não entra no texto da unit, que fica legível);
//   3. grava ~/.config/systemd/user/opencode-serve.service com o caminho do `opencode` e o endereço de escuta;
//   4. `systemctl --user daemon-reload` e `enable --now`.
//
// O endereço de escuta padrão é o IP do docker0 (172.17.0.1), que o container alcança como host.docker.internal: a
// porta não fica na rede local nem na VPN. Sem Docker, use --host 127.0.0.1 e ligue a fonte com HABBLAUD_OPENCODE_URL
// no modo Node. Com o bloco do Docker, `npm run docker:up` detecta a senha e monta só esse arquivo no container.
//
// A primeira linha da unit é uma marca. Uma unit sem a marca (feita à mão) só é trocada ou apagada com --force.
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomBytes } from 'node:crypto';
import { tr } from '../shared/i18n';
import { tildify } from './statusline-install';

const HOME = process.env.HOME?.trim() || homedir();
const STATE_DIR = process.env.HABBLAUD_STATE_DIR?.trim() ? process.env.HABBLAUD_STATE_DIR.trim() : join(HOME, '.habblaud');

export const SERVICE_NAME = 'opencode-serve.service';
/** Primeira linha da unit gerada aqui: é por ela que o instalador sabe que a unit é dele. */
export const MARK = '# habblaud: npm run opencode:install';
export const PASSWORD_FILE = join(STATE_DIR, 'opencode-password');
export const ENV_FILE = join(STATE_DIR, 'opencode-serve.env');
export const DEFAULT_PORT = 4096;
/** Usuário do basic auth que o Habblaud manda (server/sources/opencode/client.ts). */
export const AUTH_USER = 'opencode';

// ---------------------------------------------------------------------------------------------
// Funções puras (testadas em server/test/opencode-install.test.ts)
// ---------------------------------------------------------------------------------------------

/** O systemd expande especificadores (%h, %u...) quase em todo valor: `%` literal é `%%`. */
function escapeSpecifiers(s: string): string {
  return s.replace(/%/g, '%%');
}

/** Palavra entre aspas duplas (`\` e `"` escapados, `%` dobrado), como o ExecStart lê. */
function quoteWord(s: string): string {
  return `"${escapeSpecifiers(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

export interface UnitOptions {
  /** Caminho absoluto do binário `opencode`. */
  opencodePath: string;
  /** Arquivo de ambiente (EnvironmentFile) com OPENCODE_SERVER_PASSWORD. */
  envFile: string;
  /** Endereço de escuta (IP ou nome). */
  host: string;
  port: number;
}

/** O texto da unit para estes caminhos. Nunca contém a senha. */
export function buildUnit(o: UnitOptions): string {
  // Uma quebra de linha num caminho quebraria a unit em linhas novas (injeção de diretivas).
  for (const v of [o.opencodePath, o.envFile, o.host]) {
    if (/[\r\n]/.test(v)) throw new Error(tr('caminho com quebra de linha não pode entrar na unit'));
  }
  if (!Number.isInteger(o.port) || o.port <= 0 || o.port >= 65536) throw new Error(tr('porta inválida: {0}', [String(o.port)]));
  const exec = [quoteWord(o.opencodePath), 'serve', '--hostname', quoteWord(o.host), '--port', String(o.port)].join(' ');
  return [
    MARK,
    '[Unit]',
    tr('Description=Servidor do OpenCode observado pelo Habblaud (opencode serve)'),
    'After=network.target',
    '',
    '[Service]',
    'Type=simple',
    // %h só vale em diretivas que aceitam especificadores; aqui o caminho é absoluto, já resolvido.
    `EnvironmentFile=${o.envFile.replace(/%/g, '%%')}`,
    `ExecStart=${exec}`,
    // O docker0 pode não existir no boot: tenta de novo até o Docker subir.
    'Restart=always',
    'RestartSec=5',
    '',
    '[Install]',
    'WantedBy=default.target',
    '',
  ].join('\n');
}

export function isOurUnit(text: string): boolean {
  return text.startsWith(`${MARK}\n`);
}

/**
 * Conteúdo do EnvironmentFile. O curso do install gera base64url (sem espaço, aspas nem barra), então um valor assim
 * é recusado em vez de escapado: o systemd não tem escape dentro das aspas do EnvironmentFile.
 */
export function passwordEnvText(password: string): string {
  if (!password.trim() || /[\s"'\\]/.test(password)) throw new Error(tr('senha inválida para o EnvironmentFile: só letras, números, "-" e "_"'));
  return `OPENCODE_SERVER_PASSWORD=${password}\n`;
}

/**
 * Endereço gravado na unit (o que o `install` configurou), lido do ExecStart. Ausente = unit feita à mão ou sem as
 * opções: quem chama decide o padrão.
 */
export function installedEndpoint(unitText: string): { host: string; port: number } | undefined {
  const host = /--hostname "([^"]+)"/.exec(unitText)?.[1];
  const port = Number(/--port (\d+)/.exec(unitText)?.[1]);
  if (!host || !Number.isInteger(port) || port <= 0) return undefined;
  return { host, port };
}

/** Pasta das units de usuário, como o systemd a vê. */
export function userUnitDir(env: NodeJS.ProcessEnv = process.env, home = HOME): string {
  return join(env.XDG_CONFIG_HOME?.trim() || join(home, '.config'), 'systemd', 'user');
}

interface RunOptions {
  port: number;
  host?: string;
  dryRun: boolean;
  force: boolean;
}

function fail(message: string): never {
  console.error(`✗ ${message}`);
  process.exit(1);
}

function say(message: string): void {
  console.log(message);
}

/** Lê a versão e o caminho do `opencode` instalado (o que está no PATH de quem roda o instalador). */
function findOpenCode(): string | undefined {
  const which = spawnSync('which', ['opencode'], { encoding: 'utf8' });
  const path = which.status === 0 ? which.stdout.trim() : '';
  return path && existsSync(path) ? path : undefined;
}

/** O IP do docker0 (a ponte padrão do Docker no Linux), se existir. */
function dockerBridgeHost(): string | undefined {
  const ip = spawnSync('ip', ['-4', '-o', 'addr', 'show', 'docker0'], { encoding: 'utf8' });
  if (ip.status !== 0) return undefined;
  const m = /inet (\d{1,3}(?:\.\d{1,3}){3})\//.exec(ip.stdout);
  return m?.[1];
}

function systemctl(args: string[]): string | undefined {
  const r = spawnSync('systemctl', ['--user', ...args], { encoding: 'utf8' });
  if (r.status === 0) return undefined;
  const err = (r.stderr || r.stdout || '').trim();
  return err || tr('systemctl --user {0} falhou', [args.join(' ')]);
}

function ensurePassword(file: string, dryRun: boolean): string {
  if (existsSync(file)) {
    const mode = statSync(file).mode & 0o777;
    if (mode & 0o077) say(tr('! {0} está com modo {1}; o ideal é 0600 (chmod 600).', [tildify(file, HOME), mode.toString(8)]));
    return readFileSync(file, 'utf8').trim();
  }
  const password = randomBytes(32).toString('base64url');
  if (!dryRun) writeSecret(file, password + '\n');
  return password;
}

function writeSecret(file: string, text: string): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, text, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
}

async function health(host: string, port: number, password: string): Promise<string | undefined> {
  const url = `http://${host.includes(':') ? `[${host}]` : host}:${port}/api/info`;
  const auth = `Basic ${Buffer.from(`${AUTH_USER}:${password}`).toString('base64')}`;
  try {
    const res = await fetch(url, { headers: { authorization: auth }, signal: AbortSignal.timeout(5_000) });
    if (!res.ok) return tr('HTTP {0}', [String(res.status)]);
    const body = (await res.json()) as { version?: unknown };
    return typeof body.version === 'string' ? body.version : undefined;
  } catch (err) {
    return (err as Error).name === 'TimeoutError' ? tr('sem resposta em 5 s') : tr('sem conexão');
  }
}

/** O servidor leva alguns segundos para abrir a porta depois do `enable --now`: tenta por até 10 s. */
async function waitForHealth(host: string, port: number, password: string): Promise<string | undefined> {
  for (let i = 0; i < 10; i++) {
    const version = await health(host, port, password);
    if (version !== undefined && /^\d/.test(version)) return version;
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
  return undefined;
}

function unitPath(): string {
  return join(userUnitDir(process.env, HOME), SERVICE_NAME);
}

async function install(opts: RunOptions): Promise<number> {
  const opencodePath = findOpenCode();
  if (!opencodePath) {
    say(tr('✗ Não achei o comando opencode no PATH. Instale o OpenCode (https://opencode.ai) e rode de novo.'));
    return 1;
  }
  const host = opts.host ?? dockerBridgeHost() ?? '127.0.0.1';
  const password = ensurePassword(PASSWORD_FILE, opts.dryRun);
  const wanted = buildUnit({ opencodePath, envFile: ENV_FILE, host, port: opts.port });
  const file = unitPath();
  const existing = existsSync(file) ? readFileSync(file, 'utf8') : undefined;
  if (existing !== undefined && !isOurUnit(existing) && !opts.force) {
    say(tr('✗ {0} não foi gerada por este instalador; use --force para trocá-la.', [tildify(file, HOME)]));
    return 1;
  }
  if (opts.dryRun) {
    say(tr('~ simulação: nada gravado. A unit seria:'));
    say(wanted);
    return 0;
  }
  writeSecret(ENV_FILE, passwordEnvText(password));
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, wanted);
  let failed = systemctl(['daemon-reload']);
  if (!failed) failed = systemctl(existing === undefined ? ['enable', '--now', SERVICE_NAME] : ['enable', SERVICE_NAME, 'restart', SERVICE_NAME]);
  if (failed) {
    if (existing === undefined) rmSync(file, { force: true });
    else writeFileSync(file, existing);
    systemctl(['daemon-reload']);
    say(`✗ ${failed}`);
    return 1;
  }
  say(tr('✓ servidor do OpenCode instalado e ligado: {0}', [tildify(file, HOME)]));
  say(tr('  senha: {0} (somente o dono lê)', [tildify(PASSWORD_FILE, HOME)]));
  const version = await waitForHealth(host, opts.port, password);
  if (version === undefined) {
    say(tr('  ! o servidor ainda não respondeu em http://{0}:{1}; veja: systemctl --user status {2}', [host, String(opts.port), SERVICE_NAME]));
  } else {
    say(tr('  OpenCode {0} respondendo em http://{1}:{2}', [version, host, String(opts.port)]));
  }
  say('');
  say(tr('No Habblaud: npm run docker:up (o override passa a montar a senha e apontar HABBLAUD_OPENCODE_URL).'));
  say(tr('No modo Node: HABBLAUD_OPENCODE_URL=http://{0}:{1} HABBLAUD_OPENCODE_PASSWORD_FILE={2}', [host, String(opts.port), PASSWORD_FILE]));
  say(tr('Pelo acesso remoto, o servidor do OpenCode continua só no endereço acima (o Habblaud fala com ele).'));
  return 0;
}

function uninstall(opts: RunOptions): number {
  const file = unitPath();
  if (!existsSync(file)) {
    say(tr('= nada instalado: {0} não existe', [tildify(file, HOME)]));
    return 0;
  }
  const existing = readFileSync(file, 'utf8');
  if (!isOurUnit(existing) && !opts.force) {
    say(tr('✗ {0} não foi gerada por este instalador; use --force para apagá-la.', [tildify(file, HOME)]));
    return 1;
  }
  if (opts.dryRun) {
    say(tr('~ simulação: nada alterado', []));
    return 0;
  }
  const failed = systemctl(['disable', '--now', SERVICE_NAME]);
  if (failed) {
    say(`✗ ${failed}`);
    return 1;
  }
  rmSync(file, { force: true });
  systemctl(['daemon-reload']);
  say(tr('✓ serviço removido. A senha ({0}) e as conversas do OpenCode ficaram.', [tildify(PASSWORD_FILE, HOME)]));
  return 0;
}

async function status(): Promise<number> {
  const file = unitPath();
  const existing = existsSync(file) ? readFileSync(file, 'utf8') : undefined;
  say(tr('• unit: {0} ({1})', [tildify(file, HOME), existing === undefined ? tr('ausente') : isOurUnit(existing) ? tr('gerada por este instalador') : tr('feita à mão')]));
  const active = spawnSync('systemctl', ['--user', 'is-active', SERVICE_NAME], { encoding: 'utf8' }).stdout.trim();
  const enabled = spawnSync('systemctl', ['--user', 'is-enabled', SERVICE_NAME], { encoding: 'utf8' }).stdout.trim();
  say(tr('• serviço: {0} (is-enabled: {1})', [active, enabled]));
  say(tr('• senha: {0}', [existsSync(PASSWORD_FILE) ? tildify(PASSWORD_FILE, HOME) : tr('ausente (rode npm run opencode:install)')]));
  if (!existing || !existsSync(PASSWORD_FILE)) return 0;
  const host = /--hostname "([^"]+)"/.exec(existing)?.[1];
  const port = Number(/--port (\d+)/.exec(existing)?.[1] || DEFAULT_PORT);
  if (!host) return 0;
  const version = await health(host, port, readFileSync(PASSWORD_FILE, 'utf8').trim());
  say(tr('• servidor: {0}', [version === undefined ? tr('sem resposta') : `${version} em http://${host}:${port}`]));
  return 0;
}

function parseArgs(argv: string[]): RunOptions & { command: string } {
  let command = 'install';
  let port = DEFAULT_PORT;
  let host: string | undefined;
  let dryRun = false;
  let force = false;
  const args = [...argv];
  if (args[0] && !args[0].startsWith('-')) command = args.shift() as string;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--port') port = Number(args[++i]);
    else if (a === '--host') host = args[++i];
    else if (a === '--dry-run') dryRun = true;
    else if (a === '--force') force = true;
    else fail(tr('opção desconhecida: {0}', [a]));
  }
  if (!['install', 'uninstall', 'status'].includes(command)) fail(tr('comando desconhecido: {0}', [command]));
  if (!Number.isInteger(port) || port <= 0 || port >= 65536) fail(tr('porta inválida: {0}', [String(port)]));
  return { command, port, host, dryRun, force };
}

const HELP = tr(
  'Uso: npm run opencode:{0} [-- opções]\n\n' +
    '  install     gera a senha e a unit, e liga o `opencode serve` (padrão)\n' +
    '  uninstall   desliga e apaga a unit (a senha fica)\n' +
    '  status      mostra a unit, o serviço e se o servidor responde\n\n' +
    'Opções: --port <n> (padrão {1}), --host <ip> (padrão: o IP do docker0), --dry-run, --force',
  ['install', String(DEFAULT_PORT)],
);

async function main(): Promise<number> {
  if (process.argv.includes('-h') || process.argv.includes('--help')) {
    console.log(HELP);
    return 0;
  }
  if (process.platform !== 'linux') {
    say(tr('✗ Só há suporte ao systemd de usuário no Linux; neste sistema, rode o `opencode serve` você mesmo e ligue a fonte com HABBLAUD_OPENCODE_URL.'));
    return 1;
  }
  const opts = parseArgs(process.argv.slice(2));
  if (opts.command === 'install') return install(opts);
  if (opts.command === 'uninstall') return uninstall(opts);
  return status();
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().then((code) => process.exit(code), (err) => {
    console.error(tr('[opencode] Erro inesperado: {0}', [String(err)]));
    process.exit(1);
  });
}
