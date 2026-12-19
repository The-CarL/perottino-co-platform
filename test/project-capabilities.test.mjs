import test from 'node:test';
import assert from 'node:assert/strict';
import {useCapability} from '../src/company-capabilities.mjs';
import {checkCompanyDecision} from '../src/company-decisions.mjs';

const projectId='p-'+'1'.repeat(32);
const goalIds=Array.from({length:64},(_,i)=>'g-'+String(i).padStart(32,'0'));
const handoffs=Array.from({length:31},(_,i)=>({
  native:true,status:'current',projectId,agentId:'ada',jobId:'j-'+String(i).padStart(32,'0'),
  branch:'feature/'+'"'.repeat(1000),sha:String(i+1).padStart(40,'0'),baseSha:'3'.repeat(40),
  pr:{number:i+1,url:'https://github.com/org/projects/pull/'+(i+1)},createdAt:'2026-01-01T00:00:00.000Z',
}));
const projects=handoffs.map((latestHandoff,i)=>({
  id:'p-'+String(i).padStart(32,'0'),name:'Parallel work '+i,goalIds,latestHandoff,latestSha:latestHandoff.sha,
}));
const run=(op,input,execute)=>useCapability(op,checkCompanyDecision({op,input}).input,{ctx:{},execute});

test('employee project history and list return whole pages, including every cursor and the final handoff',async()=>{
  for (const [op,key,rows,selector] of [
    ['project.history','handoffs',handoffs,{projectId}],['project.list','projects',projects,{goalId:goalIds[0]}],
  ]) {
    const received=[];
    const execute=async (name,{after,limit,...input})=>{
      assert.equal(name,op);
      assert.deepEqual(input,selector);
      const n=after ? Number(after.slice(5)) : 0;
      const end=n+limit;
      return {[key]:rows.slice(n,end),...(end<rows.length && {next:'page-'+end})};
    };
    let after;
    do {
      const page=await run(op,{...selector,after},execute);
      assert.ok(Buffer.byteLength(JSON.stringify(page))<24_000);
      assert.ok(page[key].length);
      received.push(...page[key]);
      after=page.next;
      assert.ok(received.length<=rows.length);
    } while(after);
    assert.deepEqual(received,rows);
  }
});

test('project reads retain all linked goals and exact approval flags even after a long escaped note',async()=>{
  const result=await run('project.get',{projectId},async()=>({project:projects[0]}));
  assert.deepEqual(result.project,projects[0]);
  const status={review:{note:'\u0001'.repeat(2000),decision:'approve',publication:{state:'APPROVED'}},
    merge:null,current:true,approved:false,github:{protectedBranch:true,approvalValid:false,mergeableState:'blocked'}};
  const observed=await run('project.review.status',{projectId,commitSha:handoffs[0].sha},async()=>status);
  assert.deepEqual(observed,status);
});
