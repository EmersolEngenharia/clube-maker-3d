import http from 'node:http';
import {promisify} from 'node:util';
import {gzipSync,brotliCompressSync,constants as zlibConstants} from 'node:zlib';
import {createFeatures} from './features.mjs';
import {isTeam,isAdmin,canFinance,canOperate} from './permissions.mjs';
import {createQuota,computeQuota,familyOfProject} from './quota.mjs';
import {createAutomation} from './messaging/automation.mjs';
import {createQuoteNotices} from './messaging/quotes.mjs';
import {createDeliveryTracker} from './messaging/delivery.mjs';
import {createBroadcasts,mediaType} from './messaging/broadcasts.mjs';
import {EvolutionClient} from './messaging/evolution.mjs';
import {AsaasProvider} from './payments/asaas.mjs';
import {createBilling,outstandingInstallments} from './payments/billing.mjs';
import {createCredits} from './credits.mjs';
import {createOperations} from './operations.mjs';
import { createDatabase } from './db.mjs';
import { createFileStorage } from './storage.mjs';
import { randomBytes, scrypt, timingSafeEqual, createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { period, pricedQuote, hoursLine, settle, financiallySettled, parseExtraItems, extraItemsText, readExtraItems, chargeHistory } from './domain.mjs';
import { parseModelLink, lookupModel, licenseLevel } from './models.mjs';
import { createGallery } from './gallery.mjs';
import { createSchedule } from './schedule.mjs';
import { createPrinter } from './printer.mjs';
import { createHomeAssistant } from './homeassistant.mjs';
import { createTerms } from './terms.mjs';

if(process.env.NODE_ENV==='production'&&(!process.env.PUBLIC_ORIGIN?.startsWith('https://')||process.env.COOKIE_SECURE!=='1'))throw new Error('Produção exige PUBLIC_ORIGIN HTTPS e COOKIE_SECURE=1.');
const root=dirname(fileURLToPath(import.meta.url));
const data=process.env.DATA_DIR || join(root,'data');
const db=await createDatabase({data});
const storage=await createFileStorage({data});
const one=(q,...p)=>db.one(q,...p), all=(q,...p)=>db.all(q,...p), run=(q,...p)=>db.run(q,...p);
const tx=fn=>db.transaction(fn);
const now=()=>new Date().toISOString(), config=async ()=>JSON.parse((await one('SELECT value FROM settings WHERE id=1')).value);
const hash=s=>createHash('sha256').update(s).digest('hex');
const derive=promisify(scrypt);
async function password(s){const salt=randomBytes(16).toString('hex');return salt+':'+(await derive(s,salt,64)).toString('hex');}
async function verify(s,stored){const [salt,h]=stored.split(':');return timingSafeEqual(Buffer.from(h,'hex'),await derive(s,salt,64));}
function fail(message,status=400){throw Object.assign(new Error(message),{status});}
function str(value,label,max=500){if(typeof value!=='string'||!value.trim()||value.trim().length>max)fail(`${label}: preencha entre 1 e ${max} caracteres.`);return value.trim();}
function num(v,label,min,max){if(typeof v!=='number'||!Number.isFinite(v)||v<min||v>max)fail(`${label}: valor inválido.`);return v;}
function integer(v,label,min,max){num(v,label,min,max);if(!Number.isInteger(v))fail(`${label}: use um número inteiro.`);return v;}
function optInt(v,label,min,max){if(v===undefined||v===null||v==='')return 0;return integer(v,label,min,max);}
function materialDefaultRate(m,c){return Math.round(m.cost*(1+c.markup/100));}
function quoteRates(b,c,m){const extraDefault=c.extra,materialDefault=materialDefaultRate(m,c);const extraRate=b.extraRate===undefined||b.extraRate===null||b.extraRate===''?extraDefault:integer(b.extraRate,'Valor da hora',0,10000000);const materialRate=b.materialRate===undefined||b.materialRate===null||b.materialRate===''?materialDefault:integer(b.materialRate,'Valor do filamento',0,10000000);return {extraRate,materialRate,custom:extraRate!==extraDefault||materialRate!==materialDefault?1:0};}
function extraItemsInput(value){try{return parseExtraItems(value);}catch(e){fail(e.message);}}
const brMoney=cents=>(cents/100).toLocaleString('pt-BR',{style:'currency',currency:'BRL'});
function creds(b){const email=str(b.email,'E-mail',150).toLowerCase();if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))fail('Informe um e-mail válido.');if(typeof b.password!=='string'||b.password.length<6||b.password.length>200)fail('Use uma senha entre 6 e 200 caracteres.');return email;}
async function event(id,text){(await run('INSERT INTO events(project_id,text,created) VALUES(?,?,?)',id,text,now()));}
const attempts=new Map();
function rate(req){const key=process.env.TRUST_PROXY==='1'?(req.headers['x-real-ip']||req.socket.remoteAddress):req.socket.remoteAddress;let v=attempts.get(key);if(!v||v.until<Date.now()){v={n:0,until:Date.now()+600000};attempts.set(key,v);}if(++v.n>35)fail('Muitas tentativas. Aguarde 10 minutos.',429);}
const MAX_MODEL_BYTES=25*1024*1024,MAX_FILE_BODY=Math.ceil(MAX_MODEL_BYTES*4/3)+1024*1024;
async function body(req){if(req.parsedBody!==undefined)return req.parsedBody;const isModelUpload=/^\/api\/projects\/\d+\/file(?:\?|$)/.test(req.url||''),maxBody=isModelUpload?MAX_FILE_BODY:15*1024*1024;let chunks=[],length=0;for await(const chunk of req){length+=chunk.length;if(length>maxBody)fail(isModelUpload?'O arquivo deve ter no máximo 25 MB.':'O envio deve ter no máximo 10 MB.',413);chunks.push(chunk);}try{const parsed=JSON.parse(Buffer.concat(chunks).toString()||'{}');if(!parsed||typeof parsed!=='object'||Array.isArray(parsed))fail('Dados inválidos.');return req.parsedBody=parsed;}catch{fail('Dados inválidos.');}}
// A sessão de quem está navegando fica em memória por alguns segundos: sem isso, toda leitura começava com uma ida
// extra ao banco. Só vale para leituras (GET); quem grava sempre confere a sessão no banco. Qualquer gravação
// confirmada esvazia a memória (saída, troca de função, perfil), e uma consulta que começou antes dela não volta a entrar.
const SESSION_MS=30000,sessions=new Map();let sessionEpoch=0;db.onWrite(()=>{sessionEpoch++;sessions.clear();});
async function user(req){
 const token=readCookie(req,'maker_session');if(!token)return null;
 const key=hash(token),reading=['GET','HEAD'].includes(req.method),hit=reading&&sessions.get(key);if(hit&&hit.until>Date.now())return {...hit.user};
 const epoch=sessionEpoch,row=await sessionUser(key);if(!row)return null;
 const {session_expires,...u}=row;
 if(reading&&epoch===sessionEpoch){if(sessions.size>=500)sessions.clear();sessions.set(key,{user:u,until:Math.min(Date.now()+SESSION_MS,Number(session_expires))});}
 return {...u};
}
const sessionUser=key=>one("SELECT s.expires session_expires,u.id,u.email,u.name,u.role,u.family_id,t.user_id is_staff,(SELECT access_role FROM team_permissions WHERE user_id=u.id AND t.user_id IS NOT NULL) team_role,(SELECT whatsapp FROM guardian_contacts WHERE user_id=u.id) whatsapp,COALESCE(p.theme,'atelier') theme,COALESCE(p.avatar,'robot') avatar,COALESCE(p.experience,'guided') experience,CASE WHEN p.photo_key IS NOT NULL THEN 1 ELSE 0 END has_photo FROM sessions s JOIN users u ON u.id=s.user_id LEFT JOIN team_members t ON t.user_id=u.id LEFT JOIN user_preferences p ON p.user_id=u.id WHERE s.token=? AND s.expires>?",key,Date.now());
function authorized(u,roles){if(!u)fail('Entre na sua conta para continuar.',401);if(roles&&!roles.includes(u.role)&&!(roles.includes('admin')&&isAdmin(u)))fail('Esta ação é exclusiva do responsável autorizado.',403);}
async function project(id,u){authorized(u);return visibleProject(await one('SELECT * FROM projects WHERE id=?',id),u);}
function visibleProject(p,u){if(!p)fail('Projeto não encontrado.',404);if(!isTeam(u)&&p.family_id!==u.family_id)fail('Projeto não encontrado.',404);return p;}
function openPayment(row,u){if(!row)return null;const payment={method:row.method,installments:Number(row.installments)||1,amountCents:Number(row.amount_cents),status:row.status,checkoutUrl:row.checkout_url||null};if(isTeam(u)&&row.error_note)payment.error=row.error_note;return payment;}
async function orderPayer(familyId){const primary=await one("SELECT u.name,u.email,c.whatsapp,a.document FROM family_automation a JOIN users u ON u.id=a.primary_guardian_id AND u.family_id=a.family_id AND u.role IN ('guardian','admin') LEFT JOIN guardian_contacts c ON c.user_id=u.id WHERE a.family_id=?",familyId);const g=primary||await one("SELECT u.name,u.email,c.whatsapp,'' AS document FROM users u LEFT JOIN guardian_contacts c ON c.user_id=u.id WHERE u.family_id=? AND u.role IN ('guardian','admin') ORDER BY u.id LIMIT 1",familyId);if(!g)fail('A família não tem responsável para emitir a cobrança.',409);return g;}
const quota=createQuota(db);
const credits=createCredits({db,fail,str,integer});
const familyBalance=id=>quota.balance(id);
// `d` traz as linhas de quota.specs e credits.specs da família do pedido, lidas junto com o resto da tela.
function quote(p,d){const bal=quota.read(d),q=pricedQuote({minutes:p.minutes,grams:p.grams,available:bal.available,extraRate:p.extra_rate,materialRate:p.material_rate,bonusMinutes:p.bonus_minutes,bonusCents:p.bonus_cents,extraItems:p.extra_items});const wallet=credits.read(d,p.family_id,p.id);return {...q,balance:bal.available,balanceAfter:bal.available-q.included,hoursLine:hoursLine(q),credits:wallet.available,creditsAfter:wallet.available-q.total};}
const quoteNow=async p=>quote(p,await db.snapshot({...quota.specs(p.family_id),...credits.specs(p.family_id)}));
// ---- Ações sobre pedidos, usadas pela tela do pedido e pelas ações em massa da equipe ----
async function cancelProject(p,u){(await run("UPDATE projects SET status='cancelled',included=0,charge=0,updated=? WHERE id=?",now(),p.id));(await event(p.id,'Pedido cancelado sem cobrança. Reserva de horas liberada.'));await run('DELETE FROM benefit_allocations WHERE project_id=?',p.id);await credits.sync(p.id,u);await schedule.onCancelled(p,u);}
async function finishProject(p,u,minutes,grams,note,notify=false){const real=await schedule.settle(p,minutes,grams),s=real||settle(p,minutes,grams);(await run("UPDATE projects SET status='ready',actual_minutes=?,actual_grams=?,used=?,charge=?,updated=? WHERE id=?",minutes,grams,s.used,s.charge,now(),p.id));const base=note||(real?'Impressão concluída. Peça à retirar; custo calculado pelo consumo real.':'Impressão concluída. Peça à retirar; consumo ajustado sem ultrapassar o orçamento.');const wallet=await credits.sync(p.id,u);(await event(p.id,base+(wallet?.due>0?` ${brMoney(wallet.due)} debitados dos créditos da família (saldo: ${brMoney(wallet.balance)}).`:'')+(notify?' A família foi avisada no WhatsApp.':' Nenhum aviso foi enviado no WhatsApp.')));await schedule.onFinished(p,u,{notify:notify===true});}
async function collectProject(p,u){if(p.status!=='ready')fail('A peça ainda não está à retirar.');const at=now(),who=u?.name||'a equipe';if(financiallySettled(p)){(await run("UPDATE projects SET status='completed',picked_up_at=?,updated=? WHERE id=?",at,at,p.id));(await event(p.id,`Retirada confirmada por ${who}. Projeto concluído, com o financeiro resolvido. Nenhum aviso foi enviado no WhatsApp.`));}else{(await run("UPDATE projects SET status='picked',picked_up_at=?,updated=? WHERE id=?",at,at,p.id));(await event(p.id,`Retirada confirmada por ${who}; pagamento pendente.`));}}
async function closePickup(id){const fresh=await one('SELECT * FROM projects WHERE id=?',id);if(fresh?.status==='picked'&&financiallySettled(fresh)){(await run("UPDATE projects SET status='completed',updated=? WHERE id=?",now(),id));(await event(id,'Pagamento resolvido. Pedido concluído.'));}}
async function exemptProject(p,u){if(!canFinance(u))fail('Ação exclusiva do financeiro.',403);if(Number(p.paid)&&await credits.received(p.id)>0)fail('O pagamento deste pedido já foi registrado.',409);if(Number(p.exempt))fail('Este pedido já está isento / bonificado.',409);if(!['review','question','approval','queued','printing','ready','picked','completed'].includes(p.status))fail('Esta etapa não aceita isenção.',409);if(await one("SELECT id FROM billing_contracts WHERE project_id=? AND status IN ('creating','pending','needs_review')",p.id))fail('Cancele a cobrança em andamento antes de marcar como isento.',409);(await run('UPDATE projects SET exempt=1,updated=? WHERE id=?',now(),p.id));const back=await credits.sync(p.id,u);(await event(p.id,'Marcado como isento / bonificado. Não debita créditos'+(back?` (saldo da família: ${brMoney(back.balance)})`:'')+'.'));await closePickup(p.id);await run('INSERT INTO audit_log(user_id,action,target,created) VALUES(?,?,?,?)',u.id,'finance.project.exempt',String(p.id),now());}
// Só some o que nunca virou dinheiro nem impressão: sem cobrança, sem pagamento, sem vitrine.
const deletable=['draft','review','question','approval','cancelled','failed'];
async function deleteProject(p){
 if(!deletable.includes(p.status))fail('Só dá para excluir pedidos ainda sem impressão. Cancele antes, se for o caso.',409);
 if(p.paid||(await one('SELECT id FROM billing_contracts WHERE project_id=?',p.id)))fail('O pedido tem cobrança registrada e fica no histórico.',409);
 if(await one('SELECT id FROM gallery_items WHERE project_id=?',p.id))fail('O pedido está na vitrine. Remova de lá antes.',409);
 const keys=[...(await all('SELECT path k FROM files WHERE project_id=?',p.id)),...(await all('SELECT image_key k FROM model_links WHERE project_id=?',p.id)),...(await all('SELECT x.media_key k FROM message_extras x JOIN messages m ON m.id=x.message_id WHERE m.project_id=?',p.id))].map(r=>r.k).filter(Boolean);
 await run('DELETE FROM message_extras WHERE message_id IN (SELECT id FROM messages WHERE project_id=?)',p.id);
 for(const t of ['messages','events','files','benefit_allocations','model_links','print_slots'])await run(`DELETE FROM ${t} WHERE project_id=?`,p.id);
 await run('DELETE FROM projects WHERE id=?',p.id);
 for(const k of keys)await storage.remove(k).catch(()=>{});
}
const cookie=(name,value,age)=>`${name}=${value}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${age}${process.env.COOKIE_SECURE==='1'?'; Secure':''}`;
const readCookie=(req,name)=>(req.headers.cookie||'').split(';').map(s=>s.trim()).find(s=>s.startsWith(name+'='))?.slice(name.length+1);
async function newSession(id){await run('DELETE FROM sessions WHERE expires<?',Date.now());const token=randomBytes(32).toString('hex');(await run('INSERT INTO sessions VALUES(?,?,?)',hash(token),id,Date.now()+7*86400000));return token;}
async function login(res,id,req){res.setHeader('Set-Cookie',cookie('maker_session',await newSession(id),604800));}
// A guardian can enter a dependent's account without a password. The guardian's own session token waits in
// maker_guardian so they can come back. Dependents registered only by name get a learner account on first use,
// found again by a reserved e-mail (.invalid never delivers) and a random password nobody knows.
const dependentEmail=id=>`dependente-${id}@maker3d.invalid`;
const guardianOf=u=>u&&(u.role==='guardian'||(u.role==='admin'&&u.family_id));
const guardianToken=(req,u)=>u?.role==='learner'?readCookie(req,'maker_guardian'):null;
const guardianSpec=token=>({sql:'SELECT u.id,u.name,u.role,u.family_id FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token=? AND s.expires>?',params:[token?hash(token):'',Date.now()]});
async function guardianSession(req,u){const token=guardianToken(req,u);if(!token)return null;const s=guardianSpec(token);return readGuardian(await one(s.sql,...s.params),token,u);}
function readGuardian(g,token,u){return guardianOf(g)&&g.family_id===u.family_id?{token,name:g.name}:null;}
const accountSpecs=fid=>({
 accountParticipants:{sql:"SELECT p.id,p.name FROM participants p LEFT JOIN participant_settings s ON s.participant_id=p.id WHERE p.family_id=? AND COALESCE(s.active,1)=1 ORDER BY p.name",params:[fid]},
 accountUsers:{sql:"SELECT u.id,u.name,u.email,COALESCE(p.avatar,'robot') avatar,CASE WHEN p.photo_key IS NOT NULL THEN 1 ELSE 0 END has_photo FROM users u LEFT JOIN user_preferences p ON p.user_id=u.id WHERE u.family_id=? AND u.role='learner' ORDER BY u.name",params:[fid]}
});
const familyAccounts=async u=>readAccounts(await db.snapshot(accountSpecs(u.family_id)));
function readAccounts({accountParticipants:ps,accountUsers:users}){
 const byEmail=new Map(users.map(a=>[a.email,a])),own=users.filter(a=>!a.email.endsWith('@maker3d.invalid')),names=new Set(own.map(a=>a.name.trim().toLowerCase()));
 const same=n=>ps.find(p=>p.name.trim().toLowerCase()===n.trim().toLowerCase())?.id??null;
 return [...own.map(a=>({userId:a.id,participantId:same(a.name),name:a.name,avatar:a.avatar,has_photo:a.has_photo})),...ps.filter(p=>!names.has(p.name.trim().toLowerCase())).map(p=>{const a=byEmail.get(dependentEmail(p.id));return {participantId:p.id,userId:a?.id??null,name:p.name,avatar:a?.avatar??'robot',has_photo:a?.has_photo??0};})];}
