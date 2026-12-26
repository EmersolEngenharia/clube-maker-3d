import {addCredit} from './credits.mjs';
import {randomBytes,createHash} from 'node:crypto';
import {isAdmin,isTeam,canFinance,canOperate} from './permissions.mjs';
import {localDate,monthEnd,expiry} from './quota.mjs';
import {period,splitCents,addMonths,installmentSourceKey} from './domain.mjs';
const hash=s=>createHash('sha256').update(s).digest('hex');
const now=()=>new Date().toISOString();
export function createOperations({db,quota,fail,str,integer,body,json,creds,password,login,onHours=async()=>{}}){
 const one=(q,...a)=>db.one(q,...a),all=(q,...a)=>db.all(q,...a),run=(q,...a)=>db.run(q,...a);
 const need=(ok)=>{if(!ok)fail('Você não tem permissão para esta ação.',403);};
 const audit=(u,action,target)=>run('INSERT INTO audit_log(user_id,action,target,created) VALUES(?,?,?,?)',u.id,action,String(target),now());
 function date(value,label='Data'){if(typeof value!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(value)||!Number.isFinite(Date.parse(value+'T12:00:00Z'))||new Date(value+'T12:00:00Z').toISOString().slice(0,10)!==value)fail(`${label}: informe uma data válida.`);return value;}
 const requestKey=b=>str(b.requestKey,'Identificação do lançamento',100);
 const accessRole=value=>{if(!['admin','finance','operator'].includes(value))fail('Função inválida.');return value;};
 async function family(id){const f=await one('SELECT * FROM families WHERE id=?',integer(id,'Família',1,2147483647));if(!f)fail('Família não encontrada.',404);return f;}
 function ownFamily(u){need(['guardian','learner','admin'].includes(u.role)&&Boolean(u.family_id));return u.family_id;}
 const familyKinds={income:['sales','allowance','gift','other_income'],expense:['supplies','shipping','purchase','other_expense']};
 function shiftMonth(ym,delta){const [y,m]=ym.split('-').map(Number);return new Date(Date.UTC(y,m-1+delta,1)).toISOString().slice(0,7);}
 // Months inside the chosen period, at least six and at most twelve, so a single month still has a small history.
 function financeSeries(rows,from,to){
  const end=to.slice(0,7);let start=from.slice(0,7);const wide=shiftMonth(end,-5);if(wide<start)start=wide;const cap=shiftMonth(end,-11);if(start<cap)start=cap;
  const keys=[];for(let k=start;k<=end&&keys.length<12;k=shiftMonth(k,1))keys.push(k);
  const buckets=new Map(keys.map(month=>[month,{month,income:0,expense:0,piece:0,by:{}}]));
  for(const r of rows){
   if(r.voided_at)continue;const b=buckets.get(String(r.entry_date).slice(0,7));if(!b)continue;
   const field=r.kind==='income'?'income':r.kind==='expense'?'expense':null;if(!field)continue;const cents=Number(r.cents)||0;
   b[field]+=cents;if(field==='expense'&&r.category==='printing')b.piece+=cents;
   const key=r.participant_key||'family',slot=b.by[key]??={income:0,expense:0,piece:0};b.by[key]=slot;slot[field]+=cents;if(field==='expense'&&r.category==='printing')slot.piece+=cents;
  }
  return keys.map(k=>buckets.get(k));
 }
 async function assignParticipant(fid,entryId,key){
  let participantId=null,userId=null;
  if(key!=='family'){
   const match=typeof key==='string'&&key.match(/^([up]):(\d+)$/);if(!match)fail('Participante inválido.');
   const target=await one('SELECT id FROM '+(match[1]==='p'?'participants':'users')+' WHERE id=? AND family_id=?',Number(match[2]),fid);need(Boolean(target));if(match[1]==='p')participantId=target.id;else userId=target.id;
  }
  await run('INSERT INTO cash_attributions(entry_id,participant_id,user_id) VALUES(?,?,?) ON CONFLICT(entry_id) DO UPDATE SET participant_id=excluded.participant_id, user_id=excluded.user_id',entryId,participantId,userId);
 }
 async function manualEntry(u,id,{allowVoided=false}={}){
  const e=await one('SELECT * FROM cash_entries WHERE id=?',id);if(!e)fail('Lançamento não encontrado.',404);
  if(!u.family_id||u.family_id!==e.family_id)need(false);
  if(e.scope!=='family'||e.source_key)fail('Lançamentos gerados pelo clube (pagamento da participação, recebimento do Asaas ou cobrança de impressão) não podem ser editados nem excluídos aqui. Se precisar corrigir, fale com o financeiro.',403);
  need(u.role==='guardian'||u.role==='admin'||(u.role==='learner'&&e.created_by===u.id));
  if(e.voided_at&&!allowVoided)fail('Este lançamento foi estornado e não pode mais ser editado.',400);
  return e;
 }
 function presentFinanceEntry(u,scope,e){
  const manual=e.scope==='family'&&!e.source_key,editor=u.role==='guardian'||(u.role==='admin'&&Boolean(u.family_id)),mine=u.role==='learner'&&e.created_by===u.id;
  const touch=scope==='family'&&manual&&(editor||mine);
  const canVoid=!e.voided_at&&e.payment_gateway!=='asaas'&&(scope==='club'||(e.scope==='family'&&(u.role==='guardian'||e.created_by===u.id)));
  let lockReason='';
  if(scope==='family'&&!manual&&!e.voided_at){
   const key=String(e.source_key||'');
   lockReason=e.payment_gateway==='asaas'?'Recebido pelo Asaas. O estorno é feito no painel do Asaas e o financeiro daqui atualiza sozinho.':key.startsWith('project:')||e.category==='printing'?'Cobrança de impressão feita pelo clube. Para corrigir, fale com o financeiro.':key.startsWith('payment:')||e.category==='membership'?'Pagamento ao clube. Este valor não pode ser editado nem excluído aqui.':'Lançamento gerado pelo clube. Ele fica só para consulta.';
  }
  return {...e,canVoid,canEdit:touch&&!e.voided_at,canDelete:touch,lockReason};
 }
 async function addEntry({scope='club',familyId=null,kind,category,description,cents,entryDate=localDate(),sourceKey=null,createdBy=null,key=null}){
  return Number((await run('INSERT INTO cash_entries(scope,family_id,kind,category,description,cents,entry_date,source_key,created_by,created,request_key) VALUES(?,?,?,?,?,?,?,?,?,?,?)',scope,familyId,kind,category,description,cents,entryDate,sourceKey,createdBy,now(),key)).lastInsertRowid);
 }
 function installmentCount(v){if(v===undefined||v===null||v==='')return 1;const n=typeof v==='string'&&/^\d+$/.test(v)?Number(v):v;return integer(n,'Parcelas',1,24);}
 async function stockBundle(e){
  const tagged=/^installment:stock:(\d+):(\d+)$/.exec(e.source_key||''),anchor=tagged?Number(tagged[1]):e.id;
  const lot=await one('SELECT * FROM stock_lots WHERE entry_id=?',anchor);if(!lot)return null;
  const entries=await all("SELECT * FROM cash_entries WHERE id=? OR source_key LIKE ? ORDER BY entry_date,id",lot.entry_id,'installment:stock:'+lot.entry_id+':%');
  return {lot,entries};
 }
 async function backfill(){
  // Preserve old received amounts, with the original registration date.
  await run("INSERT INTO cash_entries(scope,family_id,kind,category,description,cents,entry_date,source_key,created) SELECT 'club',p.family_id,'income','membership',p.description,p.cents,SUBSTR(p.created,1,10),'payment:' || p.id,p.created FROM payments p WHERE NOT EXISTS(SELECT 1 FROM cash_entries c WHERE c.source_key='payment:' || p.id)");
  await run("INSERT INTO cash_entries(scope,family_id,kind,category,description,cents,entry_date,source_key,created) SELECT 'club',p.family_id,'income','printing',p.name,p.charge,SUBSTR(p.updated,1,10),'project:' || p.id,p.updated FROM projects p WHERE p.paid=1 AND NOT EXISTS(SELECT 1 FROM cash_entries c WHERE c.source_key='project:' || p.id)");
 }
 async function recordProject(p,u){
  need(canFinance(u));if(Number(p.exempt))fail('Pedido isento / bonificado não entra no caixa.',409);if(await one("SELECT id FROM billing_contracts WHERE project_id=? AND status IN ('creating','pending','needs_review')",p.id))fail('Este projeto tem cobrança em andamento. Use a tela Cobranças para confirmar ou cancelar.',409);if(p.paid)fail('O pagamento deste projeto já foi registrado.',409);
  const got=Number((await one("SELECT COALESCE(SUM(cents),0) n FROM cash_entries WHERE voided_at IS NULL AND (source_key=? OR source_key LIKE ?)",'project:'+p.id,'project:'+p.id+':part:%')).n),taken=await one('SELECT id FROM cash_entries WHERE source_key=?','project:'+p.id);if(got>=p.charge)fail('O pagamento deste projeto já foi registrado.',409);
  await addEntry({familyId:p.family_id,kind:'income',category:'printing',description:'Impressão: '+p.name,cents:p.charge-got,sourceKey:'project:'+p.id+(taken?':part:manual-'+Date.now():''),createdBy:u.id});
  await audit(u,'finance.project.received',p.id);
 }
 async function getBenefits(fid){
  const b=await quota.balance(fid);
  const rows=await all('SELECT b.*,t.expires_on,t.redeemed_at,u.name granted_by FROM benefits b LEFT JOIN benefit_terms t ON t.code=b.code JOIN users u ON u.id=b.created_by WHERE b.family_id=? ORDER BY b.created DESC,b.code',fid);
  return rows.map(r=>{const gift=b.gifts.find(g=>g.code===r.code),expiresOn=expiry(r);return {...r,expiresOn,remaining:gift?.remaining??(r.used?0:r.value),usedMinutes:gift?.usedMinutes??0,heldMinutes:gift?.heldMinutes??0,status:r.kind==='discount'&&r.used?'used':r.kind==='hours'&&gift?.remaining===0?'exhausted':expiresOn<localDate()?'expired':'available'};});
 }
 async function preview(fid,b){
  if(b.waiver===true&&b.coupon)fail('Escolha cupom ou isenção total.');
  const f=await family(fid),gross=integer(b.gross,'Valor original',1,10000000);let discount=0,coupon=null;
  if(b.coupon){coupon=await one("SELECT b.*,t.expires_on FROM benefits b LEFT JOIN benefit_terms t ON t.code=b.code WHERE b.code=? AND b.family_id=? AND b.kind='discount' AND b.used=0",str(b.coupon,'Cupom',40).toUpperCase(),f.id);if(!coupon||expiry(coupon)<localDate())fail('Cupom inválido, utilizado, expirado ou de outra família.');discount=Math.min(gross,coupon.value);}
  if(!gross&&!b.waiver)fail('Informe o valor original.');
  if(b.waiver===true){str(b.reason,'Motivo da isenção',150);discount=gross;}
  return {gross,discount,total:Math.max(0,gross-discount),coupon:coupon?.code||null};
 }
 async function publicRoute(req,res,path,method){
  if(path==='/api/staff-invite'&&method==='GET'){
   const token=new URL(req.url,'http://localhost').searchParams.get('token')||'',i=await one('SELECT email,access_role,expires FROM staff_invites WHERE token=? AND expires>?',hash(token),Date.now());
   if(!i)fail('Convite de equipe inválido ou expirado.',410);json(res,i);return true;
  }
  if(path==='/api/staff-register'&&method==='POST'){
   const b=await body(req),email=creds(b),i=await one('SELECT * FROM staff_invites WHERE token=? AND expires>?',hash(str(b.token,'Convite',150)),Date.now());
   if(!i||i.email!==email)fail('Convite inválido para este e-mail.');
   if(await one('SELECT id FROM users WHERE email=?',email))fail('Este e-mail já está cadastrado. O administrador pode atribuir a função em Equipe e acessos.');
   const id=Number((await run('INSERT INTO users(email,name,password,role) VALUES(?,?,?,?)',email,str(b.name,'Nome',80),await password(b.password),'staff')).lastInsertRowid);
   await run('INSERT INTO team_members(user_id,granted_by,created) VALUES(?,?,?)',id,i.created_by,now());
   await run('INSERT INTO team_permissions(user_id,access_role) VALUES(?,?)',id,i.access_role);
   await run('DELETE FROM staff_invites WHERE token=?',i.token);await audit({id:i.created_by},'team.invite.accept',id);await login(res,id,req);json(res,{ok:true});return true;
  }
  return false;
 }
 async function route(req,res,path,method,u){
  if(path==='/api/team'&&method==='GET'){
   need(isAdmin(u));const d=await db.snapshot({members:{sql:"SELECT u.id,u.name,u.email,u.role,u.family_id,t.created,COALESCE(p.access_role,'operator') access_role FROM users u LEFT JOIN team_members t ON t.user_id=u.id LEFT JOIN team_permissions p ON p.user_id=u.id WHERE u.role='admin' OR t.user_id IS NOT NULL"},invites:{sql:'SELECT token,email,access_role,expires FROM staff_invites ORDER BY created DESC'},audit:{sql:'SELECT a.*,u.name FROM audit_log a JOIN users u ON u.id=a.user_id ORDER BY a.id DESC LIMIT 100'}});json(res,{members:d.members,invites:d.invites,audit:d.audit});return true;
  }
  if(path==='/api/staff-invites'&&method==='POST'){
   need(isAdmin(u));const b=await body(req),email=str(b.email,'E-mail',150).toLowerCase();if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))fail('E-mail inválido.');
   if(await one('SELECT id FROM users WHERE email=?',email))fail('Este usuário já existe. Altere sua função em Equipe e acessos.');
   const token=randomBytes(24).toString('hex'),expires=Date.now()+7*86400000;
   await run('INSERT INTO staff_invites(token,email,access_role,expires,created_by,created) VALUES(?,?,?,?,?,?)',hash(token),email,accessRole(b.accessRole),expires,u.id,now());await audit(u,'team.invite.create',email);json(res,{token,expires});return true;
  }
  if(path==='/api/staff-invites/revoke'&&method==='POST'){need(isAdmin(u));const b=await body(req);await run('DELETE FROM staff_invites WHERE token=?',str(b.id,'Convite',100));await audit(u,'team.invite.revoke',b.id);json(res,{ok:true});return true;}
  const team=path.match(/^\/api\/team\/(\d+)$/);
  if(team&&method==='POST'){
   need(isAdmin(u));const id=Number(team[1]),m=await one('SELECT * FROM users WHERE id=?',id),b=await body(req);
   if(!m||m.role==='admin')fail('O administrador inicial não pode ser alterado.');if(m.id===u.id)fail('Peça a outro administrador para alterar seu acesso.');
   if(m.role==='learner')fail('Acesso administrativo exige conta de adulto.');
   if(typeof b.enabled!=='boolean')fail('Informe a alteração de acesso.');
   if(b.enabled){const role=accessRole(b.accessRole??'operator');await run('INSERT INTO team_members(user_id,granted_by,created) VALUES(?,?,?) ON CONFLICT(user_id) DO NOTHING',id,u.id,now());await run('INSERT INTO team_permissions(user_id,access_role) VALUES(?,?) ON CONFLICT(user_id) DO UPDATE SET access_role=excluded.access_role',id,role);}
   else {await run('DELETE FROM team_permissions WHERE user_id=?',id);await run('DELETE FROM team_members WHERE user_id=?',id);}
   await run('DELETE FROM sessions WHERE user_id=?',id);await audit(u,b.enabled?'team.grant':'team.revoke',id);if(b.enabled)await audit(u,'team.role.'+(b.accessRole??'operator'),id);json(res,{ok:true});return true;
  }
  if(path==='/api/benefits'&&method==='GET'){
   const fid=Number(new URL(req.url,'http://localhost').searchParams.get('familyId')||u.family_id);need(isTeam(u)||(u.role==='guardian'&&fid===u.family_id));await family(fid);json(res,{benefits:await getBenefits(fid)});return true;
  }
  if(path==='/api/benefits'&&method==='POST'){
   need(canFinance(u));const b=await body(req);
   if(!['hours','discount'].includes(b.kind))fail('Benefício inválido.');
   // Horas podem ir para várias famílias de uma vez (familyIds); cupom é sempre de uma família só.
   const ids=Array.isArray(b.familyIds)?[...new Set(b.familyIds.map(Number))]:[b.familyId];
   if(Array.isArray(b.familyIds)&&b.kind!=='hours')fail('Cupom é exclusivo de uma família.');
   if(!ids.length||ids.length>100)fail('Escolha de 1 a 100 famílias.');
   const families=[];for(const id of ids)families.push(await family(id));
   const value=integer(b.value,'Valor',1,b.kind==='hours'?60000:10000000),reason=str(b.reason,'Motivo',150);
   const expiresOn=date(b.expiresOn||monthEnd(),'Validade');if(expiresOn<localDate())fail('A validade não pode estar no passado.');
   const codes=[];
   for(const f of families){
    const code=b.kind==='hours'?randomBytes(12).toString('hex'):str(b.code,'Cupom',40).toUpperCase();
    if(!/^[A-Z0-9_-]+$/i.test(code))fail('Use letras, números, hífen ou sublinhado no cupom.');
    if(await one('SELECT code FROM benefits WHERE code=?',code))fail('Este código já existe.');
    await run('INSERT INTO benefits(code,family_id,kind,value,period,reason,created_by,created) VALUES(?,?,?,?,?,?,?,?)',code,f.id,b.kind,value,period(),reason,u.id,now());await run('INSERT INTO benefit_terms(code,expires_on) VALUES(?,?)',code,expiresOn);
    await audit(u,'benefit.'+b.kind,code);codes.push(code);
   }
   // O aviso alegre no WhatsApp só sai para horas, e pode ser desligado pela equipe.
   if(b.kind==='hours'&&b.notify!==false)for(const f of families)await onHours({family:f,minutes:value,expiresOn,user:u});
   json(res,{ok:true,code:codes[0],count:codes.length});return true;
  }
  if(path==='/api/payments/preview'&&method==='POST'){need(canFinance(u));const b=await body(req);json(res,await preview(b.familyId,b));return true;}
  if(path==='/api/payments'&&method==='POST'){
   need(canFinance(u));const b=await body(req),f=await family(b.familyId);let description=str(b.description,'Descrição',150),cents=integer(b.cents,'Valor recebido',0,10000000),q=null;
   const key=b.requestKey?requestKey(b):null;if(key&&await one('SELECT id FROM cash_entries WHERE request_key=?',key)){json(res,{ok:true,duplicate:true});return true;}
   if(b.gross!==undefined&&(b.coupon||b.waiver===true)){q=await preview(f.id,b);if(cents!==q.total)fail('O valor recebido diverge do resumo. Confira o desconto.');}
   else if(b.coupon||b.waiver===true)fail('Informe o valor original.');
   else if(!cents)fail('Para isenção total, informe o valor original e o motivo.');
   if(q?.coupon){description+=` · Cupom ${q.coupon}: R$ ${(q.discount/100).toFixed(2)}`;await run('UPDATE benefits SET used=1 WHERE code=?',q.coupon);await run('UPDATE benefit_terms SET redeemed_at=? WHERE code=?',now(),q.coupon);}
   if(b.waiver===true)description+=' · Isenção: '+str(b.reason,'Motivo',150);
   const entryDate=date(b.entryDate||localDate());if(entryDate>localDate())fail('Registre apenas recebimentos já realizados.');
   const id=Number((await run('INSERT INTO payments(family_id,description,cents,created) VALUES(?,?,?,?)',f.id,description,cents,now())).lastInsertRowid);
   const entryId=await addEntry({familyId:f.id,kind:'income',category:'membership',description,cents,entryDate,sourceKey:'payment:'+id,createdBy:u.id,key});
   // A mensalidade recebida vira créditos da família (valor efetivamente recebido).
   if(cents>0)await addCredit(db,{familyId:f.id,kind:'membership',cents,description:'Mensalidade registrada pela equipe',sourceKey:'payment:'+id,createdBy:u.id});
   await audit(u,'finance.payment.received',entryId);json(res,{ok:true,id});return true;
  }
  if(path==='/api/finance'&&method==='GET'){
   const url=new URL(req.url,'http://localhost'),scope=url.searchParams.get('scope')||(canFinance(u)?'club':'family');if(!['club','family'].includes(scope))fail('Área financeira inválida.');
   const fid=scope==='family'?ownFamily(u):null;if(scope==='club')need(canFinance(u));
   const from=date(url.searchParams.get('from')||period()+'-01'),to=date(url.searchParams.get('to')||monthEnd());if(from>to)fail('A data inicial deve anteceder a final.');
   let rows,people=[];
   if(scope==='club')rows=await all("SELECT c.*,f.name family_name,u.name author,r.gateway payment_gateway FROM cash_entries c LEFT JOIN families f ON f.id=c.family_id LEFT JOIN users u ON u.id=c.created_by LEFT JOIN billing_receipts r ON r.entry_id=c.id WHERE c.scope='club' ORDER BY c.entry_date DESC,c.id DESC");
   else ({rows,people}=await db.snapshot({people:{sql:"SELECT 'u:' || id key,name,role FROM users WHERE family_id=? UNION ALL SELECT 'p:' || id key,name,'participant' role FROM participants WHERE family_id=?",params:[fid,fid]},rows:{sql:"SELECT c.id,c.scope,c.family_id,c.created_by,CASE WHEN c.scope='club' THEN 'expense' ELSE c.kind END kind,c.category,c.description,c.cents,c.entry_date,c.source_key,c.created,c.voided_at,c.void_reason,CASE WHEN c.scope='club' OR (a.entry_id IS NOT NULL AND a.participant_id IS NULL AND a.user_id IS NULL) THEN 'family' ELSE COALESCE('p:' || a.participant_id,'u:' || a.user_id,'u:' || c.created_by,'family') END participant_key,CASE WHEN c.scope='club' OR (a.entry_id IS NOT NULL AND a.participant_id IS NULL AND a.user_id IS NULL) THEN 'Família' ELSE COALESCE(p.name,person.name,author.name,'Família') END participant_name,(SELECT gateway FROM billing_receipts WHERE entry_id=c.id ORDER BY created DESC LIMIT 1) payment_gateway FROM cash_entries c LEFT JOIN cash_attributions a ON a.entry_id=c.id LEFT JOIN participants p ON p.id=a.participant_id LEFT JOIN users person ON person.id=a.user_id LEFT JOIN users author ON author.id=c.created_by WHERE c.family_id=? AND (c.scope='family' OR (c.scope='club' AND c.kind='income')) ORDER BY c.entry_date DESC,c.id DESC",params:[fid]}}));
   const within=rows.filter(r=>r.entry_date>=from&&r.entry_date<=to),live=within.filter(r=>!r.voided_at),sum=kind=>live.filter(r=>r.kind===kind).reduce((n,r)=>n+r.cents,0);
   const income=sum('income'),expenses=sum('expense'),investments=sum('investment'),opening=rows.filter(r=>!r.voided_at&&r.entry_date<from).reduce((n,r)=>n+(r.kind==='expense'?-r.cents:r.cents),0);
   const pieceCost=scope==='family'?live.filter(r=>r.category==='printing').reduce((n,r)=>n+Number(r.cents),0):0;
   const totals={income,expenses,investments,result:income-expenses,opening,closing:opening+income+investments-expenses,...(scope==='family'?{pieceCost}:{})};
   json(res,{scope,from,to,entries:within.map(e=>presentFinanceEntry(u,scope,e)),people,actorKey:'u:'+u.id,guardian:u.role==='guardian'||(u.role==='admin'&&Boolean(u.family_id)),totals,...(scope==='family'?{series:financeSeries(rows,from,to)}:{}),canEdit:true});return true;
  }
  if(path==='/api/finance/entries'&&method==='POST'){
   const b=await body(req),scope=b.scope;if(!['club','family'].includes(scope))fail('Área financeira inválida.');
   const fid=scope==='family'?ownFamily(u):null;if(scope==='club')need(canFinance(u));
   const key=requestKey(b);if(await one('SELECT id FROM cash_entries WHERE request_key=?',key)){json(res,{ok:true,duplicate:true});return true;}
   const kinds=scope==='club'?['income','expense','investment']:['income','expense'];if(!kinds.includes(b.kind))fail('Tipo inválido.');
   const categories=scope==='club'?{income:['other_income'],expense:['equipment','maintenance','rent','energy','services','other_expense'],investment:['capital']}:{income:['sales','allowance','gift','other_income'],expense:['supplies','shipping','purchase','other_expense']};
   if(!categories[b.kind].includes(b.category))fail('Categoria inválida. Pagamentos de participantes são registrados na família ou no projeto.');
   const entryDate=date(b.entryDate);if(entryDate>localDate())fail('Registre somente movimentações realizadas.');
   const id=await addEntry({scope,familyId:fid,kind:b.kind,category:b.category,description:str(b.description,'Descrição',200),cents:integer(b.cents,'Valor',1,100000000),entryDate,createdBy:u.id,key});if(scope==='family')await assignParticipant(fid,id,u.role==='learner'?'u:'+u.id:(b.participantKey||'u:'+u.id));
   await audit(u,'finance.entry.create',id);json(res,{id});return true;
  }
  const editEntry=path.match(/^\/api\/finance\/entries\/(\d+)$/);
  if(editEntry&&method==='POST'){
   const e=await manualEntry(u,Number(editEntry[1])),b=await body(req);
   if(!familyKinds[b.kind]?.includes(b.category))fail('Categoria inválida.');
   const entryDate=date(b.entryDate);if(entryDate>localDate())fail('Registre somente movimentações realizadas.');
   if(u.role==='learner'&&b.participantKey!==undefined&&b.participantKey!=='u:'+u.id)fail('O participante do seu lançamento é você. O responsável pode classificar para outra pessoa.',403);
   await run('UPDATE cash_entries SET kind=?,category=?,description=?,cents=?,entry_date=? WHERE id=?',b.kind,b.category,str(b.description,'Descrição',200),integer(b.cents,'Valor',1,100000000),entryDate,e.id);
   if(u.role!=='learner'&&b.participantKey!==undefined)await assignParticipant(e.family_id,e.id,b.participantKey||'family');
   await audit(u,'finance.entry.update',e.id);json(res,{ok:true});return true;
  }
  const deleteEntry=path.match(/^\/api\/finance\/entries\/(\d+)\/delete$/);
  if(deleteEntry&&method==='POST'){
   const e=await manualEntry(u,Number(deleteEntry[1]),{allowVoided:true}),b=await body(req);
   if(b.confirm!==true)fail('Confirme a exclusão do lançamento.');
   await run('DELETE FROM cash_attributions WHERE entry_id=?',e.id);
   await run('DELETE FROM cash_entries WHERE id=?',e.id);
   await audit(u,'finance.entry.delete',[e.id,e.entry_date,e.cents,String(e.description).replace(/[\r\n]/g,' ').slice(0,120)].join(' · '));
   json(res,{ok:true});return true;
  }
  const voidEntry=path.match(/^\/api\/finance\/entries\/(\d+)\/void$/);
  if(voidEntry&&method==='POST'){
   const e=await one('SELECT * FROM cash_entries WHERE id=?',Number(voidEntry[1]));if(!e)fail('Lançamento não encontrado.',404);
   if(e.scope==='club')need(canFinance(u));else need(u.family_id===e.family_id&&(u.role==='guardian'||u.role==='admin'||(u.role==='learner'&&e.created_by===u.id)));
   const bundle=await stockBundle(e),pending=(bundle?bundle.entries:[e]).filter(r=>!r.voided_at);
   if(!pending.length)fail('Este lançamento já foi estornado.');
   const receipt=await one('SELECT * FROM billing_receipts WHERE entry_id=?',e.id);if(receipt?.gateway==='asaas')fail('Estorne o pagamento no painel do Asaas. O webhook atualizará o financeiro e a vigência.',409);
   if(bundle?.lot&&await one('SELECT id FROM stock_uses WHERE lot_id=?',bundle.lot.id))fail('Este filamento já teve baixa. Registre um ajuste financeiro separado para preservar o estoque.');
   const b=await body(req),reason=str(b.reason,'Motivo do estorno',200),stamp=now();
   for(const row of pending)await run('UPDATE cash_entries SET voided_at=?,void_reason=? WHERE id=?',stamp,reason,row.id);
   if(!bundle&&e.source_key?.startsWith('project:')){await run('UPDATE projects SET paid=0 WHERE id=?',parseInt(e.source_key.slice(8),10));await run('UPDATE cash_entries SET source_key=? WHERE id=?',e.source_key+':void:'+e.id,e.id);}
   if(receipt){await run("UPDATE billing_receipts SET status='refunded',updated=? WHERE entry_id=?",now(),e.id);const paid=await one("SELECT MAX(entitlement_end) ending FROM billing_receipts WHERE contract_id=? AND status='paid'",receipt.contract_id);await run("UPDATE billing_contracts SET status=CASE WHEN status='cancelled' THEN status ELSE ? END,current_period_end=?,updated=? WHERE id=?",paid?.ending?'active':'refunded',paid?.ending||null,now(),receipt.contract_id);}
   await audit(u,'finance.entry.void',e.id);json(res,{ok:true});return true;
  }
  if(path==='/api/stock'&&method==='GET'){
   need(canFinance(u)||canOperate(u));const {lots,uses}=await db.snapshot({uses:{sql:'SELECT x.*,u.name author FROM stock_uses x JOIN users u ON u.id=x.created_by ORDER BY x.id DESC LIMIT 100'},lots:{sql:"SELECT s.*,c.entry_date,COALESCE((SELECT SUM(grams) FROM stock_uses x WHERE x.lot_id=s.id),0) used_grams,CASE WHEN c.source_key LIKE 'installment:stock:%' THEN (SELECT COUNT(*) FROM cash_entries i WHERE i.voided_at IS NULL AND i.source_key LIKE 'installment:stock:' || s.entry_id || ':%') ELSE 1 END installments FROM stock_lots s JOIN cash_entries c ON c.id=s.entry_id WHERE c.voided_at IS NULL ORDER BY c.entry_date,s.id"}});
   const visible=lots.map(l=>{const remaining=l.grams-Number(l.used_grams),cost=Number(l.cost_cents),{cost_cents,cents,...rest}=l;return {...rest,installments:Number(l.installments)||1,remaining,...(canFinance(u)?{cents:cost,costPerKg:Math.round(cost*1000/l.grams),remainingValue:Math.round(cost*remaining/l.grams)}:{})};});
   json(res,{lots:visible,uses,canBuy:canFinance(u),totals:{grams:visible.reduce((n,l)=>n+l.remaining,0),...(canFinance(u)?{value:visible.reduce((n,l)=>n+l.remainingValue,0)}:{})}});return true;
  }
  if(path==='/api/stock/purchases'&&method==='POST'){
   need(canFinance(u));const b=await body(req),key=requestKey(b);if(await one('SELECT id FROM cash_entries WHERE request_key=?',key)){json(res,{ok:true,duplicate:true});return true;}
   const material=str(b.material,'Material',60),color=str(b.color,'Cor',60),grams=integer(b.grams,'Peso em gramas',1,1000000),supplier=b.supplier?str(b.supplier,'Fornecedor',100):'',n=installmentCount(b.installments),entryDate=date(b.entryDate,'Data');
   if(n===1&&entryDate>localDate())fail('Informe uma compra já realizada.');
   const cents=integer(b.cents,'Valor pago',0,100000000),parts=splitCents(cents,n),base=`Filamento ${material} · ${color} · ${grams} g${supplier?' · '+supplier:''}`,ids=[];
   for(let k=1;k<=n;k++)ids.push(await addEntry({kind:'expense',category:'filament',description:n>1?`${base} (parcela ${k}/${n})`:base,cents:parts[k-1],entryDate:addMonths(entryDate,k-1),createdBy:u.id,key:k===1?key:null}));
   if(n>1)for(let k=1;k<=n;k++)await run('UPDATE cash_entries SET source_key=? WHERE id=?',installmentSourceKey(ids[0],k),ids[k-1]);
   const id=Number((await run('INSERT INTO stock_lots(entry_id,material,color,supplier,grams,cost_cents) VALUES(?,?,?,?,?,?)',ids[0],material,color,supplier,grams,cents)).lastInsertRowid);await audit(u,'stock.purchase',id);json(res,{id,entryId:ids[0],installments:n,entryIds:ids});return true;
  }
  if(path==='/api/stock/use'&&method==='POST'){
   need(canFinance(u)||canOperate(u));const b=await body(req),key=requestKey(b);if(await one('SELECT id FROM stock_uses WHERE request_key=?',key)){json(res,{ok:true,duplicate:true});return true;}
   const lot=await one('SELECT s.*,c.voided_at FROM stock_lots s JOIN cash_entries c ON c.id=s.entry_id WHERE s.id=?',integer(b.lotId,'Lote',1,2147483647));if(!lot||lot.voided_at)fail('Lote indisponível.');const grams=integer(b.grams,'Gramas consumidos',1,1000000),used=Number((await one('SELECT COALESCE(SUM(grams),0) n FROM stock_uses WHERE lot_id=?',lot.id)).n);if(grams>lot.grams-used)fail('A baixa excede o saldo deste lote.');
   const id=Number((await run('INSERT INTO stock_uses(lot_id,grams,reason,created_by,created,request_key) VALUES(?,?,?,?,?,?)',lot.id,grams,str(b.reason,'Motivo ou projeto',200),u.id,now(),key)).lastInsertRowid);await audit(u,'stock.use',id);json(res,{id});return true;
  }
  return false;
 }
 return {route,publicRoute,backfill,recordProject,getBenefits};
}
