import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createDatabase} from '../db.mjs';
import {createQuota} from '../quota.mjs';
import {createCredits,addCredit} from '../credits.mjs';
import {createBilling} from '../payments/billing.mjs';
import {createBroadcasts} from '../messaging/broadcasts.mjs';
import {createQuoteNotices} from '../messaging/quotes.mjs';
const fail=(m,s=400)=>{throw Object.assign(new Error(m),{status:s});},str=(v,l,max=500)=>{if(typeof v!=='string'||!v.trim()||v.length>max)fail(l);return v.trim();},integer=(v,l,a,b)=>{if(!Number.isSafeInteger(v)||v<a||v>b)fail(l);return v;};
const plain=s=>s.replace(/\u00a0/g,' ');
async function fixture(t,{document='52998224725',billingEnabled=1,createCharge}={}){
 const data=await mkdtemp(join(tmpdir(),'maker-quotes-')),db=await createDatabase({data});t.after(async()=>{await db.close();await rm(data,{recursive:true,force:true});});
 let time=Date.parse('2026-12-24T11:00:00Z'),n=0;const clock=()=>new Date(time),sent=[],created=[],cancelled=[],charged=[];
 await db.transaction(async()=>{
  await db.run("INSERT INTO families(id,name,allowance,created) VALUES(1,'F',0,'2026-01-01')");
  await db.run("INSERT INTO users(id,email,name,password,role,family_id) VALUES(1,'a@x.test','Equipe','h','admin',NULL),(2,'g@x.test','Fabio Teste','h','guardian',1)");
  await db.run("INSERT INTO guardian_contacts VALUES(2,'5564999990002')");
  await db.run("INSERT INTO family_automation(family_id,primary_guardian_id,document,billing_enabled,created,updated) VALUES(1,2,?,?,'x','x')",document,billingEnabled);
  await addCredit(db,{familyId:1,kind:'adjust',cents:1058,description:'Saldo',sourceKey:'s'});
 });
 const config=async()=>({monthly:15000}),provider={id:'asaas',createCharge:createCharge||(async i=>{created.push(i);return {provider:'asaas',gatewayChargeId:'pay_'+(++n),checkoutUrl:'https://www.asaas.com/i/'+n,status:'pending'};}),cancelCharge:async id=>{cancelled.push(id);}};
 const quota=createQuota(db),credits=createCredits({db,fail,str,integer}),billing=createBilling({db,fail,str,integer,config,provider,env:{ASAAS_ENV:'sandbox'},onCharge:async c=>{charged.push(c);}});
 const evolution={configured:true,diagnostic:async()=>({connected:true}),sendText:async(number,text)=>{sent.push(plain(text));return {messageId:'m'+sent.length};}};
 const broadcasts=createBroadcasts({db,storage:{},evolution,env:{WHATSAPP_AUTOMATION_ENABLED:'true'},clock,pause:async()=>{},fail});
 const quotes=createQuoteNotices({db,quota,credits,billing,config,broadcasts,env:{PUBLIC_ORIGIN:'https://maker.test'}});broadcasts.usePrepare(quotes.prepare);
 const quote=(id,name,minutes,grams,bonus=0)=>db.transaction(async()=>{await db.run("INSERT INTO projects(id,family_id,name,description,participant,kind,size,color,quantity,status,created,updated,minutes,grams,material,material_rate,extra_rate,quote_note,bonus_cents) VALUES(?,1,?,'d','Fabio','idea','P','Azul',1,'approval','x','x',?,?,'PLA',15000,500,'Recado.',?)",id,name,minutes,grams,bonus);await quotes.queue(1,{id:1,role:'admin'});});
 return {db,quote,quotes,billing,broadcasts,credits,sent,created,cancelled,charged,wait:m=>{time+=m*60000;},guardian:{id:2,name:'Fabio Teste',email:'g@x.test',role:'guardian',family_id:1}};
}
test('dois orçamentos viram uma mensagem com a soma, o que falta e um PIX só',async t=>{
 const f=await fixture(t);
 await f.quote(46,'Casa presépio',186,140);await f.broadcasts.tick();assert.equal(f.sent.length,0);
 f.wait(7);await f.quote(41,'Mini Ave Maria',792,135,2875);
 f.wait(5);await f.broadcasts.tick();assert.equal(f.sent.length,0,'o segundo orçamento reinicia a espera');
 f.wait(6);await f.broadcasts.tick();assert.equal(f.sent.length,1);const m=f.sent[0];
 assert.match(m,/Olá, Fabio! Sua família tem 2 orçamentos/);assert.match(m,/#041 "Mini Ave Maria": R\$ 57,50/);assert.match(m,/#046 "Casa presépio": R\$ 36,50/);
 assert.match(m,/Total: R\$ 94,00\nCréditos da família: R\$ 10,58\n\*Faltam R\$ 83,42\*/);
 assert.match(m,/Sugerimos adicionar R\$ 150,00.*sobram R\$ 66,58/);assert.match(m,/PIX de R\$ 150,00 pronto para pagar: https:\/\/www\.asaas\.com\/i\/1/);
 assert.match(m,/a partir de R\$ 83,42: https:\/\/maker\.test\/\?creditos=8342/);
 assert.equal(f.created.length,1);assert.equal(f.created[0].amountCents,15000);assert.equal(f.charged.length,0,'sem segunda mensagem de cobrança');
 await f.broadcasts.tick();assert.equal(f.sent.length,1);
 // Um terceiro orçamento que ainda cabe no PIX aberto reaproveita o mesmo link.
 await f.quote(47,'Chaveiro',60,10);f.wait(11);await f.broadcasts.tick();assert.equal(f.sent.length,2);assert.match(f.sent[1],/3 orçamentos/);assert.match(f.sent[1],/asaas\.com\/i\/1/);assert.equal(f.created.length,1);
 // Acima do valor do PIX aberto: troca por um maior.
 await f.quote(48,'Castelo',1200,500);f.wait(11);await f.broadcasts.tick();assert.deepEqual(f.cancelled,['pay_1']);assert.equal(f.created.length,2);
 const missing=(await f.db.withRequest(()=>f.quotes.open(1))).missing;assert.equal(f.created[1].amountCents,missing);assert.ok(missing>15000);
});
test('a família escolhe outro valor; o pagamento vale para todos e lista o que falta aprovar',async t=>{
 const f=await fixture(t);await f.quote(41,'Ave Maria',792,135,2875);await f.quote(46,'Casa',186,140);f.wait(11);await f.broadcasts.tick();
 assert.ok((await f.quotes.chosen(1,15000,f.guardian)).startsWith('quotes:'));assert.equal(f.cancelled.length,0);
 assert.equal(await f.quotes.chosen(1,8342,f.guardian),null);assert.deepEqual(f.cancelled,['pay_1']);
 const c=await f.billing.create({familyId:1,purpose:'credit',method:'pix_cash',amountCents:8342,requestKey:'credit:1:abc',customer:{document:'52998224725'}},f.guardian);
 assert.equal(f.charged.length,1);
 assert.match(plain(await f.db.withRequest(()=>f.quotes.afterPayment(1))),/ainda faltam R\$ 83,42/);
 await f.billing.handleEvent({type:'payment.paid',externalReference:c.id,gatewayChargeId:'pay_2',amountCents:8342,paidDate:'2026-12-24'});
 const text=plain(await f.db.withRequest(()=>f.quotes.afterPayment(1)));assert.match(text,/já cobre seus 2 orçamentos/);assert.match(text,/pedido=41/);assert.match(text,/pedido=46/);
 assert.equal((await f.db.all("SELECT id FROM projects WHERE status='approval'")).length,2,'pagar não aprova sozinho');
});
test('orçamento aprovado antes do envio não gera mensagem nem PIX',async t=>{
 const f=await fixture(t);await f.quote(45,'Personagens',60,10);await f.db.transaction(()=>f.db.run("UPDATE projects SET status='queued' WHERE id=45"));
 f.wait(11);await f.broadcasts.tick();assert.equal(f.sent.length,0);assert.equal(f.created.length,0);assert.equal((await f.db.one('SELECT status FROM broadcast_deliveries')).status,'cancelled');
});
test('sem CPF, com cobrança pausada ou Asaas fora do ar, a mensagem segue com o link do portal',async t=>{
 for(const o of [{document:''},{billingEnabled:0},{createCharge:async()=>{throw new Error('fora');}}])await t.test(JSON.stringify(Object.keys(o)),async s=>{
  const f=await fixture(s,o);await f.quote(41,'Ave Maria',792,135,2875);f.wait(11);await f.broadcasts.tick();
  assert.equal(f.sent.length,1);assert.doesNotMatch(f.sent[0],/pronto para pagar/);assert.match(f.sent[0],/Gere o PIX aqui, a partir de R\$ 46,92: https:\/\/maker\.test\/\?creditos=15000/);
 });
});
