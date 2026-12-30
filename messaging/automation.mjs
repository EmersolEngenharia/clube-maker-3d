import {randomUUID} from 'node:crypto';
import {localDate} from '../quota.mjs';
import {isAdmin,canFinance} from '../permissions.mjs';
import {EvolutionClient,whatsappNumber,payerDocument} from './evolution.mjs';
import {familyReport,previousMonth} from './reports.mjs';
import {ProviderError,checkoutURL} from '../payments/provider.mjs';
const money=n=>new Intl.NumberFormat('pt-BR',{style:'currency',currency:'BRL'}).format(n/100);
// The sentence that accompanies the Asaas link. PIX stays the wording of today's automatic charges.
export function paymentPhrase(method,installments){
 const times=method==='card_installments'&&Number(installments)>1?` em ${installments}x sem juros`:'';
 if(method==='card_installments'||method==='card_recurring')return `Pague no cartão${times} com segurança pelo Asaas`;
 if(typeof method==='string'&&method.startsWith('pix'))return 'Pague por PIX com segurança pelo Asaas';
 return 'Pague com segurança pelo Asaas';
}
export function createAutomation({db,billing,asaas,env=process.env,evolution,clock=()=>new Date(),fail=(m,s=400)=>{throw Object.assign(new Error(m),{status:s});}}){
 const client=evolution||new EvolutionClient({url:env.EVOLUTION_URL,key:env.EVOLUTION_API_KEY,instance:env.EVOLUTION_INSTANCE});
 const enabled=()=>env.WHATSAPP_AUTOMATION_ENABLED==='true'&&client.configured;
 const stamp=()=>clock().toISOString(),day=()=>localDate(clock()),hour=()=>Number(new Intl.DateTimeFormat('en-GB',{timeZone:'America/Sao_Paulo',hour:'2-digit',hourCycle:'h23'}).format(clock()));
 let running=false;
 // A consulta roda a cada minuto e uma falha isolada se resolve sozinha: o aviso só aparece depois de FAILURE_LIMIT
 // ciclos seguidos com erro, com motivo e horário, e some quando a consulta volta a funcionar.
 const FAILURE_LIMIT=3,failureNote='Falha na automação',failures=new Map();
 async function failed(fid,e){
  const reason=e instanceof ProviderError?e.reason||e.message:'erro interno do portal',n=(failures.get(fid)||0)+1;failures.set(fid,n);
  console.error(`Automação da família ${fid}: falha ${n} seguida: ${reason}`+(e instanceof ProviderError?'':` (${e?.code||e?.name||'Error'})`));
  if(n<FAILURE_LIMIT)return;
  const at=new Intl.DateTimeFormat('pt-BR',{timeZone:'America/Sao_Paulo',day:'2-digit',month:'2-digit',hour:'2-digit',minute:'2-digit'}).format(clock());
  await block(fid,`${failureNote} em ${at}: ${String(reason).replace(/\.$/,'')}. O portal tenta de novo a cada minuto. Se o aviso continuar, confira a integração e as cobranças.`.slice(0,600));
 }
 async function recovered(a){failures.delete(a.family_id);if(String(a.last_error||'').startsWith(failureNote))await db.transaction(()=>db.run("UPDATE family_automation SET last_error=NULL,updated=? WHERE family_id=? AND last_error LIKE ?",stamp(),a.family_id,failureNote+'%'));}
 async function seed(){await db.run("INSERT INTO family_automation(family_id,primary_guardian_id,created,updated) SELECT f.id,(SELECT MIN(u.id) FROM users u WHERE u.family_id=f.id AND u.role IN ('guardian','admin')),?,? FROM families f WHERE NOT EXISTS(SELECT 1 FROM family_automation a WHERE a.family_id=f.id)",stamp(),stamp());await db.run("UPDATE family_automation SET primary_guardian_id=(SELECT MIN(u.id) FROM users u WHERE u.family_id=family_automation.family_id AND u.role IN ('guardian','admin')) WHERE primary_guardian_id IS NULL");}
 async function recipient(fid){return db.one("SELECT u.id,u.name,u.email,u.family_id,c.whatsapp FROM family_automation a JOIN users u ON u.id=a.primary_guardian_id AND u.family_id=a.family_id AND u.role IN ('guardian','admin') LEFT JOIN guardian_contacts c ON c.user_id=u.id WHERE a.family_id=?",fid);}
 async function enqueue({key,fid,kind,contract=null,charge=null,due=null,period=null,at=stamp()}){await db.run("INSERT INTO whatsapp_outbox(id,dedupe_key,family_id,kind,contract_id,charge_id,due_date,report_period,available_at,created,updated) VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(dedupe_key) DO NOTHING",randomUUID(),key,fid,kind,contract,charge,due,period,at,stamp(),stamp());}
 async function enrolled(fid,uid,b){const document=payerDocument(b.document),phone=whatsappNumber(b.whatsapp);if(!document||!phone)fail('Informe CPF/CNPJ válido e WhatsApp celular com DDD.');const n=b.plan==='annual'?Number(b.installments):1;if(!Number.isInteger(n)||n<1||n>12)fail('Escolha de 1 a 12 parcelas.');await db.run('INSERT INTO guardian_contacts(user_id,whatsapp) VALUES(?,?) ON CONFLICT(user_id) DO UPDATE SET whatsapp=excluded.whatsapp',uid,phone);await db.run('INSERT INTO family_automation(family_id,primary_guardian_id,document,installments,start_date,created,updated) VALUES(?,?,?,?,?,?,?)',fid,uid,document,n,day(),stamp(),stamp());}
 const settingsView=(fid,a,g)=>({familyId:fid,primaryGuardianId:a.primary_guardian_id,documentPresent:Boolean(a.document),documentEnding:a.document? a.document.slice(-4):'',installments:a.installments,billingEnabled:Boolean(a.billing_enabled),reportsEnabled:Boolean(a.reports_enabled),specialCondition:Boolean(a.special_condition),state:a.state,startDate:a.start_date,lastError:a.last_error,guardians:g});
 async function settings(u,fid){if(!canFinance(u)&&!(u.role==='guardian'&&u.family_id===fid))fail('Acesso não autorizado.',403);await seed();const a=await db.one('SELECT * FROM family_automation WHERE family_id=?',fid);if(!a)fail('Família não encontrada.',404);const g=await db.all("SELECT u.id,u.name,u.email,c.whatsapp FROM users u LEFT JOIN guardian_contacts c ON c.user_id=u.id WHERE u.family_id=? AND u.role IN ('guardian','admin') ORDER BY u.id",fid);return settingsView(fid,a,g);}
 async function save(u,b){const fid=Number(b.familyId);await db.transaction(async()=>{const a=await settings(u,fid);if(!canFinance(u)&&u.id!==a.primaryGuardianId)fail('Somente o responsável principal ou o financeiro pode alterar esta configuração.',403);const uid=Number(b.primaryGuardianId||a.primaryGuardianId);const g=await db.one("SELECT id FROM users WHERE id=? AND family_id=? AND role IN ('guardian','admin')",uid,fid);if(!g)fail('Escolha um responsável da família.');const current=await db.one('SELECT * FROM family_automation WHERE family_id=?',fid);if(uid!==current.primary_guardian_id&&!b.document)fail('Informe o CPF/CNPJ do novo responsável principal.');const document=b.document?payerDocument(b.document):current.document;if(b.document&&!document)fail('CPF/CNPJ inválido.');if(b.whatsapp!==undefined){const n=whatsappNumber(b.whatsapp);if(!n)fail('WhatsApp inválido.');await db.run('INSERT INTO guardian_contacts(user_id,whatsapp) VALUES(?,?) ON CONFLICT(user_id) DO UPDATE SET whatsapp=excluded.whatsapp',uid,n);}
 const n=Number(b.installments??current.installments);if(!Number.isInteger(n)||n<1||n>12)fail('Escolha de 1 a 12 parcelas.');
 if(b.plan!==undefined){if(b.plan==='annual')fail('A anuidade foi encerrada. A participação é pela mensalidade, que vira créditos para imprimir.');if(b.plan!=='monthly')fail('Plano inválido.');const c=await db.one("SELECT id FROM billing_contracts WHERE family_id=? AND status IN ('creating','pending','active','past_due','needs_review') AND purpose='membership'",fid);if(c&&current.state!=='renewal'&&b.plan!==(await db.one('SELECT plan FROM families WHERE id=?',fid)).plan)fail('Encerre a cobrança existente antes de mudar o plano.');await db.run('UPDATE families SET plan=? WHERE id=?',b.plan,fid);}
 const special=canFinance(u)&&b.specialCondition!==undefined?(b.specialCondition?1:0):current.special_condition;
 await db.run('UPDATE family_automation SET primary_guardian_id=?,document=?,installments=?,billing_enabled=?,reports_enabled=?,special_condition=?,updated=?,last_error=NULL WHERE family_id=?',uid,document,n,b.billingEnabled===undefined?current.billing_enabled:b.billingEnabled?1:0,b.reportsEnabled===undefined?current.reports_enabled:b.reportsEnabled?1:0,special,stamp(),fid);
 // Explicit renewal starts a fresh cycle only after the old paid period ended.
 if(b.renew===true){if(current.state!=='renewal')fail('A família não está em renovação.');await db.run("UPDATE family_automation SET state='new',contract_id=NULL,start_date=? WHERE family_id=?",day(),fid);}
 await db.run('INSERT INTO audit_log(user_id,action,target,created) VALUES(?,?,?,?)',u.id,'automation.settings',String(fid),stamp());});return db.withRequest(()=>settings(u,fid));}
 async function block(fid,message){await db.transaction(()=>db.run("UPDATE family_automation SET state=CASE WHEN state='new' THEN 'blocked' ELSE state END,last_error=?,updated=? WHERE family_id=?",message,stamp(),fid));}
 async function special(fid){return db.one("SELECT b.code FROM benefits b LEFT JOIN benefit_terms t ON t.code=b.code WHERE b.family_id=? AND b.kind='discount' AND b.used=0 AND (t.expires_on IS NULL OR t.expires_on>=?) LIMIT 1",fid,day());}
 async function onCharge(c){if(c.provider!=='asaas')return {queued:false};let queued=false;await db.transaction(async()=>{await seed();if(c.purpose==='membership')await db.run("UPDATE family_automation SET state='linked',contract_id=?,last_error=NULL,updated=? WHERE family_id=?",c.id,stamp(),c.familyId);if(c.checkoutUrl){await enqueue({key:'invoice:'+c.id+':'+c.gatewayChargeId,fid:c.familyId,kind:'invoice',contract:c.id,charge:c.gatewayChargeId,due:c.dueDate||day()});const g=await recipient(c.familyId);queued=enabled()&&Boolean(whatsappNumber(g?.whatsapp));}});return {queued};}
 async function createInitial(a){const g=await db.withRequest(()=>recipient(a.family_id));if(!g||!whatsappNumber(g.whatsapp)||!payerDocument(a.document)){await block(a.family_id,'Complete o responsável principal, CPF/CNPJ e WhatsApp para emitir e enviar.');return;}if(a.special_condition||await db.withRequest(()=>special(a.family_id))){await block(a.family_id,'Condição especial ou cupom: revisão do financeiro necessária.');return;}
 const existing=await db.withRequest(()=>db.one("SELECT * FROM billing_contracts WHERE family_id=? AND purpose='membership' AND status IN ('creating','pending','active','past_due','needs_review') AND (plan!='annual' OR current_period_end IS NULL OR current_period_end>=?) ORDER BY created DESC LIMIT 1",a.family_id,day()));
 if(existing){if(existing.provider==='asaas')await db.transaction(()=>db.run("UPDATE family_automation SET state='linked',contract_id=?,last_error=NULL,updated=? WHERE family_id=?",existing.id,stamp(),a.family_id));else await block(a.family_id,'Há uma solicitação manual em andamento. Confira antes de emitir.');return;}
 const received=await db.withRequest(()=>db.one("SELECT id FROM cash_entries WHERE family_id=? AND scope='club' AND kind='income' AND category='membership' AND voided_at IS NULL AND entry_date>=? LIMIT 1",a.family_id,day().slice(0,7)+'-01'));
 if(received&&!a.start_date){await block(a.family_id,'Há participação já recebida neste mês. Defina a próxima cobrança após conferência.');return;}
 // A anuidade foi encerrada em 28/11/2026: toda nova participação é a mensalidade em PIX, que vira créditos.
 const u={...g,role:'guardian'},plan='monthly';
 await billing.create({familyId:a.family_id,requestKey:'automatic:'+a.family_id+':'+(a.start_date||day().slice(0,7)),plan,method:plan==='monthly'?'pix_recurring':'card_installments',installments:plan==='annual'?a.installments:undefined,customer:{name:g.name,email:g.email,document:a.document,phone:g.whatsapp},automatic:true},u);
 }
 // A family that paid a credit top-up worth at least the monthly fee, from 20 days before the due date on, already
 // put that month's money into the club: the membership reminder would read as a false "you did not pay".
 async function creditCovers(fid,due,cents){if(!/^\d{4}-\d{2}-\d{2}$/.test(String(due||'')))return false;const from=new Date(due+'T12:00:00Z');from.setUTCDate(from.getUTCDate()-20);
  const r=await db.withRequest(()=>db.one("SELECT COALESCE(SUM(r.amount_cents),0) AS total FROM billing_receipts r JOIN billing_contracts b ON b.id=r.contract_id WHERE b.family_id=? AND b.purpose='credit' AND r.status='paid' AND r.created>=?",fid,from.toISOString().slice(0,10)));return Number(r?.total||0)>=Number(cents||0)&&Number(cents)>0;}
 const coveredNote='Créditos avulsos pagos cobrem a mensalidade em aberto: aviso de vencida não enviado. Confira e cancele a mensalidade no Asaas.';
 async function scanInvoices(a){const c=await db.withRequest(()=>db.one('SELECT * FROM billing_contracts WHERE id=?',a.contract_id));if(!c||c.provider!=='asaas')return;
 if(['cancelled','refunded','needs_review','creating'].includes(c.status))return;
 if(c.plan==='annual'&&c.current_period_end&&c.current_period_end<day()){
  await db.transaction(async()=>{await db.run("UPDATE family_automation SET state='renewal',updated=? WHERE family_id=?",stamp(),a.family_id);await enqueue({key:'renewal:'+c.id,fid:a.family_id,kind:'renewal',contract:c.id});});return;
 }
 // Card installments are a single annual purchase: send its checkout once, not a new annual purchase per installment.
 let rows=[];
 if(c.gateway_subscription_id){for(let offset=0;offset<1000;offset+=100){const d=await asaas.call('/subscriptions/'+encodeURIComponent(c.gateway_subscription_id)+'/payments?limit=100&offset='+offset);rows.push(...(d.data||[]));if(!d.hasMore)break;}}
 else if(c.gateway_charge_id)rows=[await asaas.call('/payments/'+encodeURIComponent(c.gateway_charge_id))];
 const yesterday=new Date(day()+'T12:00:00Z');yesterday.setUTCDate(yesterday.getUTCDate()-1);const yd=yesterday.toISOString().slice(0,10);
 for(const p of rows){if(p.externalReference!==c.id||!p.id||!checkoutURL(p.invoiceUrl)||!['PENDING','OVERDUE'].includes(p.status))continue;const due=p.dueDate;if(typeof due!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(due))continue;
 if(due===day()&&hour()>=9)await db.transaction(()=>enqueue({key:'invoice:'+c.id+':'+p.id,fid:a.family_id,kind:'invoice',contract:c.id,charge:p.id,due}));
 if(due===yd&&hour()>=9){if(c.purpose==='membership'&&await creditCovers(a.family_id,due,c.amount_cents)){await db.transaction(()=>db.run('UPDATE family_automation SET last_error=?,updated=? WHERE family_id=?',coveredNote,stamp(),a.family_id));continue;}await db.transaction(()=>enqueue({key:'overdue:'+c.id+':'+p.id,fid:a.family_id,kind:'overdue',contract:c.id,charge:p.id,due}));}
 }
 }
 async function diagnostic(u,test=false){if(!isAdmin(u))fail('Ação exclusiva da administração.',403);const base={enabled:enabled(),configured:client.configured,url:env.EVOLUTION_URL||'',instance:client.instance||'',keyPresent:Boolean(env.EVOLUTION_API_KEY),schedule:'Dia 1 às 09h, America/Sao_Paulo; lembrete D+1 às 09h'};if(!test||!client.configured)return base;try{return {...base,...await client.diagnostic()};}catch{return {...base,connected:false,error:'Não foi possível conectar à instância. Confira o runtime e a Evolution.'};}}
 async function overview(u){if(!canFinance(u)&&u.role!=='guardian')fail('Acesso não autorizado.',403);const all=canFinance(u),scope=all?[]:[u.family_id];
 // Read-only and batched: one round trip regardless of how many families exist. Seeding writes under the
 // global write lock, so it only runs when a family really lacks (or can now fill) its automation row.
 const read=()=>db.withRequest(()=>db.snapshot({
  missing:{sql:"SELECT 1 AS n WHERE EXISTS(SELECT 1 FROM families f WHERE NOT EXISTS(SELECT 1 FROM family_automation a WHERE a.family_id=f.id)) OR EXISTS(SELECT 1 FROM family_automation a WHERE a.primary_guardian_id IS NULL AND EXISTS(SELECT 1 FROM users u WHERE u.family_id=a.family_id AND u.role IN ('guardian','admin')))"},
  families:{sql:'SELECT a.*,f.name,f.plan FROM family_automation a JOIN families f ON f.id=a.family_id WHERE '+(all?'f.archived_at IS NULL':'a.family_id=?')+' ORDER BY a.family_id',params:scope},
  guardians:{sql:"SELECT u.id,u.name,u.email,u.family_id,c.whatsapp FROM users u LEFT JOIN guardian_contacts c ON c.user_id=u.id WHERE u.role IN ('guardian','admin') AND u.family_id IS NOT NULL"+(all?'':' AND u.family_id=?')+' ORDER BY u.id',params:scope},
  outbox:{sql:'SELECT id,family_id,kind,status,due_date,report_period,last_error,delivery_status,created,updated FROM whatsapp_outbox'+(all?'':' WHERE family_id=?')+' ORDER BY created DESC LIMIT 100',params:scope}
 }));
 let d=await read();
 if(d.missing.length){await db.transaction(()=>seed());d=await read();}
 const families=d.families.map(a=>({...settingsView(a.family_id,a,d.guardians.filter(g=>g.family_id===a.family_id).map(({family_id,...g})=>g)),name:a.name,plan:a.plan}));
 return {families,outbox:d.outbox,enabled:enabled(),canManage:all,instance:all?client.instance||null:null};}
 async function deliver(job){const context=await db.withRequest(async()=>({a:await db.one('SELECT * FROM family_automation WHERE family_id=?',job.family_id),g:await recipient(job.family_id)}));const {a,g}=context;if(!a||!g||!whatsappNumber(g.whatsapp))return {skip:'Responsável principal sem WhatsApp válido.'};
 if(job.kind==='report'){if(!a.reports_enabled)return {cancel:true};return {number:g.whatsapp,text:(await db.withRequest(()=>familyReport(db,job.family_id,job.report_period))).text};}
 if(!a.billing_enabled)return {cancel:true};
 // A print charge is not a membership: discounts and special conditions of the plan do not hold its link back.
 const project=job.contract_id?await db.withRequest(()=>db.one("SELECT p.id,p.name,p.actual_minutes,p.minutes,p.actual_grams,p.grams,p.material FROM billing_contracts b JOIN projects p ON p.id=b.project_id WHERE b.id=? AND b.purpose='project'",job.contract_id)):null;
 if(!project&&(a.special_condition||await db.withRequest(()=>special(job.family_id))))return {cancel:true};
 if(job.kind==='renewal')return {number:g.whatsapp,text:`Olá, ${g.name}! O período anual da sua família terminou. A anuidade foi encerrada: a participação agora é pela mensalidade no PIX, que vira créditos para imprimir. Ative pelo portal: ${env.PUBLIC_ORIGIN||'https://maker3d.emersol.ai'}/\nEquipe Financeiro`};
 const c=await db.withRequest(()=>db.one('SELECT * FROM billing_contracts WHERE id=?',job.contract_id));if(!c||['cancelled','refunded'].includes(c.status))return {cancel:true};
 const p=await asaas.call('/payments/'+encodeURIComponent(job.charge_id));if(p.externalReference!==c.id||!['PENDING','OVERDUE'].includes(p.status))return {cancel:true};const url=checkoutURL(p.invoiceUrl);if(!url)return {skip:'Link de pagamento ainda indisponível.'};
 if(job.kind==='overdue'&&c.purpose==='membership'&&await creditCovers(job.family_id,p.dueDate,c.amount_cents))return {cancel:true};
 const label=job.kind==='overdue'?'Lembrete: sua cobrança venceu ontem. Se já pagou, aguarde a confirmação.':'Seu link de pagamento está disponível.';
 const phrase=paymentPhrase(c.method,c.installments);
 if(project){const m=project.actual_minutes??project.minutes,h=Math.floor(m/60);return {number:g.whatsapp,text:`Olá, ${g.name}! ${label}\nImpressão #${String(project.id).padStart(3,'0')} "${project.name}" no Clube Maker 3D: ${money(c.amount_cents)}.\n${h?h+' h ':''}${m%60} min de impressão · ${project.actual_grams??project.grams} g de ${project.material}.\nVencimento: ${p.dueDate.split('-').reverse().join('/')}.\n${phrase}: ${url}\nAssim que o pagamento cair, a baixa é automática.\nEquipe Financeiro`};}
 if(c.purpose==='credit')return {number:g.whatsapp,text:`Olá, ${g.name}! ${label}\nCréditos de impressão do Clube Maker 3D: ${money(c.amount_cents)}.\n${phrase}: ${url}\nAssim que o PIX cair, o valor entra nos créditos da família. Créditos não vencem.\nEquipe Financeiro`};
 return {number:g.whatsapp,text:`Olá, ${g.name}! ${label}\n${c.plan==='monthly'?'Mensalidade':'Plano anual'} do Clube Maker 3D: ${money(c.amount_cents)}. O valor vira créditos para imprimir.\nVencimento: ${p.dueDate.split('-').reverse().join('/')}.\n${phrase}: ${url}\nEquipe Financeiro`};
 }
 async function tick(){if(running||!enabled())return;running=true;try{
  await db.transaction(async()=>{await seed();await db.run("UPDATE whatsapp_outbox SET status='needs_review',last_error='Envio interrompido. Confira na Evolution antes de reenviar.',updated=? WHERE status='sending' AND updated<?",stamp(),new Date(clock().getTime()-300000).toISOString());});
  const account=await db.withRequest(()=>db.one('SELECT id,name,email,role FROM users WHERE role=\'admin\' ORDER BY id LIMIT 1'));const ready=account&&(await billing.diagnostic(account)).configured;
  const families=await db.withRequest(()=>db.all('SELECT a.*,f.plan,f.created family_created FROM family_automation a JOIN families f ON f.id=a.family_id WHERE f.archived_at IS NULL ORDER BY a.family_id'));
  for(const a of families){try{if(a.billing_enabled&&ready){if(['new','blocked'].includes(a.state))await createInitial(a);else if(a.state==='linked')await scanInvoices(a);}if(a.reports_enabled&&a.family_created<day().slice(0,7)+'-01'&&(day().slice(8)>'01'||hour()>=9))await db.transaction(()=>enqueue({key:'report:'+a.family_id+':'+previousMonth(day()),fid:a.family_id,kind:'report',period:previousMonth(day())}));if(ready||!a.billing_enabled)await recovered(a);}catch(e){await failed(a.family_id,e);}}
  // Check connection before claiming messages. Offline instances do not consume jobs.
  let connected=false;try{connected=(await client.diagnostic()).connected;}catch{}if(!connected)return;
  const jobs=await db.withRequest(()=>db.all("SELECT * FROM whatsapp_outbox WHERE status='pending' AND available_at<=? ORDER BY created,id LIMIT 20",stamp()));
  for(const job of jobs){let message;try{message=await deliver(job);}catch{continue;}if(message.skip){await db.transaction(()=>db.run('UPDATE whatsapp_outbox SET last_error=?,updated=? WHERE id=?',message.skip,stamp(),job.id));continue;}if(message.cancel){await db.transaction(()=>db.run("UPDATE whatsapp_outbox SET status='cancelled',updated=? WHERE id=?",stamp(),job.id));continue;}
   const claimed=await db.transaction(()=>db.run("UPDATE whatsapp_outbox SET status='sending',attempts=attempts+1,updated=? WHERE id=? AND status='pending'",stamp(),job.id));if(!Number(claimed.changes))continue;
   try{const sent=await client.sendText(message.number,message.text);await db.transaction(()=>db.run("UPDATE whatsapp_outbox SET status='sent',provider_message_id=?,last_error=NULL,updated=? WHERE id=?",sent.messageId,stamp(),job.id));}
   catch(e){await db.transaction(()=>db.run('UPDATE whatsapp_outbox SET status=?,last_error=?,updated=? WHERE id=?',e.uncertain?'needs_review':'failed',e.uncertain?'Envio não confirmado. Confira a Evolution antes de reenviar.':'Envio recusado. Confira o contato e a instância.',stamp(),job.id));}
  }
 }finally{running=false;}}
 async function retry(u,id,confirmed){if(!canFinance(u))fail('Ação exclusiva do financeiro.',403);if(confirmed!==true)fail('Confirme que verificou o envio na Evolution.');await db.transaction(async()=>{const j=await db.one('SELECT * FROM whatsapp_outbox WHERE id=?',id);if(!j||!['failed','needs_review'].includes(j.status))fail('Mensagem indisponível para nova tentativa.');await db.run("UPDATE whatsapp_outbox SET status='pending',available_at=?,updated=?,last_error=NULL,provider_message_id=NULL,delivery_status=NULL,delivery_checked_at=NULL WHERE id=?",stamp(),stamp(),id);await db.run('INSERT INTO audit_log(user_id,action,target,created) VALUES(?,?,?,?)',u.id,'whatsapp.retry',id,stamp());});return {ok:true};}
 // Which Evolution instance (WhatsApp number) sends every message of the portal. The runtime value is the default;
 // the administration can switch to another instance of the same server after the portal confirms it is connected.
 async function readInstance(){const row=await db.withRequest(()=>db.one('SELECT value FROM schedule_settings WHERE id=1'));let v={};try{v=row?JSON.parse(row.value):{};}catch{}return v.whatsapp?.instance||null;}
 async function loadInstance(){const saved=await readInstance();if(saved)client.instance=saved;return client.instance;}
 async function setInstance(u,name){
  if(!isAdmin(u))fail('Ação exclusiva da administração.',403);
  const instance=typeof name==='string'?name.trim():'';if(!/^[\p{L}\p{N} ._-]{1,60}$/u.test(instance))fail('Informe o nome da instância como aparece na Evolution.');
  const probe=new EvolutionClient({url:client.url,key:client.key,instance,fetchImpl:client.fetch});
  let state;try{state=await probe.diagnostic();}catch{fail(`Não consegui acessar a instância "${instance}" com a chave do servidor. Confira o nome na Evolution.`,409);}
  if(!state.connected)fail(`A instância "${instance}" existe, mas não está conectada ao WhatsApp (estado: ${state.state}). Conecte pelo QR Code na Evolution e tente de novo.`,409);
  await db.transaction(async()=>{const row=await db.one('SELECT value FROM schedule_settings WHERE id=1');let v={};try{v=row?JSON.parse(row.value):{};}catch{}v.whatsapp={instance};
   await db.run('INSERT INTO schedule_settings(id,value) VALUES(1,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value',JSON.stringify(v));
   await db.run('INSERT INTO audit_log(user_id,action,target,created) VALUES(?,?,?,?)',u.id,'whatsapp.instance',instance,stamp());});
  client.instance=instance;return {instance,connected:true,default:env.EVOLUTION_INSTANCE||null};
 }
 return {seed,enrolled,settings,save,onCharge,diagnostic,overview,tick,retry,enabled,loadInstance,setInstance,instance:()=>client.instance};
}
