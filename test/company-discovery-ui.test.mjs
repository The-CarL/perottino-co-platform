import assert from 'node:assert/strict';
import test from 'node:test';
import {chromium} from 'playwright-core';
import {hashPassword} from '../src/auth.mjs';
import {createCloudHandler} from '../src/cloud-api.mjs';
import {makeSqliteRecords} from '../src/foundation-records.mjs';
import {createCompanyService} from '../src/company-service.mjs';

test('owner sees a new question from beyond the first page without changing drafts, and replies to the selected message', async t=>{
  const records=makeSqliteRecords({filename:':memory:'});
  t.after(()=>records.close());
  const people=Array.from({length:100},(_,i)=>({
    id:i?'e-'+i:'ceo',handle:'person-'+i,name:'Person '+i,role:i?'Engineer':'Founder liaison',managerId:i?'ceo':null,
    isCeo:i===0,desiredState:'active',
  }));
  const company=createCompanyService({records,store:{listEmployees:()=>people,employee:id=>people.find(p=>p.id===id)}});
  const owner=(op,input)=>company.execute('owner',op,input);
  for(const person of people) await owner('conversations.dm',{peerId:person.id});
  const {conversations}=await owner('conversations.list',{limit:100});
  const target=conversations.at(-1);
  const sender=target.members.find(id=>id!=='owner');
  await owner('conversations.group',{title:'All staff',members:people.map(p=>p.id),requestId:'all'});
  await owner('messages.post',{conversationId:conversations[0].id,requestId:'first',text:'Checking in.'});
  const origin='https://office.example.org', password='synthetic owner password';
  const passwordHash=await hashPassword(password);
  const handle=createCloudHandler({company,publicOrigin:origin,readOwner:async()=>({username:'owner',passwordHash})});
  const browser=await chromium.launch({executablePath:process.env.PEROTTINO_CHROMIUM_PATH || undefined});
  t.after(()=>browser.close());
  const page=await browser.newPage({extraHTTPHeaders:{authorization:'Basic '+Buffer.from('owner:'+password).toString('base64')}});
  const errors=[];
  page.on('pageerror',e=>errors.push(e.message));
  page.setDefaultTimeout(6000);
  await page.route('**/*',async route=>{
    const request=route.request(),url=new URL(request.url());
    if (url.origin!==origin) return route.abort();
    const result=await handle({version:'2.0',rawPath:url.pathname,rawQueryString:url.search.slice(1),body:request.postData(),
      headers:{...await request.allHeaders(),host:url.hostname},requestContext:{domainName:url.hostname,http:{method:request.method(),sourceIp:'192.0.2.1'}}});
    await route.fulfill({status:result.statusCode,headers:result.headers,body:result.body});
  });
  await page.clock.install({time:new Date()});
  await page.goto(origin+'/chat#messages');
  await page.locator('#timeline').getByText('Checking in.').waitFor();
  const rows=page.locator('#conversation-list [data-conversation-id]');
  assert.equal(await rows.count(),101);
  const draft=page.locator('#messageText');
  await draft.fill('Saved draft');
  const {message}=await company.execute(sender,'messages.post',{conversationId:target.id,text:'Is this internal?',requestId:'ask'});
  await page.clock.fastForward(32_000);
  await rows.first().getByText('New message').waitFor();
  assert.equal(await rows.first().getAttribute('data-conversation-id'),target.id);
  assert.equal(await draft.inputValue(),'Saved draft');
  await rows.first().click();
  await page.locator('#timeline').getByRole('button',{name:'Reply',exact:true}).click();
  await page.locator('#composer').getByText('Replying to',{exact:false}).waitFor();
  await draft.fill('Yes.');
  await page.locator('#send').click();
  await page.locator('#timeline').getByText('Yes.',{exact:true}).waitFor();
  const {messages}=await owner('messages.list',{conversationId:target.id});
  assert.equal(messages.at(-1).replyTo,message.id);
  assert.deepEqual(messages.at(-1).responders,[sender]);
  assert.deepEqual(errors,[]);
});
