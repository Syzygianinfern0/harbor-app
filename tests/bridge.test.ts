import test from 'node:test';
import { execFileSync } from 'node:child_process';
test('Python bridge permissions and empty-history detection',()=>{execFileSync('python3',['tests/bridge_test.py'],{stdio:'pipe'});});
test('Python bridge plan detection, limits and status line chaining',()=>{execFileSync('python3',['tests/usage_plans_test.py'],{stdio:'pipe'});});
test('Python bridge OpenCode sessions, status, history and usage',()=>{execFileSync('python3',['tests/opencode_bridge_test.py'],{stdio:'pipe'});});

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { writeHarborFile } from '../src/engine/bridge';
test('Harbor file uploads keep large data out of argv',()=>{
  // Linux caps one argument at 128 KiB; a 300 KB payload must still arrive intact through bash -s.
  const home=mkdtempSync(path.join(tmpdir(),'harbor-upload-'));
  try{
    const data=randomBytes(300_000);const script=writeHarborFile('bridge-test.py',data);
    const argument=script.slice(0,script.indexOf(' <<'));assert.ok(argument.length<1024,'python3 -c argument stays small');
    execFileSync('/bin/bash',['--noprofile','--norc','-s'],{input:'mkdir -p "$HOME/.local/share/harbor"\n'+script+'echo after\n',env:{PATH:process.env.PATH,HOME:home},stdio:['pipe','pipe','pipe']});
    const target=path.join(home,'.local/share/harbor/bridge-test.py');
    assert.deepEqual(readFileSync(target),data);assert.equal(statSync(target).mode&0o777,0o600);
    assert.throws(()=>writeHarborFile('../escape',data));
  }finally{rmSync(home,{recursive:true,force:true});}
});