function json(res,obj,status=200){if(res.deferJson){res.pendingJson={obj,status};return;}res.writeHead(status,{'Content-Type':'application/json; charset=utf-8'});res.end(JSON.stringify(obj));}

function validateRequest(req,webhook=false){
 const method=req.method;
    const allowedHost=process.env.PUBLIC_ORIGIN?new URL(process.env.PUBLIC_ORIGIN).host:null;
    const requestHost=req.headers.host||'';
    if(allowedHost?requestHost!==allowedHost:!/^((localhost|127\.0\.0\.1)(:\d+)?|\[::1\](:\d+)?)$/.test(requestHost))fail('Endereço não autorizado. Configure PUBLIC_ORIGIN para disponibilizar em outro endereço.',403);
    if(!webhook&&!['GET','HEAD'].includes(method)){
      const expected=process.env.PUBLIC_ORIGIN||`http://${req.headers.host}`;
      if(req.headers.origin&&req.headers.origin!==expected)fail('Origem da solicitação não autorizada.',403);
      if(req.headers['sec-fetch-site']==='cross-site')fail('Solicitação não autorizada.',403);
      if(!String(req.headers['content-type']).startsWith('application/json'))fail('Envie os dados como JSON.',415);
    }
 }
async function rawBody(req,limit=1024*1024){const chunks=[];let length=0;for await(const chunk of req){length+=chunk.length;if(length>limit)fail('Webhook muito grande.',413);chunks.push(chunk);}return Buffer.concat(chunks).toString('utf8');}
async function messagesRequest(req,res,path){
 validateRequest(req);res.setHeader('Cache-Control','no-store');res.setHeader('X-Content-Type-Options','nosniff');
 const u=await db.withRequest(()=>user(req));authorized(u);
 const method=req.method,b=method==='POST'?await body(req):null;
 if(path==='/api/messages'&&method==='GET')return json(res,await broadcasts.overview(u));
 if(path==='/api/messages'&&method==='POST')return json(res,await broadcasts.create(u,b));
 if(path==='/api/messages/retry'&&method==='POST')return json(res,await broadcasts.retry(u,b.id,b.confirmed));
 if(path==='/api/messages/cancel'&&method==='POST')return json(res,await broadcasts.cancel(u,b.id));
 fail('Rota não encontrada.',404);
}
// Home Assistant connection: talks to the club's Home Assistant over the network, so it runs outside a transaction.
async function homeAssistantRequest(req,res,path){
 validateRequest(req);res.setHeader('Cache-Control','no-store');
 const u=await db.withRequest(()=>user(req));authorized(u);if(!isAdmin(u))fail('Ação exclusiva da administração.',403);
 if(req.method==='GET'&&path==='/api/printer/homeassistant')return json(res,await homeAssistant.view());
 if(req.method==='POST'&&path==='/api/printer/homeassistant'){const b=await body(req);const r=await homeAssistant.connect(b);await db.transaction(()=>run('INSERT INTO audit_log(user_id,action,target,created) VALUES(?,?,?,?)',u.id,'printer.homeassistant','1',now()));return json(res,r);}
 if(req.method==='POST'&&path==='/api/printer/homeassistant/remove'){await body(req);const r=await homeAssistant.remove();await db.transaction(()=>run('INSERT INTO audit_log(user_id,action,target,created) VALUES(?,?,?,?)',u.id,'printer.homeassistant.remove','1',now()));return json(res,r);}
 fail('Rota não encontrada.',404);
}
async function billingRequest(req,res,path){
 validateRequest(req);res.setHeader('Cache-Control','no-store');res.setHeader('X-Content-Type-Options','nosniff');
 const u=await db.withRequest(()=>user(req));authorized(u);
 const method=req.method,b=method==='POST'?await body(req):null;
 if(path==='/api/billing/automation'&&method==='GET')return json(res,await automation.overview(u));
 if(path==='/api/billing/automation'&&method==='POST')return json(res,await automation.save(u,b));
 if(path==='/api/billing/whatsapp/diagnostic'&&method==='GET')return json(res,await automation.diagnostic(u));
 if(path==='/api/billing/whatsapp/instance'&&method==='POST')return json(res,await automation.setInstance(u,b.instance));
 if(path==='/api/billing/whatsapp/test'&&method==='POST')return json(res,await automation.diagnostic(u,true));
 if(path==='/api/billing/whatsapp/retry'&&method==='POST')return json(res,await automation.retry(u,b.id,b.confirmed));
 if(path==='/api/billing'&&method==='GET')return json(res,await db.withRequest(()=>billing.list(u)));
 if(path==='/api/billing/diagnostic'&&method==='GET')return json(res,await billing.diagnostic(u));
 if(path==='/api/billing/diagnostic/test'&&method==='POST')return json(res,await billing.diagnostic(u,true));
 if(path==='/api/billing/charges'&&method==='POST')return json(res,await billing.create(b,u));
 // Créditos da família: saldo e extrato, ajuste do financeiro e PIX de recarga (pela família ou gerado pela equipe com o valor escolhido).
 if(path==='/api/billing/credits'&&method==='GET'){const q=new URL(req.url,'http://localhost').searchParams.get('family'),fid=q?Number(q):u.family_id;if(!Number.isInteger(fid)||fid<1)fail('Escolha a família.');return json(res,await db.withRequest(()=>credits.view(u,fid)));}
 if(path==='/api/billing/credits/adjust'&&method==='POST')return json(res,await db.transaction(()=>credits.adjust(u,b)));
 if(path==='/api/billing/credits/pix'&&method==='POST'){
  const fid=Number(b.familyId||u.family_id);if(!Number.isInteger(fid)||fid<1)fail('Escolha a família.');
  if(!canFinance(u)&&!(u.role==='guardian'&&u.family_id===fid))fail('Ação exclusiva do responsável da família ou do financeiro.',403);
  if(!Number.isInteger(b.amountCents))fail('Informe o valor dos créditos.');
  const g=await db.withRequest(()=>orderPayer(fid)),key=typeof b.requestKey==='string'&&/^[A-Za-z0-9_-]{8,60}$/.test(b.requestKey)?b.requestKey:randomBytes(12).toString('hex');
  const reuse=b.amountCents>=500?await quotes.chosen(fid,b.amountCents,u):null;
  const c=await billing.create({familyId:fid,purpose:'credit',method:'pix_cash',amountCents:b.amountCents,requestKey:reuse||'credit:'+fid+':'+key,customer:{name:g.name,email:g.email,document:g.document||'',phone:g.whatsapp||''}},u);
  let pix=null;if(billing.automatic&&c.provider==='asaas'&&['pending','active'].includes(c.status)){try{pix=await billing.pix(c.id,u);}catch{pix=null;}}
  return json(res,{...c,pix});
 }
 const match=path.match(/^\/api\/billing\/charges\/([a-f0-9-]+)\/(refresh|cancel|manual|pix|resolve)$/);
 if(match){const id=match[1],action=match[2];if(action==='pix'&&method==='GET')return json(res,await billing.pix(id,u));if(method==='POST'){if(action==='resolve')return json(res,await billing.resolve(id,u,b.confirmed));if(action==='refresh')return json(res,await billing.refresh(id,u));if(action==='cancel')return json(res,await billing.cancel(id,u));if(action==='manual')return json(res,await billing.manualPaid(id,u));}}
 fail('Ação de cobrança não encontrada.',404);
}
// Details of a chosen piece are looked up outside the database transaction. Creating the project reads them
// from this cache, so the license and author stored with the order come from the site, not from the browser.
const modelCache=new Map(),modelLookups=new Map();
const modelColumns='CASE WHEN ml.image_key IS NULL THEN 0 ELSE 1 END model_image,ml.site model_site,ml.license model_license,ml.license_checked_at';
const openBillWhere="bc.project_id=p.id AND bc.status IN ('creating','pending','needs_review')";
const openBillColumns=`(SELECT bc.method FROM billing_contracts bc WHERE ${openBillWhere} ORDER BY bc.created DESC LIMIT 1) bill_method,(SELECT bc.installments FROM billing_contracts bc WHERE ${openBillWhere} ORDER BY bc.created DESC LIMIT 1) bill_installments,(SELECT bc.status FROM billing_contracts bc WHERE ${openBillWhere} ORDER BY bc.created DESC LIMIT 1) bill_status,(SELECT 1 FROM billing_contracts bc WHERE ${openBillWhere} LIMIT 1) bill_open,`;
async function modelPreview(req,res){
 validateRequest(req);res.setHeader('Cache-Control','no-store');res.setHeader('X-Content-Type-Options','nosniff');
 const u=await db.withRequest(()=>user(req));authorized(u);if(req.method!=='POST')fail('Rota não encontrada.',404);
 const link=parseModelLink((await body(req)).url);let cached=modelCache.get(link.url);
 if(!cached||cached.expires<Date.now()){
  let v=modelLookups.get(u.id);if(!v||v.until<Date.now()){v={n:0,until:Date.now()+600000};modelLookups.set(u.id,v);}
  if(++v.n>30)fail('Muitas buscas seguidas. Preencha o nome da peça ou aguarde alguns minutos.',429);
  const info=process.env.MODEL_LOOKUP==='off'?null:await lookupModel(link);
  modelCache.delete(link.url);if(modelCache.size>=200)modelCache.delete(modelCache.keys().next().value);
  modelCache.set(link.url,cached={info,expires:Date.now()+(info?3600000:300000)});
 }
 const i=cached.info;
 json(res,{...link,found:!!i,title:i?.title||null,author:i?.author||null,license:i?.license||null,licenseLevel:licenseLevel(i?.license),image:i?.image?`data:${i.image.mime};base64,${i.image.bytes.toString('base64')}`:null});
}
async function handle(req,res){
  res.setHeader('X-Content-Type-Options','nosniff');res.setHeader('Referrer-Policy','same-origin');res.setHeader('X-Frame-Options','DENY');
  res.setHeader('Content-Security-Policy',"default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'");
    const url=new URL(req.url,'http://localhost'), path=url.pathname, method=req.method;
    validateRequest(req);
    if(!path.startsWith('/api/')){
      const media=staticMedia.get(path);if(media&&['GET','HEAD'].includes(method)){sendMedia(req,res,media);return;}
      const file=staticFiles.get(path);if(!file||!['GET','HEAD'].includes(method))fail('Página não encontrada.',404);
      const encodings=String(req.headers['accept-encoding']||'').split(',').map(v=>v.trim().split(';'));const accepts=name=>encodings.some(([n,...params])=>n===name&&!params.some(p=>/^q=0(?:\.0*)?$/.test(p.trim())));
      const encoding=accepts('br')?'br':accepts('gzip')?'gzip':null,bytes=encoding?file[encoding]:file.bytes,etag=file.etags[encoding||'identity'];
      res.setHeader('Cache-Control',url.searchParams.get('v')===file.version?'public, max-age=31536000, immutable':'public, max-age=0, must-revalidate');res.setHeader('ETag',etag);res.setHeader('Vary','Accept-Encoding');if(encoding)res.setHeader('Content-Encoding',encoding);
      if(file.csp)res.setHeader('Content-Security-Policy',file.csp);if(req.headers['if-none-match']===etag){res.writeHead(304);res.end();return;}
      res.writeHead(200,{'Content-Type':file.type,'Content-Length':bytes.length});res.end(method==='HEAD'?undefined:bytes);return;
    }
    res.setHeader('Cache-Control','no-store');
    const u=(await user(req));
    if(path==='/api/enroll'&&method==='POST')rate(req);
    if(path==='/api/staff-register'&&method==='POST')rate(req);
    if(await operations.publicRoute(req,res,path,method))return;
    if(await features.publicRoute(req,res,path,method))return;
    if(path==='/api/session'&&method==='GET'){
      const token=guardianToken(req,u),guardian=guardianOf(u)&&!isTeam(u);
      const d=await db.snapshot({settings:{sql:'SELECT value FROM settings WHERE id=1'},owner:{sql:"SELECT MIN(id) id FROM users WHERE role='admin'"},anyone:{sql:'SELECT id FROM users LIMIT 1'},guardian:guardianSpec(token),terms:terms.flagSpec(u),...(guardian?accountSpecs(u.family_id):{})});
      return json(res,{user:u&&{...u,can_broadcast:u.role==='admin'&&Number(d.owner[0]?.id)===Number(u.id),guardian:token?readGuardian(d.guardian[0],token,u)?.name??null:null,terms:terms.readFlag(d.terms,u)},setup:process.env.NODE_ENV!=='production'&&!d.anyone.length,config:JSON.parse(d.settings[0].value),...(guardian?{accounts:readAccounts(d)}:{})});
    }
    if(path==='/api/setup'&&method==='POST'){
      if(process.env.NODE_ENV==='production')fail('A conta inicial é criada pelo administrador do servidor.',403);
      rate(req);
      if((await one('SELECT id FROM users LIMIT 1')))fail('O clube já foi configurado.',403);
      if(!['127.0.0.1','::1','::ffff:127.0.0.1'].includes(req.socket.remoteAddress))fail('Configure a primeira conta no computador do servidor.',403);
      const b=await body(req),email=creds(b),name=str(b.name,'Nome',80);
      const id=(await tx(async ()=>{if((await one('SELECT id FROM users LIMIT 1')))fail('O clube já foi configurado.',403);return (await run('INSERT INTO users(email,name,password,role) VALUES(?,?,?,?)',email,name,await password(b.password),'admin')).lastInsertRowid;}));
      (await login(res,Number(id),req));return json(res,{ok:true});
    }
    if(path==='/api/login'&&method==='POST'){
      rate(req);const b=await body(req);const email=creds(b),account=(await one('SELECT * FROM users WHERE email=?',email));
      if(account?.role==='staff'&&!(await one('SELECT user_id FROM team_members WHERE user_id=?',account.id)))fail('Seu acesso à equipe foi removido.',403);
      const dummy='00000000000000000000000000000000:'+ '00'.repeat(64);
      const valid=await verify(b.password,account?.password||dummy);if(!account||!valid)fail('E-mail ou senha incorretos.',401);
      (await login(res,account.id,req));return json(res,{ok:true});
    }
    if(path==='/api/register'&&method==='POST'){
      rate(req);const b=await body(req),email=creds(b),name=str(b.name,'Nome',80),token=str(b.token,'Convite',150);
      const id=(await tx(async ()=>{const inv=(await one('SELECT * FROM invites WHERE token=? AND expires>?',hash(token),Date.now()));if(!inv)fail('Este convite venceu ou já foi usado. Peça um novo à equipe.');if((await one('SELECT id FROM users WHERE email=?',email)))fail('Este e-mail já está cadastrado.');const result=(await run('INSERT INTO users(email,name,password,role,family_id) VALUES(?,?,?,?,?)',email,name,await password(b.password),inv.role,inv.family_id));(await run('DELETE FROM invites WHERE token=?',hash(token)));return Number(result.lastInsertRowid);}));await features.savePreference(id,b);(await login(res,id,req));return json(res,{ok:true});
    }
    authorized(u);
    if(await operations.route(req,res,path,method,u))return;
    if(await features.route(req,res,path,method,u))return;
    if(await gallery.route(req,res,path,method,u))return;
    if(await schedule.route(req,res,path,method,u))return;
    if(await terms.route(req,res,path,method,u))return;
    if(path==='/api/printer'&&method==='GET')return json(res,await printer.status(u));
    if(path==='/api/printer/snapshot'&&method==='GET'){const bytes=await printer.frame(u);res.writeHead(200,{'Content-Type':'image/jpeg','Content-Length':bytes.length});res.end(bytes);return;}
    if(path==='/api/logout'&&method==='POST'){const g=await guardianSession(req,u);if(g)await run('DELETE FROM sessions WHERE token=?',hash(g.token));(await run('DELETE FROM sessions WHERE user_id=?',u.id));res.setHeader('Set-Cookie',[cookie('maker_session','',0),cookie('maker_guardian','',0)]);return json(res,{ok:true});}
    if(path==='/api/family-accounts'&&method==='GET'){if(!guardianOf(u))fail('Esta ação é exclusiva do responsável.',403);return json(res,{accounts:await familyAccounts(u)});}
    if(path==='/api/family-accounts/enter'&&method==='POST'){
      if(!guardianOf(u))fail('Esta ação é exclusiva do responsável.',403);const b=await body(req),accounts=await familyAccounts(u);
      const target=b.userId?accounts.find(a=>a.userId===Number(b.userId)):accounts.find(a=>a.participantId&&a.participantId===Number(b.participantId));if(!target)fail('Dependente não encontrado.',404);
      let id=target.userId;if(!id){const email=dependentEmail(target.participantId);id=(await one('SELECT id FROM users WHERE email=?',email))?.id??Number((await run('INSERT INTO users(email,name,password,role,family_id) VALUES(?,?,?,?,?)',email,target.name,await password(randomBytes(24).toString('hex')),'learner',u.family_id)).lastInsertRowid);}
      const own=readCookie(req,'maker_session');res.setHeader('Set-Cookie',[cookie('maker_guardian',own,604800),cookie('maker_session',await newSession(id),604800)]);return json(res,{ok:true});
    }
    if(path==='/api/family-accounts/return'&&method==='POST'){const g=await guardianSession(req,u);if(!g)fail('Entre novamente com a conta do responsável.',403);await run('DELETE FROM sessions WHERE token=?',hash(readCookie(req,'maker_session')));res.setHeader('Set-Cookie',[cookie('maker_session',g.token,604800),cookie('maker_guardian','',0)]);return json(res,{ok:true});}
    if(path==='/api/dashboard'&&method==='GET'){
      const team=isTeam(u),fid=u.family_id;
      const scoped=(sql,clause='family_id')=>({sql:sql+(team?'':' WHERE '+clause+'=?'),params:team?[]:[fid]});
      const data=await db.snapshot({
        projects:{sql:team?'SELECT p.id,p.family_id,p.name,p.participant,p.kind,p.status,p.created,p.updated,p.minutes,p.grams,p.material_rate,p.extra_rate,p.included,p.period,p.approved_at,p.actual_minutes,p.actual_grams,p.used,p.charge,p.paid,p.exempt,p.bonus_minutes,p.bonus_cents,p.extra_items,'+openBillColumns+'f.name family_name,'+modelColumns+' FROM projects p JOIN families f ON f.id=p.family_id LEFT JOIN model_links ml ON ml.project_id=p.id ORDER BY p.created DESC':'SELECT p.id,p.family_id,p.name,p.participant,p.kind,p.status,p.created,p.updated,p.minutes,p.grams,p.material_rate,p.extra_rate,p.included,p.period,p.approved_at,p.actual_minutes,p.actual_grams,p.used,p.charge,p.paid,p.exempt,p.bonus_minutes,p.bonus_cents,p.extra_items,'+openBillColumns+modelColumns+' FROM projects p LEFT JOIN model_links ml ON ml.project_id=p.id WHERE p.family_id=? ORDER BY p.created DESC',params:team?[]:[fid]},
        queue:{sql:"SELECT p.id,p.name,p.family_id,p.status,p.minutes,p.approved_at,s.starts_at,s.ends_at,s.validated_at FROM projects p LEFT JOIN print_slots s ON s.project_id=p.id WHERE p.status IN ('queued','printing') ORDER BY CASE p.status WHEN 'printing' THEN 0 ELSE 1 END,COALESCE(s.starts_at,p.approved_at),p.id"},
        families:team?{sql:'SELECT * FROM families WHERE archived_at IS NULL'}:scoped('SELECT * FROM families','id'),
        archivedFamilies:team?{sql:'SELECT * FROM families WHERE archived_at IS NOT NULL'}:{sql:'SELECT * FROM families WHERE 1=0'},
        members:{sql:"SELECT u.id,u.name,u.email,u.role,u.family_id,t.user_id is_staff,c.whatsapp FROM users u LEFT JOIN team_members t ON t.user_id=u.id LEFT JOIN guardian_contacts c ON c.user_id=u.id WHERE "+(team?'u.family_id IS NOT NULL':u.role==='guardian'?'u.family_id=?':'1=0'),params:!team&&u.role==='guardian'?[fid]:[]},
        participants:scoped("SELECT p.*,COALESCE(s.age_group,'unspecified') age_group,COALESCE(s.notes,'') notes,COALESCE(s.active,1) active FROM participants p LEFT JOIN participant_settings s ON s.participant_id=p.id",'p.family_id'),
        benefits:{sql:"SELECT b.*,t.expires_on FROM benefits b LEFT JOIN benefit_terms t ON t.code=b.code WHERE b.kind='hours'"+(team?'':' AND b.family_id=?'),params:team?[]:[fid]},
        allocations:{...scoped('SELECT a.*,p.family_id FROM benefit_allocations a JOIN projects p ON p.id=a.project_id','p.family_id')},
        payments:{sql:"SELECT p.* FROM payments p WHERE p.family_id=? AND NOT EXISTS(SELECT 1 FROM cash_entries c WHERE c.source_key='payment:' || p.id AND c.voided_at IS NOT NULL) ORDER BY p.id DESC",params:[fid]},
        // Mensalidades e anuidades recebidas no mês (só a equipe vê o total do clube).
        membership:team&&canFinance(u)?{sql:"SELECT family_id,SUM(cents) cents,COUNT(*) n FROM cash_entries WHERE scope='club' AND kind='income' AND category='membership' AND voided_at IS NULL AND entry_date LIKE ? GROUP BY family_id",params:[period()+'-%']}:{sql:'SELECT 0 family_id,0 cents,0 n WHERE 1=0',params:[]},
        settings:{sql:'SELECT value FROM settings WHERE id=1'},
        ...(team?credits.specs():credits.specs(fid??-1))
      });
      for(const p of data.projects){p.extra_items=readExtraItems(p.extra_items);if(p.model_site)p.license_level=licenseLevel(p.model_license);}
      const group=rows=>{const map=new Map();for(const row of rows){if(!map.has(row.family_id))map.set(row.family_id,[]);map.get(row.family_id).push(row);}return map;};
      const byProject=group(data.projects),byMember=group(data.members),byDependent=group(data.participants),byBenefit=group(data.benefits),byAllocation=group(data.allocations);
      const listed=team?[...data.families,...(data.archivedFamilies||[])]:data.families;
      const balances=new Map(listed.map(f=>[f.id,computeQuota(byProject.get(f.id)||[],f.allowance,byBenefit.get(f.id)||[],byAllocation.get(f.id)||[])]));
      const wallet=fid?credits.read(data,fid):null;
      const pack=f=>({...f,balance:balances.get(f.id),credits:credits.read(data,f.id),members:byMember.get(f.id)||[],participants:byDependent.get(f.id)||[]});
      const families=team?data.families.map(pack):[];
      const archivedFamilies=team?(data.archivedFamilies||[]).map(pack):[];
      const queue=data.queue.map((p,i)=>({id:p.id,status:p.status,minutes:p.minutes,position:i+1,start:p.starts_at||null,end:p.ends_at||null,own:p.family_id===fid,name:team||p.family_id===fid?p.name:null,validated:team||p.family_id===fid?Boolean(p.validated_at):undefined}));
      return json(res,{projects:data.projects,queue,config:JSON.parse(data.settings[0].value),family:fid?listed.find(f=>f.id===fid)||null:null,balance:fid?balances.get(fid)||null:null,credits:wallet,creditsStarted:fid?data.creditTotals.some(t=>t.family_id===fid):false,participants:fid?byDependent.get(fid)||[]:[],families,archivedFamilies,familyMembers:u.role==='guardian'?byMember.get(fid)||[]:[],payments:data.payments,membership:team&&canFinance(u)?data.membership.map(r=>({family_id:r.family_id,cents:Number(r.cents),n:Number(r.n)})):null});
    }
    if(path==='/api/participants'&&method==='POST'){if(!guardianOf(u))fail('Esta ação é exclusiva do responsável.',403);const b=await body(req);if((await all('SELECT id FROM participants WHERE family_id=?',u.family_id)).length>=20)fail('Limite de 20 participantes por família.');(await run('INSERT INTO participants(family_id,name) VALUES(?,?)',u.family_id,str(b.name,'Nome',80)));return json(res,{ok:true});}
    if(path==='/api/projects'&&method==='POST'){
      const b=await body(req),onBehalf=b.onBehalf===true;let familyId;
      if(onBehalf){if(!canOperate(u))fail('Só a equipe cria pedido em nome de uma família.',403);familyId=integer(Number(b.familyId),'Família',1,1000000000);if(!(await one('SELECT id FROM families WHERE id=?',familyId)))fail('Família não encontrada.',404);}
      else{authorized(u,['guardian','learner']);if(!u.family_id)fail('Esta conta não está ligada a uma família.',403);familyId=u.family_id;}
      const kind=['idea','file','link'].includes(b.kind)?b.kind:'idea';
      const cfg=(await config()),colors=cfg.materials.filter(m=>m.active).flatMap(m=>m.colors);
      if(b.color!=='Quero ajuda'&&!colors.includes(b.color))fail('Escolha uma cor disponível.');
      // A piece chosen on a model site keeps only its link and details; the file stays on the original site.
      // "Quero um igual" from the club showcase reuses the piece's link, details and license check.
      const copy=kind==='link'&&b.galleryItem!=null?await gallery.forOrder(b.galleryItem):null;
      const link=copy?copy.link:kind==='link'?parseModelLink(b.link?.url):null,linkTitle=copy?copy.title:link?str(b.link?.title,'Nome da peça',200):null;
      const description=link&&!(typeof b.description==='string'&&b.description.trim())?(copy?'Igual à peça da vitrine do clube.':`Peça escolhida no ${link.siteName}.`):str(b.description,'Descrição',3000);
      const id=Number((await run('INSERT INTO projects(family_id,name,description,participant,kind,size,color,quantity,status,created,updated) VALUES(?,?,?,?,?,?,?,?,?,?,?)',familyId,str(b.name,'Nome do projeto',100),description,str(b.participant,'Participante',80),kind,str(b.size,'Tamanho',100),str(b.color,'Cor',80),integer(b.quantity,'Quantidade',1,50),onBehalf?'review':'draft',now(),now())).lastInsertRowid);
      if(link){const c=modelCache.get(link.url),info=copy||(c?.expires>Date.now()?c.info:null),key=info?.image?'model-'+randomBytes(24).toString('hex'):null;if(key)await storage.put(key,info.image.bytes);
       try{await run('INSERT INTO model_links(project_id,site,url,model_id,profile_id,title,author,license,image_key,image_mime,license_checked_by,license_checked_at,created) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)',id,link.site,link.url,link.modelId,link.profileId,linkTitle,info?.author??null,info?.license??null,key,key?info.image.mime:null,copy?.checkedBy??null,copy?.checkedAt??null,now());}catch(e){if(key)await storage.remove(key).catch(()=>{});throw e;}}
      if(onBehalf){await event(id,`Pedido criado pela equipe em nome da família, por ${u.name}.`);await run('INSERT INTO audit_log(user_id,action,target,created) VALUES(?,?,?,?)',u.id,'projects.create.onbehalf',String(id),now());}
      else await event(id,copy?'Pedido feito a partir da vitrine do clube, salvo como rascunho.':link?`Peça do ${link.siteName} salva como rascunho.`:'Ideia salva como rascunho.');
      return json(res,{id});
    }
    if(path==='/api/projects/bulk'&&method==='POST'){
      const b=await body(req);authorized(u,['admin']);if(!isAdmin(u))fail('Ação exclusiva da administração.',403);
      const ids=[...new Set((Array.isArray(b.ids)?b.ids:[]).map(Number))].filter(Number.isInteger);
      if(!['cancel','delete','finish','collect','paid','exempt'].includes(b.action))fail('Ação inválida.');if(!ids.length||ids.length>100)fail('Escolha de 1 a 100 pedidos.');
      const done=[],skipped=[];
      for(const id of ids){
        try{await tx(async()=>{const p=await one('SELECT * FROM projects WHERE id=?',id);if(!p)fail('Pedido não encontrado.',404);
          if(b.action==='cancel'){if(!['draft','review','question','approval','queued'].includes(p.status))fail('Após iniciar a impressão, só pela tela do pedido.');await cancelProject(p,u);}
          else if(b.action==='finish'){if(p.status!=='queued')fail('Só pedidos que estão na fila.');await finishProject(p,u,Math.max(1,p.minutes),Math.max(0.1,p.grams),'Pedido finalizado pela equipe com o consumo orçado (impresso fora do fluxo da máquina). Peça à retirar.');}
          else if(b.action==='collect')await collectProject(p,u);
          else if(b.action==='exempt')await exemptProject(p,u);
          else if(b.action==='paid'){if(!['ready','picked','completed'].includes(p.status))fail('Registre o pagamento após a conclusão da impressão.');await operations.recordProject(p,u);await run('UPDATE projects SET paid=1 WHERE id=?',id);await event(id,'Pagamento do projeto registrado pela equipe.');await closePickup(id);await schedule.onManualPaid(p,u);}
          else await deleteProject(p);
        });done.push(id);}catch(e){skipped.push({id,reason:e.message||'Não foi possível.'});}
      }
      if(done.length)await run('INSERT INTO audit_log(user_id,action,target,created) VALUES(?,?,?,?)',u.id,'projects.bulk.'+b.action,done.join(','),now());
      return json(res,{done,skipped});
    }
    const match=path.match(/^\/api\/projects\/(\d+)(?:\/(\w+))?$/);
    if(match&&!match[2]&&method==='GET'){
      // A tela do pedido inteira numa ida só ao banco; o acesso é conferido antes de qualquer resposta.
      const id=Number(match[1]);const {project:[found],slot,gallery:gallery_item,...d}=await db.snapshot({project:{sql:'SELECT * FROM projects WHERE id=?',params:[id]},slot:schedule.slotSpec(id),gallery:gallery.projectSpec(id),...quota.specs(id,familyOfProject),...credits.specs(id,familyOfProject),messages:{sql:'SELECT m.*,u.name,u.role,t.user_id is_staff,x.media_name,x.proposal,x.answered_at,x.answer_note,CASE WHEN x.media_key IS NULL THEN 0 ELSE 1 END has_media FROM messages m JOIN users u ON u.id=m.user_id LEFT JOIN team_members t ON t.user_id=u.id LEFT JOIN message_extras x ON x.message_id=m.id WHERE m.project_id=? ORDER BY m.id',params:[id]},events:{sql:'SELECT * FROM events WHERE project_id=? ORDER BY id',params:[id]},files:{sql:'SELECT id,name,size FROM files WHERE project_id=? ORDER BY id',params:[id]},openCharge:{sql:"SELECT method,installments,amount_cents,status,checkout_url,error_note FROM billing_contracts WHERE project_id=? AND (status IN ('creating','pending','needs_review','past_due') OR "+outstandingInstallments+") ORDER BY created DESC LIMIT 1",params:[id]},model:{sql:'SELECT site,url,model_id,profile_id,title,author,license,license_checked_at,(SELECT name FROM users WHERE id=license_checked_by) license_checked_name,CASE WHEN image_key IS NULL THEN 0 ELSE 1 END has_image FROM model_links WHERE project_id=?',params:[id]}});
      const p=visibleProject(found,u),m=d.model[0];
      return json(res,{...p,extra_items:readExtraItems(p.extra_items),quote:p.minutes?quote(p,d):null,messages:d.messages,events:d.events,files:d.files,model:m?{...m,license_level:licenseLevel(m.license)}:null,gallery:gallery_item[0]||null,slot:schedule.readSlot(slot[0],p.status,u),payment:openPayment(d.openCharge[0],u)});
    }
    if(match){const id=Number(match[1]),action=match[2],p=(await project(id,u));
      if(method!=='POST')fail('Ação não encontrada.',404);
      const b=await body(req);
      if(!canOperate(u)&&!(u.family_id&&u.family_id===p.family_id)&&['edit','submit','file','message'].includes(action))fail('Acesso operacional necessário.',403);
      if(action==='quotepreview'){
        authorized(u,canOperate(u)?null:['admin']);
        const c=(await config()),m=c.materials.find(m=>m.name===b.material&&m.active);if(!m)fail('Escolha um material disponível.');
        const minutes=integer(b.minutes,'Tempo total',1,10000),grams=num(b.grams,'Material total',0.1,10000),bal=await familyBalance(p.family_id),rates=quoteRates(b,c,m);
        const bonusMinutes=optInt(b.bonusMinutes,'Horas bonificadas',0,10000),bonusCents=optInt(b.bonusCents,'Bonificação em valor',0,100000000),extraItems=extraItemsInput(b.extraItems);
        if(bonusMinutes>minutes)fail('A bonificação de horas não pode passar do tempo do orçamento.');
        const q=pricedQuote({minutes,grams,available:bal.available,extraRate:rates.extraRate,materialRate:rates.materialRate,bonusMinutes,bonusCents,extraItems});
        const wallet=await credits.balance(p.family_id,{exclude:p.id});
        return json(res,{...q,balance:bal.available,balanceAfter:bal.available-q.included,hoursLine:hoursLine(q),credits:wallet.available,creditsAfter:wallet.available-q.total});
      }
      if(action==='edit'){
        if(!['draft','question','review'].includes(p.status))fail('Este projeto já tem orçamento. Peça uma nova avaliação antes de alterar.');
        const colors=(await config()).materials.filter(m=>m.active).flatMap(m=>m.colors);
        if(b.color!=='Quero ajuda'&&!colors.includes(b.color))fail('Escolha uma cor disponível.');
        (await run('UPDATE projects SET name=?,description=?,participant=?,size=?,color=?,quantity=?,updated=? WHERE id=?',str(b.name,'Nome',100),str(b.description,'Descrição',3000),str(b.participant,'Participante',80),str(b.size,'Tamanho',100),str(b.color,'Cor',80),integer(b.quantity,'Quantidade',1,50),now(),id));(await event(id,'Detalhes da ideia atualizados.'));
      }
      else if(action==='message'){
        // Messages may carry one image; the team may also ask the guardian to accept a proposal (for example a suggested model).
        const team=canOperate(u),text=typeof b.body==='string'?b.body.replace(/\r\n/g,'\n').trim():'',proposal=b.proposal===true;let file=null;
        if(b.media!=null){if(typeof b.media!=='object'||typeof b.media.data!=='string'||!b.media.data||!/^[A-Za-z0-9+/]*={0,2}$/.test(b.media.data))fail('Imagem inválida.');const bytes=Buffer.from(b.media.data,'base64');if(!bytes.length||bytes.length>10*1024*1024)fail('A imagem deve ter até 10 MB.');const type=mediaType(bytes);if(type?.kind!=='image')fail('Envie uma imagem JPG, PNG ou WebP.');file={...type,bytes,name:String(b.media.name||'imagem').replace(/[\\/\0-\x1f]/g,'').trim().slice(0,120)||'imagem'};}
        if(!text&&!file)fail('Escreva a mensagem ou anexe uma imagem.');if(text.length>3000)fail('A mensagem pode ter até 3.000 caracteres.');
        if(proposal&&!team)fail('Somente a equipe envia propostas para aceite.',403);if(proposal&&!['review','question','approval'].includes(p.status))fail('Envie propostas antes de o projeto entrar na fila.');
        const key=file?'message-'+randomBytes(24).toString('hex'):null;if(file)await storage.put(key,file.bytes);
        try{await tx(async()=>{const mid=Number((await run('INSERT INTO messages(project_id,user_id,body,created) VALUES(?,?,?,?)',id,u.id,text,now())).lastInsertRowid);
         if(file||proposal)await run('INSERT INTO message_extras(message_id,media_key,media_name,media_mime,media_size,proposal) VALUES(?,?,?,?,?,?)',mid,key,file?.name??null,file?.mime??null,file?.bytes.length??null,proposal?'pending':null);
         if(proposal){await run("UPDATE projects SET status='question',updated=? WHERE id=?",now(),id);await event(id,'A equipe enviou uma proposta para o responsável aceitar.');}});}
        catch(e){if(key)await storage.remove(key).catch(()=>{});throw e;}
        if(team){const short=text.length>700?text.slice(0,700)+'…':text,msg=`Olá, {nome}! A equipe do Clube Maker 3D escreveu sobre o projeto "${p.name}":\n\n${short||'Veja a imagem enviada.'}\n\n${proposal?'Abra o portal para aceitar ou pedir ajustes nesta proposta':'Responda pelo portal'}: ${process.env.PUBLIC_ORIGIN||'https://maker3d.emersol.ai'}/`;
         try{if((await broadcasts.notifyFamily({authorId:u.id,familyId:p.family_id,text:msg,media:file?{key,name:file.name,mime:file.mime,size:file.bytes.length}:null})).queued)void broadcasts.tick().catch(()=>console.error('Falha no envio de comunicados.'));}catch{console.error('Falha ao avisar a família pelo WhatsApp.');}}
      }
      else if(action==='answer'){
        if(!guardianOf(u)||p.family_id!==u.family_id)fail('Somente o responsável desta família pode responder.',403);
        const accept=b.accept===true,note=accept?(typeof b.note==='string'?b.note.trim().slice(0,1000):''):str(b.note,'O que ajustar',1000),mid=Number(b.messageId);
        await tx(async()=>{const x=await one('SELECT x.proposal FROM message_extras x JOIN messages m ON m.id=x.message_id WHERE x.message_id=? AND m.project_id=?',mid,id);if(x?.proposal!=='pending')fail('Esta proposta não está aguardando resposta.',409);
         await run('UPDATE message_extras SET proposal=?,answered_by=?,answered_at=?,answer_note=? WHERE message_id=?',accept?'accepted':'declined',u.id,now(),note||null,mid);
         await run('INSERT INTO messages(project_id,user_id,body,created) VALUES(?,?,?,?)',id,u.id,(accept?'Proposta aceita.':'Pedi ajustes na proposta.')+(note?'\n'+note:''),now());
         if(p.status==='question'&&!(await one("SELECT x.message_id FROM message_extras x JOIN messages m ON m.id=x.message_id WHERE m.project_id=? AND x.proposal='pending'",id)))await run("UPDATE projects SET status='review',updated=? WHERE id=?",now(),id);
         await event(id,accept?'Responsável aceitou a proposta da equipe.':'Responsável pediu ajustes na proposta da equipe.');});
      }
      else if(action==='submit'){if(!['draft','question'].includes(p.status))fail('Este projeto já foi enviado.');if(p.kind==='file'&&!(await one('SELECT id FROM files WHERE project_id=?',id)))fail('Adicione seu arquivo STL ou 3MF antes de enviar.');(await run("UPDATE projects SET status='review',updated=? WHERE id=?",now(),id));(await event(id,'Projeto enviado para avaliação.'));}
      else if(action==='file'){
        if(!['draft','question','review'].includes(p.status)&&!(['approval','queued'].includes(p.status)&&await schedule.projectSlot(id,u)))fail('Arquivos só podem ser enviados antes do orçamento.');
        const name=str(b.name,'Arquivo',150),ext=extname(name).toLowerCase();if(!['.stl','.3mf','.png','.jpg','.jpeg'].includes(ext))fail('Envie STL, 3MF, PNG ou JPG.');
        if(typeof b.data!=='string'||!b.data||!/^[A-Za-z0-9+/]*={0,2}$/.test(b.data))fail('Arquivo inválido.');const bytes=Buffer.from(b.data,'base64');if(bytes.length>MAX_MODEL_BYTES||!bytes.length)fail('O arquivo deve ter entre 1 byte e 25 MB.');if((await all('SELECT id FROM files WHERE project_id=?',id)).length>=5)fail('Limite de cinco arquivos por projeto.');
        if(p.kind==='file'&&!['.stl','.3mf'].includes(ext))fail('Neste projeto, envie um arquivo STL ou 3MF.');
        const key=randomBytes(24).toString('hex');await storage.put(key,bytes);try{(await run('INSERT INTO files(project_id,name,path,size) VALUES(?,?,?,?)',id,name,key,bytes.length));}catch(e){await storage.remove(key);throw e;}(await event(id,`Arquivo adicionado: ${name}`));
      }
      else if(action==='quote'){
        authorized(u,canOperate(u)?null:['admin']);if(!['review','question','approval','failed'].includes(p.status))fail('O projeto precisa estar em avaliação para receber um orçamento.');
        const model=p.kind==='link'?(await one('SELECT license,license_checked_at FROM model_links WHERE project_id=?',id)):null;if(model&&licenseLevel(model.license)!=='open'&&!model.license_checked_at)fail('Confira a licença do modelo antes de preparar o orçamento.');
        const c=(await config()),m=c.materials.find(m=>m.name===b.material&&m.active);if(!m)fail('Escolha um material disponível.');
        const minutes=integer(b.minutes,'Tempo total',1,10000),grams=num(b.grams,'Material total',0.1,10000),note=str(b.note,'Orientação',1000),rates=quoteRates(b,c,m);
        const bonusMinutes=optInt(b.bonusMinutes,'Horas bonificadas',0,10000),bonusCents=optInt(b.bonusCents,'Bonificação em valor',0,100000000),extraItems=extraItemsInput(b.extraItems);
        if(bonusMinutes>minutes)fail('A bonificação de horas não pode passar do tempo do orçamento.');
        const listed=extraItemsText(extraItems);
        (await run("UPDATE projects SET status='approval',minutes=?,grams=?,material=?,material_rate=?,extra_rate=?,quote_note=?,bonus_minutes=?,bonus_cents=?,custom_rates=?,extra_items=?,updated=? WHERE id=?",minutes,grams,m.name,rates.materialRate,rates.extraRate,note,bonusMinutes,bonusCents,rates.custom,JSON.stringify(extraItems),now(),id));(await event(id,`Orçamento preparado. Proposta à família: ${note.replace(/[.!?…]\s*$/,'')}.${rates.custom?` Valores ajustados pela equipe: hora ${brMoney(rates.extraRate)} e filamento ${brMoney(rates.materialRate)}/kg.`:''}${listed?` Itens adicionais: ${listed}.`:''} Aguardando aprovação do responsável.`));await quotes.queue(p.family_id,u);
      }
      else if(action==='license'){authorized(u,canOperate(u)?null:['admin']);if(b.checked!==true)fail('Confirme que conferiu a licença do modelo.');if(!['draft','review','question','approval','failed'].includes(p.status))fail('A licença é conferida antes do orçamento.');if(!(await run('UPDATE model_links SET license_checked_by=?,license_checked_at=? WHERE project_id=? AND license_checked_at IS NULL',u.id,now(),id)).changes)fail('Este pedido não tem licença para conferir.',409);(await event(id,'A equipe conferiu a licença do modelo e liberou a impressão.'));}
      else if(action==='approve'){
        if(!guardianOf(u)||p.family_id!==u.family_id)fail('Somente o responsável desta família pode aprovar.',403);(await tx(async ()=>{const current=(await project(id,u));if(current.status!=='approval')fail('Este orçamento não está mais disponível.');const q=(await quoteNow(current));if(b.total!==q.total||b.included!==q.included)fail('O saldo mudou. Reabra o orçamento para conferir o valor atualizado.',409);await terms.require(current.family_id);await credits.ensure(current.family_id,q.total,{exclude:id});await quota.reserve(id,current.family_id,q.included);(await run("UPDATE projects SET status='queued',included=?,period=?,approved_at=?,charge=?,updated=? WHERE id=?",q.included,period(),now(),q.total,now(),id));(await event(id,`Orçamento aprovado. ${brMoney(q.total)} reservados dos créditos da família; o débito acontece ao concluir a impressão.`));await schedule.onApproved(current,u);}));
      }
      else if(action==='approvefamily'){
        // The guardian confirmed with the team (phone, WhatsApp, in person); the team records it. The value is reserved from the family credits.
        if(!canOperate(u))fail('Só a equipe registra a aprovação da família.',403);if(b.confirmed!==true)fail('Confirme que o responsável aprovou este orçamento.');
        await tx(async()=>{const current=await project(id,u);if(current.status!=='approval')fail('Este orçamento não está aguardando aprovação.');const q=await quoteNow(current);if(b.total!==q.total||b.included!==q.included)fail('O saldo mudou. Reabra o pedido para conferir o valor atualizado.',409);
         await terms.require(current.family_id);await credits.ensure(current.family_id,q.total,{exclude:id});await quota.reserve(id,current.family_id,q.included);
         await run("UPDATE projects SET status='queued',included=?,period=?,approved_at=?,charge=?,updated=? WHERE id=?",q.included,period(),now(),q.total,now(),id);
         await event(id,`Orçamento aprovado (confirmação do responsável registrada pela equipe, por ${u.name}). ${brMoney(q.total)} reservados dos créditos da família; o débito acontece ao concluir a impressão.`);
         await run('INSERT INTO audit_log(user_id,action,target,created) VALUES(?,?,?,?)',u.id,'projects.approve.onbehalf',String(id),now());
         await schedule.onApproved(current,u);});
        return json(res,{ok:true});
      }
      else if(action==='revise'){if(!guardianOf(u)||p.family_id!==u.family_id)fail('Somente o responsável desta família pode alterar a aprovação.',403);if(p.status!=='approval')fail('Não há orçamento aguardando aprovação.');(await run("UPDATE projects SET status='review',updated=? WHERE id=?",now(),id));(await event(id,'Responsável solicitou uma alteração no orçamento.'));}
      else if(action==='cancel'){authorized(u,canOperate(u)?null:['guardian']);if(!canOperate(u)&&p.family_id!==u.family_id)fail('Ação exclusiva da sua família.',403);if(!['draft','review','question','approval','queued'].includes(p.status))fail('Após iniciar a impressão, converse com a equipe.');await cancelProject(p,u);}
      else if(action==='question'){authorized(u,canOperate(u)?null:['admin']);if(!['review','approval'].includes(p.status))fail('Esta etapa não permite pedir ajustes.');const note=str(b.note,'Pergunta',1000);(await run("UPDATE projects SET status='question',updated=? WHERE id=?",now(),id));(await run('INSERT INTO messages(project_id,user_id,body,created) VALUES(?,?,?,?)',id,u.id,note,now()));(await event(id,'A equipe precisa de uma informação para continuar.'));}
      else if(action==='start'){authorized(u,canOperate(u)?null:['admin']);if(p.status!=='queued'||b.checked!==true)fail('Confira a máquina antes de iniciar.');if((await one("SELECT id FROM projects WHERE status='printing'")))fail('Já existe uma impressão em andamento.');await schedule.beforeStart(p);(await run("UPDATE projects SET status='printing',updated=? WHERE id=?",now(),id));(await event(id,'Máquina conferida pelo responsável. Impressão iniciada.'));await schedule.onStarted(p,u);}
      else if(action==='finish'){authorized(u,canOperate(u)?null:['admin']);if(!['printing','queued'].includes(p.status))fail('O projeto não está na fila nem em impressão.');const minutes=integer(b.minutes,'Tempo real',1,10000),grams=num(b.grams,'Material real',0.1,10000);await finishProject(p,u,minutes,grams,p.status==='queued'?'Pedido finalizado pela equipe (impresso fora do fluxo da máquina). Peça à retirar.':undefined,b.notify===true);}
      else if(action==='fail'){authorized(u,canOperate(u)?null:['admin']);if(p.status!=='printing')fail('O projeto não está em impressão.');const reason=str(b.reason,'Motivo',1000),lost=b.grams===undefined||b.grams===null||b.grams===''?0:num(Number(b.grams),'Material gasto',0,10000);(await run("UPDATE projects SET status='failed',included=0,used=0,charge=0,updated=? WHERE id=?",now(),id));(await event(id,`Impressão interrompida: ${reason}.${lost?` ${lost} g de filamento gastos na tentativa.`:''} Sem débito nos créditos. A equipe preparará um novo orçamento antes de tentar novamente.`));await credits.sync(id,u);await schedule.onFailed(p,u,reason,lost);}
      else if(action==='collect'){authorized(u,canOperate(u)?null:['guardian']);if(!canOperate(u)&&p.family_id!==u.family_id)fail('Ação exclusiva da sua família.',403);await collectProject(p,u);}
      else if(action==='exempt'){await exemptProject(p,u);}
      else if(action==='paid'){authorized(u,canFinance(u)?null:['admin']);if(!['ready','picked','completed'].includes(p.status))fail('Registre o pagamento após a conclusão da impressão.');await operations.recordProject(p,u);(await run('UPDATE projects SET paid=1 WHERE id=?',id));await credits.sync(id,u);(await event(id,'Pagamento do projeto registrado pela equipe.'));await closePickup(id);await schedule.onManualPaid(p,u);}
      else if(action==='charge'){
        // Desde 28/11/2026 os pedidos saem dos créditos da família; não há PIX por pedido.
        if(!canFinance(u)&&!canOperate(u))fail('Ação exclusiva da equipe.',403);
        fail('Os pedidos são pagos com os créditos da família. Para receber, gere um PIX de créditos em Famílias.',409);
      }
      else if(action==='duplicate'){
        // A repeat order: same family, piece, files and quote. It waits for the guardian's approval like any new quote.
        if(!canOperate(u))fail('Só a equipe duplica pedidos.',403);if(!p.minutes||!p.material)fail('Só é possível duplicar um pedido que já tem orçamento.');
        const keys=[];let copyId;
        try{
         const files=await all('SELECT name,path,size FROM files WHERE project_id=? ORDER BY id',id),model=await one('SELECT * FROM model_links WHERE project_id=?',id);
         const copied=[];for(const f of files){const key=randomBytes(24).toString('hex');await storage.put(key,await storage.get(f.path));keys.push(key);copied.push({...f,path:key});}
         const imageKey=model?.image_key?'model-'+randomBytes(24).toString('hex'):null;if(imageKey){await storage.put(imageKey,await storage.get(model.image_key));keys.push(imageKey);}
         await tx(async()=>{
          copyId=Number((await run("INSERT INTO projects(family_id,name,description,participant,kind,size,color,quantity,status,created,updated,minutes,grams,material,material_rate,extra_rate,quote_note,bonus_minutes,bonus_cents,custom_rates,extra_items) VALUES(?,?,?,?,?,?,?,?,'approval',?,?,?,?,?,?,?,?,?,?,?,?)",p.family_id,p.name,p.description,p.participant,p.kind,p.size,p.color,p.quantity,now(),now(),p.minutes,p.grams,p.material,p.material_rate,p.extra_rate,p.quote_note,p.bonus_minutes,p.bonus_cents,p.custom_rates,JSON.stringify(readExtraItems(p.extra_items)))).lastInsertRowid);
          for(const f of copied)await run('INSERT INTO files(project_id,name,path,size) VALUES(?,?,?,?)',copyId,f.name,f.path,f.size);
          if(model)await run('INSERT INTO model_links(project_id,site,url,model_id,profile_id,title,author,license,image_key,image_mime,license_checked_by,license_checked_at,created) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)',copyId,model.site,model.url,model.model_id,model.profile_id,model.title,model.author,model.license,imageKey,imageKey?model.image_mime:null,model.license_checked_by,model.license_checked_at,now());
          const listed=extraItemsText(readExtraItems(p.extra_items));
          await event(copyId,`Pedido repetido pela equipe a partir do pedido #${String(id).padStart(3,'0')}, por ${u.name}. Mesma peça, quantidade e orçamento.`);
          await event(copyId,`Orçamento preparado. Proposta à família: ${String(p.quote_note).replace(/[.!?…]\s*$/,'')}.${Number(p.custom_rates)?` Valores ajustados pela equipe: hora ${brMoney(p.extra_rate)} e filamento ${brMoney(p.material_rate)}/kg.`:''}${listed?` Itens adicionais: ${listed}.`:''} Aguardando aprovação do responsável.`);
          await event(id,`A equipe repetiu este pedido no pedido #${String(copyId).padStart(3,'0')}.`);
          await run('INSERT INTO audit_log(user_id,action,target,created) VALUES(?,?,?,?)',u.id,'projects.duplicate',`${id}->${copyId}`,now());
         });
        }catch(e){for(const k of keys)await storage.remove(k).catch(()=>{});throw e;}
        await quotes.queue(p.family_id,u);
        return json(res,{ok:true,id:copyId});
      }
      else fail('Ação não encontrada.',404);
      return json(res,{ok:true});
    }
    const messageMedia=path.match(/^\/api\/message-media\/(\d+)$/);
    if(messageMedia&&method==='GET'){const x=(await one('SELECT x.media_key,x.media_mime,m.project_id FROM message_extras x JOIN messages m ON m.id=x.message_id WHERE x.message_id=?',Number(messageMedia[1])));if(!x?.media_key)fail('Imagem não encontrada.',404);(await project(x.project_id,u));const bytes=await storage.get(x.media_key);res.writeHead(200,{'Content-Type':x.media_mime,'Cache-Control':'private, max-age=86400','Content-Disposition':'inline'});res.end(bytes);return;}
    const modelImage=path.match(/^\/api\/model-image\/(\d+)$/);
    if(modelImage&&method==='GET'){const id=Number(modelImage[1]);(await project(id,u));const m=(await one('SELECT image_key,image_mime FROM model_links WHERE project_id=?',id));if(!m?.image_key)fail('Imagem não encontrada.',404);const bytes=await storage.get(m.image_key);res.writeHead(200,{'Content-Type':m.image_mime,'Cache-Control':'private, max-age=86400','Content-Disposition':'inline'});res.end(bytes);return;}
    const download=path.match(/^\/api\/files\/(\d+)$/);
    if(download&&method==='GET'){const f=(await one('SELECT * FROM files WHERE id=?',Number(download[1])));if(!f)fail('Arquivo não encontrado.',404);(await project(f.project_id,u));const bytes=await storage.get(f.path);res.writeHead(200,{'Content-Type':'application/octet-stream','Content-Disposition':`attachment; filename*=UTF-8''${encodeURIComponent(f.name).replace(/'/g,'%27')}`});res.end(bytes);return;}
    authorized(u,canOperate(u)?null:['admin']);
    if(path==='/api/families'&&method==='POST'){const b=await body(req),c=(await config());if((await all('SELECT id FROM families WHERE archived_at IS NULL')).length>=10)fail('O piloto está limitado a 10 famílias.');if(b.plan==='annual')fail('A anuidade foi encerrada. A participação é pela mensalidade, que vira créditos para imprimir.');if(b.plan!=='monthly')fail('Plano inválido.');const id=(await run('INSERT INTO families(name,plan,allowance,created) VALUES(?,?,?,?)',str(b.name,'Família',80),b.plan,Math.round(c.hours*60),now())).lastInsertRowid;return json(res,{id:Number(id)});}
    if(path==='/api/invites'&&method==='POST'){const b=await body(req);if(!(await one('SELECT id FROM families WHERE id=?',Number(b.familyId))))fail('Família não encontrada.');if(!['guardian','learner'].includes(b.role))fail('Perfil inválido.');const token=randomBytes(24).toString('hex');(await run('INSERT INTO invites VALUES(?,?,?,?)',hash(token),Number(b.familyId),b.role,Date.now()+7*86400000));return json(res,{token});}
    if(path==='/api/settings'&&method==='POST'){authorized(u,['admin']);const b=await body(req);integer(b.monthly,'Mensalidade',0,1000000);delete b.annual;b.hours=b.hours===undefined||b.hours===null||b.hours===''?0:b.hours;num(b.hours,'Horas',0,100);integer(b.extra,'Valor da hora',0,100000);num(b.markup,'Acréscimo do material',0,200);if(!Array.isArray(b.materials)||!b.materials.length||b.materials.length>20)fail('Cadastre de 1 a 20 materiais.');const names=new Set();for(const m of b.materials){m.name=str(m.name,'Material',40);if(names.has(m.name))fail('Nomes de materiais devem ser únicos.');names.add(m.name);integer(m.cost,'Custo por kg',1,1000000);if(typeof m.active!=='boolean'||!Array.isArray(m.colors)||!m.colors.length||m.colors.length>20)fail('Informe as cores do material.');m.colors=m.colors.map(c=>str(c,'Cor',40));}(await run('UPDATE settings SET value=? WHERE id=1',JSON.stringify(b)));return json(res,{ok:true});}
    fail('Ação não encontrada.',404);
}

