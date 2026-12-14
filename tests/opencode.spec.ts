import { test, expect, _electron as electron } from '@playwright/test';
import { mkdtemp, mkdir, realpath } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { Transport } from '../src/engine/transport';

// Opt-in: drives the real OpenCode TUI on this Mac and sends it one short prompt with its configured model.
const installed = (() => { try { execFileSync('/bin/sh', ['-lc', 'command -v opencode'], { stdio: 'pipe' }); return true; } catch { return false; } })();

test('opencode on local: chosen session ID, live status, title, preview, usage, exact resume and fork', async () => {
  test.skip(!process.env.HARBOR_TEST_AGENTS, 'Set HARBOR_TEST_AGENTS=1 for real CLI integration tests.');
  test.skip(!installed, 'OpenCode is not installed.');
  test.setTimeout(240000);
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), 'harbor-opencode-')));
  const socket = 'harbor-opencode-' + randomUUID().slice(0, 8); const transport = new Transport(socket);
  const app = await electron.launch({ executablePath: process.env.HARBOR_TEST_APP, args: process.env.HARBOR_TEST_APP ? [] : ['.'], env: { ...process.env, HARBOR_DATA_DIR: path.join(dir, 'profile'), HARBOR_TMUX_SOCKET: socket, HARBOR_LIVE_USAGE: '1' } });
  const page = await app.firstWindow(); await app.evaluate(({ dialog }) => { dialog.showMessageBox = async () => ({ response: 1, checkboxChecked: false }); });  // confirms closing a running chat
  const cwd = path.join(dir, 'project'); await mkdir(cwd);
  const conversations = new Set<string>();
  const state = async (id: string) => { await page.evaluate(() => window.harbor.refresh()); return (await page.evaluate(() => window.harbor.snapshot())).sessions.find(s => s.id === id)!; };
  const capture = (pane: string) => transport.run('local', transport.setup() + transport.tmux(['capture-pane', '-p', '-t', pane]));
  try {
    await page.evaluate(input => window.harbor.addProject(input), { name: 'OpenCode check', host: 'local', cwd });
    await page.getByRole('button', { name: 'New chat in OpenCode check', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'New chat', exact: true });
    await expect(dialog.locator('.launcher-options kbd')).toHaveText(['⌘1', '⌘2', '⌘3', '⌘4']);
    await page.keyboard.press('Meta+3'); await expect(dialog.getByRole('button', { name: 'OpenCode', exact: true })).toHaveClass(/selected/);
    await expect(dialog.getByLabel('Permission mode', { exact: true }).locator('option')).toHaveText(['Standard approvals', 'Auto-approve']);
    await dialog.getByRole('button', { name: 'Create chat', exact: true }).click(); await expect(dialog).toBeHidden({ timeout: 30000 });
    let session = (await page.evaluate(() => window.harbor.snapshot())).sessions[0];
    expect(session.launcher).toBe('opencode'); expect(session.command).toContain(' run opencode ');
    await expect.poll(() => capture(session.paneId), { timeout: 30000 }).toMatch(/Ask anything/);
    session = await state(session.id); expect(session.conversationId).toMatch(/^ses_[0-9a-f]{12}[A-Za-z0-9]{14}$/); conversations.add(session.conversationId!);
    await expect.poll(async () => (await state(session.id)).activity, { timeout: 30000 }).toBe('idle');
    expect((await state(session.id)).hasMessages).toBe(false);

    await page.locator('.xterm-helper-textarea').focus();
    await page.keyboard.type('Reply with exactly HARBOR_OPENCODE_OK and nothing else. Do not use tools.', { delay: 10 });
    await page.keyboard.press('Enter');
    await expect.poll(async () => ((await capture(session.paneId)).match(/HARBOR_OPENCODE_OK/g) || []).length, { timeout: 120000 }).toBeGreaterThanOrEqual(2);
    await expect.poll(async () => { const s = await state(session.id); return s.activity === 'idle' && !!s.completedAt && s.hasMessages && s.resumable && s.name !== 'New chat'; }, { timeout: 60000 }).toBe(true);
    session = await state(session.id);
    const preview = await page.evaluate(id => window.harbor.chatPreview(id), session.id);
    expect(preview.messages.at(-1)?.text).toContain('HARBOR_OPENCODE_OK');
    const usage = await page.evaluate(id => window.harbor.chatUsage(id), session.id);
    expect(usage.tokens?.totalTokens).toBeGreaterThan(0);
    await mkdir('test-results/screenshots', { recursive: true }); await page.screenshot({ animations: 'disabled', path: 'test-results/screenshots/opencode-chat.png' });

    const identity = session.conversationId!;
    await page.evaluate(id => window.harbor.terminate(id), session.id); await expect(page.locator('.closed-chat-panel')).toBeVisible();
    await page.getByRole('button', { name: 'Resume chat', exact: true }).click(); await expect(page.locator('.connection-label')).toHaveText('Connected', { timeout: 30000 });
    session = await state(session.id); expect(session.conversationId).toBe(identity);
    await expect.poll(() => capture(session.paneId), { timeout: 30000 }).toContain('HARBOR_OPENCODE_OK');

    const fork = await page.evaluate(id => window.harbor.fork(id), session.id);
    await expect.poll(async () => (await state(fork.id)).conversationId ?? '', { timeout: 30000 }).toMatch(/^ses_/);
    const forked = await state(fork.id); conversations.add(forked.conversationId!);
    expect(forked.conversationId).not.toBe(identity); expect(forked.launcher).toBe('opencode');
    await expect.poll(() => capture(forked.paneId), { timeout: 30000 }).toContain('HARBOR_OPENCODE_OK');
    await page.screenshot({ animations: 'disabled', path: 'test-results/screenshots/opencode-fork.png' });
  } finally {
    await app.close().catch(() => {});
    await transport.run('local', transport.setup() + transport.tmux(['kill-server'])).catch(() => {});
    // Leave no test sessions in the user's OpenCode history.
    for (const id of conversations) { try { execFileSync('/bin/sh', ['-lc', 'opencode session delete "$1"', 'sh', id], { cwd, stdio: 'pipe' }); } catch {} }
  }
});
