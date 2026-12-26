import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {once} from 'node:events';

// Créditos da família (desde 28/11/2026): a mensalidade e as recargas entram no saldo,
// o pedido aprovado reserva o valor e a conclusão debita o consumo real. Sem PIX por pedido.
test('créditos: saldo insuficiente bloqueia, reserva na aprovação, débito ao concluir e estornos',async t=>{
 const data=await mkdtemp(join(tmpdir(),'maker-credits-'));
 const child=spawn(process.execPath,['server.mjs'],{cwd:new URL('..',import.meta.url),env:{...process.env,DATA_DIR:data,PORT:'3201',HOST:'127.0.0.1',MODEL_LOOKUP:'off',ASAAS_API_KEY:'',ASAAS_WEBHOOK_TOKEN:''},stdio:['ignore','pipe','pipe']});
 t.after(async()=>{if(child.exitCode===null){child.kill();await once(child,'exit');}await rm(data,{recursive:true,force:true});});
 await Promise.race([once(child.stdout,'data'),once(child,'exit').then(()=>{throw new Error('Servidor não iniciou.');})]);
 const base='http://127.0.0.1:3201',pass='Testing123!';
 function client(){let cookie='';return async(path,b,status=200)=>{const r=await fetch(base+'/api'+path,{method:b===undefined?'GET':'POST',headers:{...(b===undefined?{}:{'Content-Type':'application/json'}),Cookie:cookie},body:b===undefined?undefined:JSON.stringify(b)});if(r.headers.get('set-cookie'))cookie=r.headers.get('set-cookie').split(';')[0];const value=await r.json();assert.equal(r.status,status,`${path}: ${JSON.stringify(value)}`);return value;};}
 const admin=client(),guardian=client(),learner=client(),other=client();
 await admin('/setup',{name:'Emerson',email:'admin@credits.test',password:pass});
 // Instalação nova: hora fixa de R$ 5, sem franquia de horas, sem anuidade.
 const cfg=(await admin('/dashboard')).config;
 assert.equal(cfg.extra,500);assert.equal(cfg.hours,0);assert.equal(cfg.annual,undefined);
 await admin('/families',{name:'Família Anual',plan:'annual'},400);
 const family=await admin('/families',{name:'Família Crédito',plan:'monthly'});
 const rival=await admin('/families',{name:'Família Vizinha',plan:'monthly'});
 const inv=await admin('/invites',{familyId:family.id,role:'guardian'}),linv=await admin('/invites',{familyId:family.id,role:'learner'}),oinv=await admin('/invites',{familyId:rival.id,role:'guardian'});
 await guardian('/register',{token:inv.token,name:'Marina',email:'marina@credits.test',password:pass});
 await learner('/register',{token:linv.token,name:'Ana',email:'ana@credits.test',password:pass});
 await other('/register',{token:oinv.token,name:'Paulo',email:'paulo@credits.test',password:pass});
 await guardian('/profile',{name:'Marina',whatsapp:'64999990002',theme:'space',avatar:'rocket',experience:'guided'});
 const empty=await guardian('/billing/credits');
 assert.deepEqual({balance:empty.balance,held:empty.held,available:empty.available,entries:empty.entries},{balance:0,held:0,available:0,entries:[]});
 await other('/billing/credits?family='+family.id,undefined,404);
 assert.deepEqual((await guardian('/dashboard')).credits,{balance:0,held:0,available:0});
 assert.equal((await guardian('/dashboard')).creditsStarted,false);

 // 2 h a R$ 5 + 100 g de PLA a R$ 120/kg = R$ 10 + R$ 12 = R$ 22.
 async function quoted(name,minutes=120,grams=100){const p=await guardian('/projects',{name,description:'Peça',participant:'Ana',kind:'idea',size:'Pequeno',color:'Azul',quantity:1});await guardian(`/projects/${p.id}/submit`,{});await admin(`/projects/${p.id}/quote`,{minutes,grams,material:'PLA',note:'Pronta.'});return {id:p.id,view:await guardian(`/projects/${p.id}`)};}
 const a=await quoted('Chaveiro');
 assert.equal(a.view.quote.included,0);assert.equal(a.view.quote.total,2200);assert.equal(a.view.quote.credits,0);assert.equal(a.view.quote.creditsAfter,-2200);
 const notices=async()=>(await admin('/messages')).history.filter(h=>h.id.startsWith('quotes-'));
 let queued=await notices();assert.equal(queued.length,1);assert.equal(queued[0].counts.pending,1);assert.match(queued[0].body,/Faltam R\$\s?22,00/);
 const blocked=await guardian(`/projects/${a.id}/approve`,{total:a.view.quote.total,included:0},402);
 assert.match(blocked.error,/Créditos insuficientes.*R\$\s?22,00.*Adicione/);
 await admin(`/projects/${a.id}/approvefamily`,{confirmed:true,total:2200,included:0},402);

 // A equipe lança o saldo inicial; o financeiro é quem ajusta, a família não.
 await guardian('/billing/credits/adjust',{familyId:family.id,cents:15000,reason:'Saldo inicial'},403);
 await admin('/billing/credits/adjust',{familyId:family.id,cents:0,reason:'Nada'},400);
 const seeded=await admin('/billing/credits/adjust',{familyId:family.id,cents:15000,reason:'Mensalidade de novembro convertida em créditos',requestKey:'initial-balance-1'});
 assert.equal(seeded.balance,15000);
 const again=await admin('/billing/credits/adjust',{familyId:family.id,cents:15000,reason:'Repetido',requestKey:'initial-balance-1'});
 assert.equal(again.added,false);assert.equal(again.balance,15000);

 await guardian(`/projects/${a.id}/approve`,{total:2200,included:0});
 let wallet=await guardian('/billing/credits');
 assert.equal(wallet.balance,15000);assert.equal(wallet.held,2200);assert.equal(wallet.available,12800);
 assert.match((await guardian(`/projects/${a.id}`)).events.map(e=>e.text).join('\n'),/R\$\s?22,00 reservados dos créditos/);

 // Consumo real menor: debita só o que foi usado. A peça fica paga e a retirada conclui o pedido.
 await admin(`/projects/${a.id}/start`,{checked:true});
 await admin(`/projects/${a.id}/finish`,{minutes:60,grams:50});
 const done=await guardian(`/projects/${a.id}`);
 assert.equal(done.status,'ready');assert.equal(done.charge,1100);assert.equal(done.paid,1);
 assert.match(done.events.map(e=>e.text).join('\n'),/R\$\s?11,00 debitados dos créditos da família \(saldo: R\$\s?139,00\)/);
 wallet=await guardian('/billing/credits');
 assert.equal(wallet.balance,13900);assert.equal(wallet.held,0);assert.equal(wallet.available,13900);
 assert.deepEqual(wallet.entries.map(e=>[e.kind,e.cents]),[['debit',-1100],['adjust',15000]]);
 assert.equal(wallet.entries[0].projectId,a.id);
 await guardian(`/projects/${a.id}/collect`,{});
 assert.equal((await guardian(`/projects/${a.id}`)).status,'completed');
 // Não existe mais PIX por pedido.
 await admin(`/projects/${a.id}/charge`,{method:'pix_cash'},409);

 // Isentar depois de concluir devolve o débito, sem duplicar nas chamadas seguintes.
 const b=await quoted('Presente',60,50);
 queued=await notices();assert.equal(queued.length,1);assert.ok(queued[0].body.includes('?pedido='+b.id));assert.doesNotMatch(queued[0].body,/Faltam/);assert.match(queued[0].body,/Seus créditos cobrem/);
 await guardian(`/projects/${b.id}/approve`,{total:b.view.quote.total,included:0});
 await admin(`/projects/${b.id}/finish`,{minutes:60,grams:50});
 assert.equal((await guardian('/billing/credits')).balance,12800);
 await admin(`/projects/${b.id}/exempt`,{});
 wallet=await guardian('/billing/credits');
 assert.equal(wallet.balance,13900);
 assert.deepEqual(wallet.entries.slice(0,2).map(e=>[e.kind,e.cents]),[['refund',1100],['debit',-1100]]);

 // Cancelar antes de imprimir libera a reserva sem lançar nada.
 const c=await quoted('Cancelado');
 await guardian(`/projects/${c.id}/approve`,{total:2200,included:0});
 assert.equal((await guardian('/billing/credits')).available,11700);
 await guardian(`/projects/${c.id}/cancel`,{});
 wallet=await guardian('/billing/credits');
 assert.equal(wallet.available,13900);assert.equal(wallet.entries.length,4);

 // Falha da máquina: nada debitado.
 const d=await quoted('Falhou');
 await guardian(`/projects/${d.id}/approve`,{total:2200,included:0});
 await admin(`/projects/${d.id}/start`,{checked:true});
 await admin(`/projects/${d.id}/fail`,{reason:'Descolou da mesa'});
 assert.equal((await guardian('/billing/credits')).available,13900);

 // Recarga por PIX (sem Asaas: pedido manual que o financeiro confirma). Aprendiz não gera cobrança.
 await learner('/billing/credits/pix',{amountCents:5000},403);
 await guardian('/billing/credits/pix',{amountCents:100},400);
 const pix=await guardian('/billing/credits/pix',{amountCents:5000,requestKey:'topup-family-0001'});
 assert.equal(pix.purpose,'credit');assert.equal(pix.amountCents,5000);assert.equal(pix.provider,'manual');assert.equal(pix.method,'pix_cash');
 assert.equal((await guardian('/billing/credits/pix',{amountCents:5000,requestKey:'topup-family-0001'})).id,pix.id);
 const busy=await guardian('/billing/credits/pix',{amountCents:7000,requestKey:'topup-family-0002'},409);
 assert.match(busy.error,/PIX de créditos aguardando pagamento/);
 assert.equal((await guardian('/billing/credits')).balance,13900);
 await admin(`/billing/charges/${pix.id}/manual`,{});
 wallet=await guardian('/billing/credits');
 assert.equal(wallet.balance,18900);assert.equal(wallet.entries[0].kind,'topup');assert.equal(wallet.entries[0].cents,5000);
 // Confirmar de novo não duplica.
 await admin(`/billing/charges/${pix.id}/manual`,{});
 assert.equal((await guardian('/billing/credits')).balance,18900);

 // O administrador gera o PIX com o valor combinado para outra família; a mensalidade também vira crédito.
 const forRival=await admin('/billing/credits/pix',{familyId:rival.id,amountCents:4250});
 assert.equal(forRival.familyId,rival.id);assert.equal(forRival.amountCents,4250);
 await other('/billing/credits/pix',{familyId:family.id,amountCents:5000},403);
 await admin(`/billing/charges/${forRival.id}/manual`,{});
 const fee=await admin('/billing/charges',{familyId:rival.id,purpose:'membership',method:'pix_cash',requestKey:'membership-rival-1',customer:{name:'Paulo',email:'paulo@credits.test'}});
 assert.equal(fee.amountCents,15000);
 await admin('/billing/charges',{familyId:rival.id,purpose:'membership',plan:'annual',method:'card_installments',requestKey:'annual-rival-1',customer:{name:'Paulo',email:'paulo@credits.test'}},400);
 await admin(`/billing/charges/${fee.id}/manual`,{});
 const rivalWallet=await other('/billing/credits');
 assert.equal(rivalWallet.balance,19250);
 assert.deepEqual(rivalWallet.entries.map(e=>e.kind).sort(),['membership','topup']);
 // Mensalidade registrada à mão pelo financeiro também entra nos créditos.
 await admin('/payments',{familyId:family.id,description:'Mensalidade de dezembro',cents:15000,requestKey:'manual-fee-dec-0001'});
 assert.equal((await guardian('/billing/credits')).balance,33900);
 assert.equal((await guardian('/dashboard')).creditsStarted,true);
 const team=await admin('/dashboard');
 assert.equal(team.families.find(f=>f.id===family.id).credits.balance,33900);
 assert.equal(team.families.find(f=>f.id===rival.id).credits.available,19250);
});
