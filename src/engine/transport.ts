import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createReadStream } from 'node:fs';
import type { Readable } from 'node:stream';
import { chmod, lstat, mkdir } from 'node:fs/promises';
import { homedir, userInfo } from 'node:os';
import path from 'node:path';
import type { Connection, SshConnection } from '../shared/types';
import { terminalColors } from '../shared/terminalTheme';

export const quote = (value: string) => "'" + value.replace(/'/g, "'\\''") + "'";
export function validateHost(host: string) {
  if (typeof host !== 'string' || host.length > 255 || !/^[a-zA-Z0-9_][a-zA-Z0-9_.@:-]*$/.test(host)) throw new Error('Enter a valid SSH alias or user@hostname.');
  return host;
}
export function validateConnection(input: Connection): SshConnection {
  const connection = typeof input === 'string' ? { target: input } : input;
  if (!connection || typeof connection !== 'object') throw new Error('Invalid SSH connection.');
  validateHost(connection.target);
  if (connection.hostname !== undefined) validateHost(connection.hostname);
  if (connection.user !== undefined && (typeof connection.user !== 'string' || !/^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/.test(connection.user))) throw new Error('Invalid SSH username.');
  if (connection.port !== undefined && (!Number.isInteger(connection.port) || connection.port < 1 || connection.port > 65535)) throw new Error('SSH port must be between 1 and 65535.');
  if (connection.identityFile !== undefined && (typeof connection.identityFile !== 'string' || connection.identityFile.length > 4096 || /[\x00-\x1f]/.test(connection.identityFile) || !(connection.identityFile.startsWith('/') || connection.identityFile.startsWith('~/')))) throw new Error('Identity file must be an absolute path or start with ~/.');
  return connection;
}
// Variables that must not leak from Harbor's launcher into terminals. The agent-session markers appear when
// Harbor (or its tmux server) was started from inside Claude Code; inheriting them makes every new chat look
// like a Claude Code child session, which disables its transcript saving.
export const strippedVariables = ['TMUX', 'TMUX_PANE', 'NO_COLOR', 'FORCE_COLOR', 'CLICOLOR', 'CLICOLOR_FORCE',
  'CLAUDECODE', 'CLAUDE_CODE_CHILD_SESSION', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_EXECPATH', 'CLAUDE_CODE_SESSION_ID',
  'CLAUDE_CODE_SESSION_ATTENDED', 'CLAUDE_CODE_MESSAGING_SOCKET', 'CLAUDE_CODE_MESSAGING_TOKEN', 'CLAUDE_PID', 'CLAUDE_EFFORT', 'AI_AGENT'];
export const unsetStripped = strippedVariables.map(name => `-u ${name}`).join(' ');
export function environment() {
  const env = { ...process.env };
  for (const name of strippedVariables) delete env[name];
  env.TERM = 'xterm-256color'; env.COLORTERM = 'truecolor';
  env.PATH = [...new Set([env.PATH, `${homedir()}/.local/bin`, '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin'].filter(Boolean))].join(':');
  return env;
}
export class CommandError extends Error {
  constructor(message: string, public code: number | null, public timedOut = false) { super(message); }
}
export async function collect(child: ChildProcessWithoutNullStreams, input: string | Readable = '', timeout = 15000) {
  return new Promise<string>((resolve, reject) => {
    let stdout = ''; let stderr = ''; let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, timeout);
    child.stdout.on('data', chunk => { stdout += chunk.toString(); if (stdout.length > 8_000_000) child.kill(); });
    child.stderr.on('data', chunk => { stderr = (stderr + chunk.toString()).slice(-8000); });
    child.stdin.on('error', () => {});
    child.on('error', error => { clearTimeout(timer); if (typeof input !== 'string') input.destroy(); reject(error); });
    child.on('close', code => {
      clearTimeout(timer);
      if (typeof input !== 'string') input.destroy();
      if (code === 0 && !timedOut) resolve(stdout);
      else reject(new CommandError(timedOut ? 'Connection timed out. Check the host, network, and SSH authentication.' : [stderr.trim(), stdout.trim()].filter(Boolean).join('\n') || `Command exited (${code}).`, code, timedOut));
    });
    if (typeof input === 'string') child.stdin.end(input);
    else { input.on('error', error => { child.kill(); reject(error); }); input.pipe(child.stdin); }
  });
}
export class Transport {
  readonly muxDir = path.join('/tmp', `harbor-ssh-${userInfo().uid}`);
  private bypassUntil = new Map<string, number>();
  constructor(readonly socket = 'harbor') {
    if (!/^[a-zA-Z0-9_-]+$/.test(socket)) throw new Error('Invalid tmux socket name');
  }
  async init() {
    await mkdir(this.muxDir, { recursive: true, mode: 0o700 });
    const stat = await lstat(this.muxDir);
    if (!stat.isDirectory() || stat.uid !== userInfo().uid) throw new Error('SSH control directory has unexpected ownership or type.');
    await chmod(this.muxDir, 0o700);
  }
  connectionFailed(host: Connection) { if (host !== 'local') this.bypassUntil.set(JSON.stringify(host), Date.now() + 60000); }
  private multiplex(host: Connection) { return (this.bypassUntil.get(JSON.stringify(host)) ?? 0) < Date.now(); }
  // An unreachable host costs a full SSH connect timeout per attempt, so background polling backs off from it
  // (5 s doubling to 30 s) instead of retrying every cycle. Any successful command or attach clears the backoff.
  private unreachable = new Map<string, { failures: number; until: number }>();
  hostFailed(host: Connection) {
    if (host === 'local') return;
    const failures = (this.unreachable.get(JSON.stringify(host))?.failures ?? 0) + 1;
    this.unreachable.set(JSON.stringify(host), { failures, until: Date.now() + Math.min(30000, 5000 * 2 ** (failures - 1)) });
  }
  hostReached(host: Connection) { this.unreachable.delete(JSON.stringify(host)); }
  backingOff(host: Connection) { return (this.unreachable.get(JSON.stringify(host))?.until ?? 0) > Date.now(); }
  sshArgs(host: Connection, multiplex = true) {
    const connection = validateConnection(host);
    return ['-T', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=2',
      ...(multiplex ? ['-o', 'ControlMaster=auto', '-o', `ControlPath=${this.muxDir}/%C`, '-o', 'ControlPersist=300'] : ['-o', 'ControlMaster=no', '-o', 'ControlPath=none']),
      ...(connection.hostname ? ['-o', `Hostname=${connection.hostname}`] : []),
      ...(connection.user ? ['-l', connection.user] : []),
      ...(connection.port ? ['-p', String(connection.port)] : []),
      ...(connection.identityFile ? ['-i', connection.identityFile.startsWith('~/') ? path.join(homedir(), connection.identityFile.slice(2)) : connection.identityFile] : []),
      connection.user ? connection.target.replace(/^[^@]+@/, '') : connection.target];
  }
  private spawnScript(host: Connection, multiplex = true) {
    return host === 'local'
      ? spawn('/bin/bash', ['--noprofile', '--norc', '-s'], { env: environment() })
      : spawn('/usr/bin/ssh', [...this.sshArgs(host, multiplex), 'bash --noprofile --norc -s'], { env: environment() });
  }
  async run(host: Connection, script: string, options: { retry?: boolean; timeout?: number } = {}) {
    await this.init();
    // Reads may retry without multiplexing. Mutations MUST NOT be replayed after an ambiguous timeout.
    const multiplex = this.multiplex(host);
    try { const output = await collect(this.spawnScript(host, multiplex), script, options.timeout); this.hostReached(host); return output; }
    catch (error) {
      if (host === 'local' || !(error instanceof CommandError) || !(error.timedOut || error.code === 255)) throw error;
      this.connectionFailed(host);
      // The retry only helps when a stale ControlMaster was in the way; repeating a direct connection just doubles the wait.
      if (options.retry && multiplex) {
        try { const output = await collect(this.spawnScript(host, false), script, options.timeout); this.hostReached(host); return output; }
        catch (retryError) { if (retryError instanceof CommandError && (retryError.timedOut || retryError.code === 255)) this.hostFailed(host); throw retryError; }
      }
      this.hostFailed(host); throw error;
    }
  }
  setup() {
    // Same PATH on every operation; login-shell startup output cannot pollute the protocol.
    return 'export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"\nunset TMUX TMUX_PANE NO_COLOR FORCE_COLOR CLICOLOR CLICOLOR_FORCE\nexport TERM=xterm-256color COLORTERM=truecolor\n' + this.resolveTmux();
  }
  // Talk to a running server with the tmux binary that started it. When a host installs a different tmux ahead of
  // it in PATH (say 3.8 in /usr/local/bin over a 3.2 server), the newer client's control-mode attach is refused
  // with a bare %exit and then hangs, so chats could not be opened until the server restarted, which would end them.
  // Plain commands still work across versions, so the server's own `#{pid}` finds its executable; with no server
  // yet, or no way to find its binary, PATH's tmux is used. Linux has /proc (whose exe link also covers a binary
  // replaced in place); macOS has no /proc, and lsof's first txt entry is the executable (a Homebrew Cellar path).
  private resolveTmux() {
    return `harbor_tmux=tmux
if harbor_pid=$(tmux -L ${quote(this.socket)} display-message -p '#{pid}' 2>/dev/null) && [ -n "$harbor_pid" ]; then
  harbor_exe=$(readlink "/proc/$harbor_pid/exe" 2>/dev/null || lsof -a -p "$harbor_pid" -d txt -Fn 2>/dev/null | sed -n 's/^n//p' | head -n 1)
  case "$harbor_exe" in
    /*) if [ -x "$harbor_exe" ]; then harbor_tmux=$harbor_exe; elif [ -x "/proc/$harbor_pid/exe" ]; then harbor_tmux=/proc/$harbor_pid/exe; fi ;;
  esac
fi
unset harbor_pid harbor_exe
`;
  }
  private receiver(host: Connection, script: string) {
    return host === 'local'
      ? spawn('/bin/bash', ['--noprofile', '--norc', '-c', script], { env: environment() })
      : spawn('/usr/bin/ssh', [...this.sshArgs(host, this.multiplex(host)), script], { env: environment() });
  }
  async uploadFile(host: Connection, source: string, destination: string) {
    await this.init();
    await collect(this.receiver(host, `umask 077; cat > ${quote(destination)}`), createReadStream(source), 10 * 60 * 1000);
  }
  // Streams a tar of `source` into the existing `destination` folder, recreating `destination/<basename>`.
  async uploadDirectory(host: Connection, source: string, destination: string) {
    await this.init();
    // COPYFILE_DISABLE and the no-metadata flags keep macOS AppleDouble/xattr records out of the remote copy.
    const archive = spawn('/usr/bin/tar', ['--no-mac-metadata', '--no-xattrs', '--no-acls', '-C', path.dirname(source), '-cf', '-', '--', path.basename(source)], { env: { ...environment(), COPYFILE_DISABLE: '1' } });
    let stderr = '';
    archive.stderr.on('data', chunk => { stderr = (stderr + chunk.toString()).slice(-8000); });
    const packed = new Promise<void>((resolve, reject) => {
      archive.on('error', reject);
      archive.on('close', code => code === 0 ? resolve() : reject(new Error(stderr.trim() || `Could not read ${path.basename(source)} (tar exited ${code}).`)));
    });
    const receiver = this.receiver(host, `umask 077; tar -xf - --no-same-owner -C ${quote(destination)}`);
    try { await Promise.all([collect(receiver, archive.stdout, 10 * 60 * 1000), packed]); }
    catch (error) { archive.kill(); receiver.kill(); throw error; }
  }
  // After setup(), $harbor_tmux is the running server's binary; without it, PATH's tmux.
  tmux(args: string[]) { return ['"${harbor_tmux:-tmux}"', ...['-L', this.socket, ...args].map(quote)].join(' '); }
  terminalCommand(command: string) {
    // Set defaults inside the new pane, before its app can query OSC 10/11.
    // This also works while detached and on tmux versions without color reports.
    // It runs in the pane, outside setup(), so it uses PATH's tmux; select-pane works across client and server versions.
    const style = `fg=${terminalColors.foreground},bg=${terminalColors.background}`;
    return `${['tmux', '-L', this.socket, 'select-pane', '-P', style].map(quote).join(' ')} -t "$TMUX_PANE" || exit 1\n${command}`;
  }
  async control(host: Connection, name: string) {
    await this.init();
    const script = this.setup() + `exec ${this.tmux(['-C', 'attach-session', '-f', 'no-output', '-t', `=${name}`])}`;
    // Control protocol needs stdin after startup, so the fixed, shell-quoted bootstrap goes in argv.
    return host === 'local'
      ? spawn('/bin/bash', ['--noprofile', '--norc', '-c', script], { env: environment() })
      : spawn('/usr/bin/ssh', [...this.sshArgs(host, this.multiplex(host)), `bash --noprofile --norc -c ${quote(script)}`], { env: environment() });
  }
}
