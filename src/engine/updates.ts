import type { AgentUpdate, Project, SavedHost } from '../shared/types';
import { AGENTS, isAgent, type Agent } from '../shared/agents';

// OpenCode publishes releases on GitHub (its npm package lags behind); Codex and Claude Code on npm.
const RELEASES: Record<Agent, {url: string; version: (json: Record<string, unknown>) => unknown}> = {
  codex: {url: 'https://registry.npmjs.org/@openai/codex/latest', version: json => json.version},
  claude: {url: 'https://registry.npmjs.org/@anthropic-ai/claude-code/latest', version: json => json.version},
  opencode: {url: 'https://api.github.com/repos/anomalyco/opencode/releases/latest', version: json => typeof json.tag_name === 'string' ? json.tag_name.replace(/^v/, '') : undefined},
};
import { Transport, quote } from './transport';

export function compareVersions(installed:string, latest:string) {
  const parse=(s:string)=>s.match(/\d+\.\d+\.\d+/)?.[0].split('.').map(Number);
  const a=parse(installed), b=parse(latest); if(!a||!b) return 'unknown' as const;
  for(let i=0;i<3;i++) { if(a[i]<b[i]) return 'available' as const; if(a[i]>b[i]) return 'current' as const; }
  return 'current' as const;
}
export async function checkAgentUpdates(transport:Transport, hosts:SavedHost[], projects:Project[]):Promise<AgentUpdate[]> {
  const latest = await Promise.all(AGENTS.map(async agent=>{
    try {
      const response=await fetch(RELEASES[agent].url,{signal:AbortSignal.timeout(12000)}); if(!response.ok) throw new Error(`Release lookup returned ${response.status}`);
      const version=RELEASES[agent].version(await response.json() as Record<string, unknown>); if(typeof version!=='string'||!/^\d+\.\d+\.\d+/.test(version)) throw new Error('Release version unavailable');
      return {agent,version};
    } catch(error) { return {agent,error:(error as Error).message}; }
  }));
  const machines = updateMachines(hosts,projects);
  return (await Promise.all(machines.map(async host=>{
    let versions:Record<string,string>={}; let failure:string|undefined;
    try {
      // Match the login shell used by the launchers; don't mutate or upgrade either agent.
      const output=await transport.run(host.connection,transport.setup()+`"\${SHELL:-/bin/bash}" -lic ${quote("printf '\\nHARBOR_CODEX='; if command -v codex >/dev/null; then codex --version; else echo MISSING; fi; printf '\\nHARBOR_CLAUDE='; if command -v claude >/dev/null; then claude --version; else echo MISSING; fi; printf '\\nHARBOR_OPENCODE='; if command -v opencode >/dev/null; then opencode --version; else echo MISSING; fi")}`,{retry:true,timeout:20000});
      versions=Object.fromEntries([...output.matchAll(/^HARBOR_(CODEX|CLAUDE|OPENCODE)=(.*)$/gm)].map(m=>[m[1].toLowerCase(),m[2].trim()]));
    } catch(error) {failure=(error as Error).message;}
    return latest.map(release=>({hostId:host.id,hostLabel:host.label,agent:release.agent,installed:versions[release.agent]?.match(/\d+\.\d+\.\d+/)?.[0],latest:release.version,status:failure?'unknown':versions[release.agent]==='MISSING'?'missing':release.version?compareVersions(versions[release.agent]??'',release.version):'unknown',error:failure??release.error,checkedAt:new Date().toISOString()} as AgentUpdate));
  }))).flat();
}

export function updateMachines(hosts:SavedHost[],projects:Project[]) {
  const machines=new Map(hosts.filter(h=>h.enabled).map(h=>[JSON.stringify(h.connection??'local'),{label:h.label,connection:h.connection??'local'}]));
  for(const p of projects) if(!machines.has(JSON.stringify(p.connection))) machines.set(JSON.stringify(p.connection),{label:p.hostLabel,connection:p.connection});
  return [...machines].map(([id,host])=>({id,...host}));
}

export function agentUpdateScript(agent:AgentUpdate['agent']) {
  if(!isAgent(agent)) throw new Error('Unknown agent.');
  const pkg={codex:'@openai/codex',claude:'@anthropic-ai/claude-code',opencode:'opencode-ai'}[agent];
  // Resolve the active binary before choosing its owner. Never install a second copy over an unknown installation.
  return `set -e
binary=$(command -v ${agent}) || { echo 'Agent is not installed.' >&2; exit 1; }
resolved="$binary"
while [ -L "$resolved" ]; do
  link=$(readlink "$resolved")
  case "$link" in /*) resolved="$link" ;; *) resolved="$(dirname "$resolved")/$link" ;; esac
done
resolved="$(cd "$(dirname "$resolved")" && pwd -P)/$(basename "$resolved")"
case "$resolved" in
  */Cellar/*|*/Caskroom/*|*/Homebrew/*)
    command -v brew >/dev/null
    brew upgrade ${{codex:'codex',claude:'claude-code',opencode:'opencode'}[agent]} ;;
  ${agent==='opencode'?'*) "$binary" upgrade ;;  # OpenCode detects its own installer (curl, npm, bun and others).':`*/node_modules/${pkg}/*)
    root=$(npm root -g)
    case "$resolved" in "$root"/${pkg}/*) npm install -g ${pkg}@latest ;; *) echo 'The active agent is not owned by the current global npm installation. Update it using its original package manager.' >&2; exit 1 ;; esac ;;`}
  ${agent==='codex'?'*/packages/standalone/*/codex) "$binary" update ;;':''}
  ${agent==='claude'?'*/.local/share/claude/*|*/.claude/local/*) claude update ;;':''}
  *) echo 'Unsupported installation path. Update this agent with its original installer, then check again.' >&2; exit 1 ;;
esac
`;
}
export async function installAgentUpdate(transport:Transport, connection:Project['connection'], agent:AgentUpdate['agent']) {
  const script=agentUpdateScript(agent);
  return transport.run(connection,transport.setup()+`"\${SHELL:-/bin/bash}" -lic ${quote(script)}`,{timeout:180000});
}
