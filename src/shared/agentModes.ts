import type { Launcher, PermissionMode } from './types';
import { isAgent, type Agent } from './agents';
export const agentModes: Record<Agent, {value:PermissionMode;label:string;description:string}[]> = {
  codex: [
    {value:'standard',label:'Workspace · ask when needed',description:'Work in the project sandbox and ask before actions that need broader access.'},
    {value:'read-only',label:'Read only',description:'Inspect files in a read-only sandbox; ask before broader access.'},
    {value:'full-access',label:'Full access · no approvals',description:'Run commands without sandbox restrictions or approval prompts.'}
  ],
  claude: [
    {value:'standard',label:'Standard approvals',description:'Use Claude’s normal permission prompts and configured permission rules.'},
    {value:'accept-edits',label:'Accept edits',description:'Automatically approve file edits; other tools follow Claude’s permission rules.'},
    {value:'plan',label:'Plan',description:'Start in planning mode before making changes.'},
    {value:'full-access',label:'Full access · skip permissions',description:'Skip Claude’s permission prompts for tools and commands.'}
  ],
  opencode: [
    {value:'standard',label:'Standard approvals',description:'Use OpenCode’s configured permission rules and ask when they say to.'},
    {value:'full-access',label:'Auto-approve',description:'Approve every permission request that OpenCode’s rules don’t explicitly deny (--auto).'}
  ]
};
export function validateMode(launcher:Launcher, mode:unknown):PermissionMode {
  if(!isAgent(launcher)||!agentModes[launcher].some(option=>option.value===mode)) throw new Error('Invalid agent permission mode.');
  return mode as PermissionMode;
}
