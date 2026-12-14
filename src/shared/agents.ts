// The coding agents Harbor launches and tracks. Shell and custom launchers are plain terminals.
export const AGENTS = ['codex', 'claude', 'opencode'] as const;
export type Agent = typeof AGENTS[number];
/** Agents whose subscription plans and rolling limits Harbor reads. OpenCode reports its own per-message cost instead. */
export type PlanAgent = 'codex' | 'claude';
export const isAgent = (launcher: unknown): launcher is Agent => (AGENTS as readonly unknown[]).includes(launcher);
export const AGENT_NAMES: Record<Agent, string> = { codex: 'Codex', claude: 'Claude Code', opencode: 'OpenCode' };
export const SHORT_NAMES: Record<Agent, string> = { codex: 'Codex', claude: 'Claude', opencode: 'OpenCode' };
/** Conversation IDs as each agent writes them: UUIDs for Codex and Claude, `ses_…` for OpenCode. */
export function validConversationId(agent: Agent, id: unknown): id is string {
  return typeof id === 'string' && (agent === 'opencode' ? /^ses_[A-Za-z0-9]{8,60}$/.test(id) : /^[0-9a-fA-F-]{36}$/.test(id));
}
