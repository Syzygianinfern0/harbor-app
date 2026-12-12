import { test, expect, _electron as electron } from '@playwright/test';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { Transport } from '../src/engine/transport';

// A private tmux server per run: never the user's `-L harbor` chats.
const socket=`harbor-e2e-${randomBytes(4).toString('hex')}`;const transport=new Transport(socket);
const launch=(dir:string)=>electron.launch({executablePath:process.env.HARBOR_TEST_APP,args:process.env.HARBOR_TEST_APP?[]:['.'],env:{...process.env,HARBOR_DATA_DIR:dir,HARBOR_TMUX_SOCKET:socket}});

// Codex's full-screen TUI turns on mouse reporting and scrolls its transcript on wheel events. After Harbor
// reattaches (app restart, reconnect), the wheel must still arrive as mouse events: if Harbor forgets the
// pane's mouse mode, xterm.js sends arrow keys instead, which page through Codex's prompt history.
test('wheel over a full-screen mouse app sends mouse events, not arrow keys, after reattach',async()=>{
 const dir=await mkdtemp(path.join(tmpdir(),'harbor-wheel-'));const received=path.join(dir,'received.bin');
 let app=await launch(dir);let page=await app.firstWindow();
 try{
  await page.evaluate(input=>window.harbor.addProject(input),{name:'Wheel',host:'local',cwd:dir});
  await page.getByRole('button',{name:'New chat in Wheel',exact:true}).click();await page.getByRole('button',{name:'Terminal',exact:true}).click();
  await page.getByRole('button',{name:'Create chat',exact:true}).click();await expect(page.locator('.connection-label')).toHaveText('Connected',{timeout:30000});
  const session=(await page.evaluate(()=>window.harbor.snapshot())).sessions[0];
  const flags=()=>transport.run('local',transport.setup()+transport.tmux(['display-message','-p','-t',session.paneId,'#{alternate_on},#{mouse_any_flag},#{mouse_sgr_flag}'])).then(text=>text.trim());
  await page.locator('.xterm-helper-textarea').focus();
  // Stand-in for Codex: alternate screen, all-motion SGR mouse reporting, and every input byte recorded raw.
  await page.keyboard.type(`printf '\\033[?1049h\\033[?1003h\\033[?1006h'; stty raw -echo; /bin/cat > '${received}'`);await page.keyboard.press('Enter');
  await expect.poll(flags,{timeout:20000}).toBe('1,1,1');
  await app.close();
  app=await launch(dir);page=await app.firstWindow();
  await expect(page.locator('.connection-label')).toHaveText('Connected',{timeout:30000});
  const box=(await page.locator('.terminal-surface').boundingBox())!;
  await page.mouse.move(box.x+box.width/2,box.y+box.height/2);
  for(let i=0;i<3;i++){await page.mouse.wheel(0,-120);await page.waitForTimeout(50);}
  await expect.poll(async()=>(await readFile(received,'latin1').catch(()=>'')).includes('\x1b[<64;'),{timeout:10000}).toBe(true);
  const bytes=await readFile(received,'latin1');
  expect(bytes).not.toMatch(/\x1b(\[|O)A/);
 }finally{await app.close().catch(()=>{});await transport.run('local',transport.tmux(['kill-server'])).catch(()=>{});}
});
