import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Transport } from '../src/engine/transport';
import { killTestServer } from './helpers/tmux';

// A host can install a newer tmux ahead of the one running Harbor's server. That client still answers plain
// commands such as display-message, but its control-mode attach is refused. Harbor must keep using the server's own
// binary. A shell function named tmux stands in for the newer one: it shadows every PATH lookup of `tmux`.
const shadow = `tmux() { case " $* " in *" display-message "*) command tmux "$@" ;; *) echo SHADOWED; return 1 ;; esac; }\n`;

test('tmux commands use the running server\'s binary, not the first tmux in PATH', { timeout: 20000 }, async t => {
  const transport = new Transport('harbor-binary-' + randomUUID().slice(0, 8));
  t.after(() => killTestServer(transport));
  await transport.run('local', transport.setup() + transport.tmux(['-f', '/dev/null', 'new-session', '-d', '-s', 'harbor-b1n', 'sleep 60']));
  const output = await transport.run('local', shadow + transport.setup() + `printf '%s\\n' "$harbor_tmux"\n` + transport.tmux(['list-sessions', '-F', '#{session_name}']));
  const [binary, name] = output.trim().split('\n');
  assert.match(binary, /^\//, 'resolved an absolute path to the server binary');
  assert.equal(name, 'harbor-b1n');
});

test('tmux falls back to PATH when no server is running', async () => {
  const transport = new Transport('harbor-binary-' + randomUUID().slice(0, 8));
  assert.equal((await transport.run('local', transport.setup() + `printf '%s' "$harbor_tmux"`)), 'tmux');
});
