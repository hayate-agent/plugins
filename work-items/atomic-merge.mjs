// Pair with the server-side pre-receive guard. One private service account per target.
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';

export async function mergeIfCurrent(input, binding, request) {
  const {origin,repo,number,expectedBase,expectedBaseSha,expectedHead,requireProtectedChecks}=input;
  if (!binding || binding.origin!==origin || new URL(origin).origin!==origin || !origin.startsWith('https://') ||
      binding.repo!==repo || !/^[\w-][\w.-]*\/[\w-][\w.-]*$/.test(repo) || !Number.isSafeInteger(number) || number<1 ||
      binding.base!==expectedBase || !/^[\w-][\w.-]*$/.test(expectedBase) || !/^[a-f0-9]{40}$/.test(expectedHead) ||
      !/^[a-f0-9]{40}$/.test(expectedBaseSha) || !requireProtectedChecks || binding.guard!=='pre-receive-v2' || !/^hayate-merge-[a-z0-9-]+$/.test(binding.actor)) throw Error('Invalid guarded binding');
  const actor=await request('user');
  if(actor.login!==binding.actor || actor.is_admin!==false) throw Error('Expected non-admin dedicated merge account');
  const root=`repos/${repo}/`,path=root+`pulls/${number}`;
  const rule=await request(root+`branch_protections/${expectedBase}`);
  if ((rule.rule_name ?? rule.branch_name)!==expectedBase || rule.apply_to_admins!==true || rule.enable_push!==false || !rule.enable_status_check || !rule.status_check_contexts?.length ||
      !rule.block_on_rejected_reviews || !(rule.required_approvals>=1) || !(rule.dismiss_stale_approvals||rule.ignore_stale_approvals)) throw Error('Branch rules insufficient');
  const pr=await request(path);
  if(pr.base?.repo?.full_name!==repo || pr.base.ref!==expectedBase || pr.base.sha!==expectedBaseSha || pr.head?.sha!==expectedHead || pr.state!=='open'||pr.mergeable!==true||pr.draft||!Number.isSafeInteger(pr.id))throw Error('PR no longer eligible');
  return request(path+'/merge',{Do:'merge',head_commit_id:expectedHead,force_merge:false,delete_branch_after_merge:false,
    MergeTitleField:`Hayate-v2 ${pr.id} ${expectedBase} ${expectedBaseSha} ${expectedHead}`});
}

export default {apiVersion:1,updateAdmission:'foreground-owned',async activate(api){
  const vault=api.services.get('credentials');if(vault?.version!==1)throw Error('credentials v1 required');
  api.registerService('forgejo-atomic-merge',2,{async mergeIfCurrent(input){
    const routes=JSON.parse(await readFile(join(api.home,'forgejo-atomic-merge.json'),'utf8'));
    const binding=routes.find(b=>b.origin===input.origin && b.repo===input.repo && b.base===input.expectedBase);
    if(!binding?.credential || !binding.policyCredential || binding.credential===binding.policyCredential)throw Error('Separate merge and policy credentials required');
    return mergeIfCurrent(input,binding,(path,body)=>vault.implementation.withSecret('operator',!body && path.startsWith(`repos/${binding.repo}/branch_protections/`)?binding.policyCredential:binding.credential,async token=>{
      const res=await fetch(`${binding.origin}/api/v1/${path}`,{method:body?'POST':'GET',body:body?JSON.stringify(body):undefined,redirect:'error',signal:AbortSignal.timeout(30000),headers:{Authorization:`token ${token}`,'User-Agent':'Hayate-Agent/1.0','Content-Type':'application/json'}});
      if(!res.ok)throw Error(`Guarded Forgejo request failed (${res.status})`);
      return body?true:res.json();
    }));
  }});
}};