// Horas de presente: avisa o responsável principal pelo mesmo WhatsApp dos demais avisos (o cliente é criado mais abaixo).
const notifyHours=async({family,minutes,expiresOn,user})=>{try{const h=Number((minutes/60).toFixed(2)).toLocaleString('pt-BR'),until=expiresOn.split('-').reverse().join('/');if((await broadcasts.notifyFamily({authorId:user.id,familyId:family.id,text:`🎉 Olá, {nome}! Olha que legal: a família ${family.name} ganhou ${h} ${minutes===60?'hora':'horas'} de crédito para imprimir ainda mais no Clube Maker 3D! 🖨️✨ Use até ${until} para dar vida às suas ideias. Abra um pedido: ${process.env.PUBLIC_ORIGIN||'https://maker3d.emersol.ai'}`})).queued)void broadcasts.tick().catch(()=>console.error('Falha no envio de comunicados.'));}catch{console.error('Falha ao avisar a família sobre as horas.');}};
const operations=createOperations({db,quota,fail,str,integer,body,json,creds,password,login,onHours:notifyHours});
await db.transaction(()=>operations.backfill());
const billing=createBilling({db,fail,str,integer,config,onCharge:c=>automation.onCharge(c),notify:e=>schedule.onPaid(e)});
const asaas=new AsaasProvider({key:process.env.ASAAS_API_KEY,webhookToken:process.env.ASAAS_WEBHOOK_TOKEN,environment:process.env.ASAAS_ENV||'production'});
// One WhatsApp client for billing, reports and notices, so switching the instance changes every sender at once.
const evolution=new EvolutionClient({url:process.env.EVOLUTION_URL,key:process.env.EVOLUTION_API_KEY,instance:process.env.EVOLUTION_INSTANCE});
const automation=createAutomation({db,billing,asaas,fail,evolution});
await automation.loadInstance();
const features=createFeatures({db,quota,storage,fail,str,integer,body,json,config,password,creds,login,automation});
const gallery=createGallery({db,storage,fail,str,integer,num,body,json,event,modelInfo:url=>{const c=modelCache.get(url);return c?.expires>Date.now()?c.info:null;}});
const automationTimer=setInterval(()=>automation.tick().catch(()=>console.error('Falha no ciclo de automação WhatsApp.')),60000);automationTimer.unref();
const broadcasts=createBroadcasts({db,storage,fail,evolution});
const broadcastTimer=setInterval(()=>broadcasts.tick().catch(()=>console.error('Falha no envio de comunicados.')),20000);broadcastTimer.unref();
const quotes=createQuoteNotices({db,quota,credits,billing,config,broadcasts});broadcasts.usePrepare(quotes.prepare);
const deliveries=createDeliveryTracker({db,client:evolution,enabled:broadcasts.enabled});
const deliveryTimer=setInterval(()=>deliveries.tick().catch(()=>console.error('Falha ao conferir entregas do WhatsApp.')),60000);deliveryTimer.unref();
const terms=createTerms({db,fail,str,body,json,config,broadcasts});
await db.transaction(()=>terms.seed());
const schedule=createSchedule({openQuotes:fid=>quotes.afterPayment(fid),db,quota,billing,credits,broadcasts,config,fail,str,num,integer,body,json,event,requireTerms:fid=>terms.require(fid)});
await db.transaction(()=>schedule.backfill());
const printer=createPrinter({db,fail,onEvent:(kind,info)=>schedule.onPrinter(kind,info),printingFamily:()=>schedule.printingFamily(),otherSource:()=>homeAssistant.active(),liveFrame:{available:()=>homeAssistant.frame.available(),get:()=>homeAssistant.frame.get()}});
schedule.useMeasured(()=>printer.lastJob());
const homeAssistant=createHomeAssistant({db,fail,ingest:(status,image)=>printer.ingest(status,image)});
await homeAssistant.load();
const haTimer=setInterval(()=>{void homeAssistant.tick();},15000);haTimer.unref();
const scheduleTick=()=>{void schedule.tick().then(()=>automation.tick()).catch(()=>console.error('Falha no ciclo da agenda.'));};
const scheduleTimer=setInterval(scheduleTick,60000);scheduleTimer.unref();
// Static assets are compressed once at startup. index.html points to /file?v=<hash>, so browsers
// can keep CSS/JS for a year and skip revalidation; a new release changes the hash.
const staticTypes={'.html':'text/html; charset=utf-8','.js':'text/javascript; charset=utf-8','.css':'text/css; charset=utf-8','.svg':'image/svg+xml','.vtt':'text/vtt; charset=utf-8','.mp4':'video/mp4','.jpg':'image/jpeg'};
function staticEntry(bytes,file){const gzip=gzipSync(bytes,{level:9}),br=brotliCompressSync(bytes,{params:{[zlibConstants.BROTLI_PARAM_QUALITY]:11}});return {bytes,gzip,br,version:hash(bytes).slice(0,16),etags:{identity:'"'+hash(bytes)+'"',gzip:'"'+hash(gzip)+'"',br:'"'+hash(br)+'"'},type:staticTypes[extname(file)]};}
const staticFiles=new Map(Object.entries({'/app.js':'app.js','/features.js':'features.js','/navigation.js':'navigation.js','/mobile.css':'mobile.css','/operations.js':'operations.js','/billing.js':'billing.js','/credits.js':'credits.js','/messages.js':'messages.js','/gallery.js':'gallery.js','/schedule.js':'schedule.js','/schedule.css':'schedule.css','/terms.js':'terms.js','/pricing.js':'pricing.js','/simulator.js':'simulator.js','/como-pedir-orcamento.vtt':'como-pedir-orcamento.vtt','/como-usar-o-simulador.vtt':'como-usar-o-simulador.vtt','/styles.css':'styles.css','/themes.css':'themes.css','/art.svg':'art.svg','/brand.css':'brand.css','/brand-icon.svg':'brand-icon.svg','/favicon.svg':'favicon.svg','/guia-impressao-3d.html':'guia-impressao-3d.html','/guia-vitrine.html':'guia-vitrine.html'}).map(([url,file])=>[url,staticEntry(readFileSync(join(root,'public',file)),file)]));
// Vídeo e capa já são comprimidos: ficam fora do gzip/brotli e aceitam Range, que o Safari exige para tocar.
const staticMedia=new Map(['como-pedir-orcamento.mp4','como-pedir-orcamento.jpg','como-usar-o-simulador.mp4','como-usar-o-simulador.jpg'].map(file=>{const bytes=readFileSync(join(root,'public',file));return ['/'+file,{bytes,etag:'"'+hash(bytes)+'"',type:staticTypes[extname(file)]}];}));
function sendMedia(req,res,file){
 res.setHeader('Cache-Control','public, max-age=86400');res.setHeader('ETag',file.etag);res.setHeader('Accept-Ranges','bytes');
 if(req.headers['if-none-match']===file.etag){res.writeHead(304);res.end();return;}
 const size=file.bytes.length,m=String(req.headers.range||'').match(/^bytes=(\d*)-(\d*)$/),stale=req.headers['if-range']&&req.headers['if-range']!==file.etag;
 let start=0,end=size-1,status=200;
 if(m&&(m[1]||m[2])&&!stale){
  if(m[1]){start=Number(m[1]);if(m[2])end=Math.min(Number(m[2]),end);}else start=Math.max(0,size-Number(m[2]));
  if(start>end){res.writeHead(416,{'Content-Range':`bytes */${size}`});res.end();return;}
  status=206;res.setHeader('Content-Range',`bytes ${start}-${end}/${size}`);
 }
 res.writeHead(status,{'Content-Type':file.type,'Content-Length':end-start+1});res.end(req.method==='HEAD'?undefined:file.bytes.subarray(start,end+1));
}
// The member guides are also offered as standalone pages, so their stylesheet stays inline and is allowed by hash.
for(const page of ['/guia-impressao-3d.html','/guia-vitrine.html']){const guide=staticFiles.get(page),style=guide.bytes.toString('utf8').match(/<style>([\s\S]*?)<\/style>/)[1];guide.csp=`default-src 'none'; style-src 'sha256-${createHash('sha256').update(style).digest('base64')}'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`;}
staticFiles.set('/',staticEntry(Buffer.from(readFileSync(join(root,'public','index.html'),'utf8').replace(/(href|src)="(\/[\w.-]+\.(?:css|js|svg))"/g,(m,attr,url)=>staticFiles.has(url)?`${attr}="${url}?v=${staticFiles.get(url).version}"`:m)),'index.html'));
const cleanup=setInterval(()=>{for(const [k,v]of attempts)if(v.until<Date.now())attempts.delete(k);},60000);cleanup.unref();
const server=http.createServer(async(req,res)=>{
  try {
    const requestPath=new URL(req.url,'http://localhost').pathname;
    if(requestPath==='/api/webhooks/asaas'&&req.method==='POST'){
      validateRequest(req,true);res.setHeader('Cache-Control','no-store');
      const event=await billing.parseWebhook(await rawBody(req),req.headers),result=await billing.handleEvent(event);json(res,{ok:true,...result});scheduleTick();return;
    }
    if(requestPath==='/api/printer/report'&&req.method==='POST'){validateRequest(req,true);res.setHeader('Cache-Control','no-store');json(res,await printer.report(await rawBody(req,3*1024*1024),req.headers));return;}
    if(requestPath==='/api/model-links/preview'){await modelPreview(req,res);return;}
    if(requestPath.startsWith('/api/printer/homeassistant')){await homeAssistantRequest(req,res,requestPath);return;}
    if(requestPath==='/api/billing'||requestPath.startsWith('/api/billing/')){await billingRequest(req,res,requestPath);if(req.method==='POST')scheduleTick();return;}
    if(requestPath==='/api/messages'||requestPath.startsWith('/api/messages/')){await messagesRequest(req,res,requestPath);if(req.method==='POST')void broadcasts.tick().catch(()=>console.error('Falha no envio de comunicados.'));return;}
    if(req.url==='/healthz'&&req.method==='GET'){await db.one('SELECT 1 AS ok');json(res,{ok:true});return;}
    const mutation=!['GET','HEAD'].includes(req.method);
    if(mutation)await body(req);
    res.deferJson=mutation;
    if(new URL(req.url,'http://localhost').pathname.startsWith('/api/'))await db.withRequest(()=>handle(req,res),mutation);else await handle(req,res);
    if(res.pendingJson){res.deferJson=false;json(res,res.pendingJson.obj,res.pendingJson.status);}
    if(requestPath==='/api/enroll'&&req.method==='POST')void automation.tick().catch(()=>console.error('Falha na automação após cadastro.'));
    if(mutation&&(requestPath.startsWith('/api/projects/')||requestPath.startsWith('/api/schedule/')))scheduleTick();
  }catch(e){
    res.deferJson=false;
    if(!e.status)console.error('Falha interna na solicitação:',e.code||'internal_error');
    if(!res.headersSent){res.removeHeader('Set-Cookie');json(res,{error:e.status?e.message:'Não foi possível concluir. Tente novamente.'},e.status||500);}else res.end();
  }
});
server.listen(Number(process.env.PORT||3000),process.env.HOST||'127.0.0.1',()=>console.log(`Clube Maker 3D disponível em http://${process.env.HOST||'127.0.0.1'}:${process.env.PORT||3000}`));

for(const signal of ['SIGTERM','SIGINT'])process.on(signal,()=>{clearInterval(automationTimer);clearInterval(broadcastTimer);clearInterval(deliveryTimer);clearInterval(scheduleTimer);clearInterval(haTimer);server.close(async()=>{await db.close();process.exit(0);});});
