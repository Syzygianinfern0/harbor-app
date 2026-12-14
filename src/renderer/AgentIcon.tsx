import { Terminal } from 'lucide-react';
import type { Launcher } from '../shared/types';
import codex from './icons/openai.svg?raw';
import claude from './icons/claude.svg?raw';
import opencode from './icons/opencode.svg?raw';
import { isAgent } from '../shared/agents';
const logos = {codex, claude, opencode};
// Brand silhouettes from Simple Icons, rendered in the surrounding theme color.
export function AgentIcon({launcher,size=16}:{launcher:Launcher;size?:number}) {
  if(!isAgent(launcher))return <Terminal size={size}/>;
  const svg=logos[launcher].replace('<svg ','<svg fill="currentColor" ').replace(/<title>.*?<\/title>/,'');
  return <span className="agent-logo" aria-hidden="true" style={{width:size,height:size}} dangerouslySetInnerHTML={{__html:svg}}/>;
}
