import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,rmSync,copyFileSync,chmodSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {execFileSync} from 'node:child_process';
import {mergeIfCurrent} from '../atomic-merge.mjs';

test('real git receive denies retargeting and mismatched head, accepts exact merge commit',t=>{
 const cwd=mkdtempSync(join(tmpdir(),'guard-'));t.after(()=>rmSync(cwd,{recursive:true,force:true}));
 const env={...process.env,GITEA_PUSHER_NAME:'hayate-merge-solo',GITEA_REPO_NAME:'repo',GITEA_REPO_USER_NAME:'org',GITEA_PUSH_TRIGGER:'pr-merge-to-base',GITEA_PR_ID:'77'};
 const git=(...args)=>execFileSync('git',['-c','user.name=Test','-c','user.email=t@example.org',...args],{cwd,env,stdio:['ignore','pipe','pipe'],encoding:'utf8'}).trim();
 git('init','-b','develop');git('init','--bare','up.git');git('commit','--allow-empty','-m','base');git('push','up.git','HEAD:develop','HEAD:main');
 const hooks=join(cwd,'up.git/hooks');copyFileSync(new URL('../hayate-pre-receive',import.meta.url),join(hooks,'pre-receive'));chmodSync(join(hooks,'pre-receive'),0o755);
 writeFileSync(join(hooks,'hayate-merge.allow'),'hayate-merge-solo org/repo develop\n');
 git('switch','-c','topic');git('commit','--allow-empty','-m','feature');const head=git('rev-parse','HEAD');git('switch','develop');
 const tree=git('rev-parse','topic^{tree}');const merge=(ref,base=git('rev-parse','HEAD'))=>git('commit-tree',tree,'-p','HEAD','-p',head,'-m',`Hayate-v2 77 develop ${base} ${ref}`);
 assert.throws(()=>git('push','up.git',merge(head,'b'.repeat(40))+':refs/heads/develop'),/declined/);
 assert.throws(()=>git('push','up.git',merge('0'.repeat(40))+':refs/heads/develop'),/declined/);
 const good=merge(head);assert.throws(()=>git('push','up.git',good+':refs/heads/main'),/declined/);
 git('push','up.git',good+':refs/heads/develop');assert.equal(git('--git-dir=up.git','rev-parse','develop'),good);
});
test('guard rejects absent protections and different target',async()=>{
 const b={origin:'https://forge.example',repo:'org/repo',actor:'hayate-merge-solo',base:'develop',guard:'pre-receive-v2'};
 const a={...b,number:7,expectedBase:b.base,expectedBaseSha:'b'.repeat(40),expectedHead:'a'.repeat(40),requireProtectedChecks:true};
 await assert.rejects(mergeIfCurrent({...a,expectedBase:'main'},b),/binding/);
 await assert.rejects(mergeIfCurrent(a,b,async path=>path==='user'?{login:b.actor,is_admin:false}:{}),/rules/);
});
