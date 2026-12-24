import {randomUUID} from 'node:crypto';
import {isTeam,isAdmin,canOperate} from './permissions.mjs';
import {period,allocation,pricedQuote,chargeWithBonus,quoteCostParts,extraItemsCost,extraItemsText,chargeHistory} from './domain.mjs';
import {analyzePrintFile} from './slicer.mjs';
import {outstandingInstallments} from './payments/billing.mjs';
import {whatsappNumber} from './messaging/evolution.mjs';

// Printer calendar. Every approved order holds one time slot; members book their own slot and the team validates it.
// Times are stored in UTC. The club works in America/Sao_Paulo, which has had a fixed -03:00 offset since 2019.
const OFFSET=-180,MIN=60000;
export const scheduleDefaults={open:'08:00',close:'18:00',days:[1,2,3,4,5],buffer:15,lead:60,horizon:30,maxMinutes:2880,maxActive:3,lowStockGrams:200,minCharge:500,chargeWhen:'approval',teamWhatsapp:[],pickupDays:3,pickupPlace:'Emersol, em Itumbiara'};
const hm=s=>{const [h,m]=s.split(':').map(Number);return h*60+m;};
const local=d=>new Date(new Date(d).getTime()+OFFSET*MIN);
export const fromLocal=(day,minutes=0)=>new Date(Date.parse(day+'T00:00:00Z')+(minutes-OFFSET)*MIN);
export const localDay=d=>local(d).toISOString().slice(0,10);
export function isOpen(cfg,date){const l=local(date),m=l.getUTCHours()*60+l.getUTCMinutes();return cfg.days.includes(l.getUTCDay())&&m>=hm(cfg.open)&&m<=hm(cfg.close);}
// First moment at or after `date` when someone is at the club to start a print.
export function nextOpen(cfg,date){
 let t=new Date(date);
 for(let i=0;i<15;i++){
  if(isOpen(cfg,t))return t;
  const l=local(t),m=l.getUTCHours()*60+l.getUTCMinutes(),day=l.toISOString().slice(0,10);
  t=cfg.days.includes(l.getUTCDay())&&m<hm(cfg.open)?fromLocal(day,hm(cfg.open)):fromLocal(day,1440+hm(cfg.open));
 }
 return null;
}
// Intervals are {start,end} in milliseconds. Two prints need `buffer` minutes between them to clear the plate.
export function conflict(intervals,start,end,buffer=0){const gap=buffer*MIN;return intervals.find(i=>start<i.end+gap&&end+gap>i.start)||null;}
export function nextFree(cfg,intervals,from,minutes){
 let t=nextOpen(cfg,new Date(Math.ceil(new Date(from).getTime()/(5*MIN))*5*MIN));
 for(let i=0;i<500&&t;i++){const hit=conflict(intervals,t.getTime(),t.getTime()+minutes*MIN,cfg.buffer);if(!hit)return t;t=nextOpen(cfg,new Date(Math.ceil((hit.end+cfg.buffer*MIN)/(5*MIN))*5*MIN));}
 return null;
}
// The earliest free start, then the first free start of each following day.
export function suggestions(cfg,intervals,from,minutes,count=6){
 const out=[],limit=new Date(from).getTime()+cfg.horizon*1440*MIN;let cursor=new Date(from);
 while(out.length<count){const t=nextFree(cfg,intervals,cursor,minutes);if(!t||t.getTime()>limit)break;out.push(t);cursor=fromLocal(localDay(t),1440);}
 return out;
}
// Keeps the order of the queue and pushes later any slot that now collides with a fixed one. Returns only what moved.
export function reflow(cfg,fixed,queued){
 const placed=[...fixed],moved=[];
 for(const s of [...queued].sort((a,b)=>a.start-b.start)){
  let start=s.start;const length=s.end-s.start;
  if(conflict(placed,start,start+length,cfg.buffer)){const t=nextFree(cfg,placed,new Date(start),length/MIN);if(t)start=t.getTime();}
  placed.push({start,end:start+length});if(start!==s.start)moved.push({id:s.id,start,end:start+length,from:s.start});
 }
 return moved;
}
// Matches the file the printer started to a validated order: by name first (the order's name or its files),
// then by time (a single order whose slot is near now). Returns null when it is not clear.
const words=v=>new Set(String(v||'').normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase().replace(/\.(gcode|3mf|stl)\b/g,' ').replace(/[^a-z0-9]+/g,' ').split(' ').filter(w=>w.length>=3&&!['plate','placa','gcode','para','com','the'].includes(w)));
export function matchJob(job,orders,files=[],now=new Date()){
 const target=words(job);
 if(target.size){
  const score=o=>Math.max(0,...[o.name,...files.filter(f=>f.project_id===o.id).map(f=>f.name)].map(n=>{const w=words(n);if(!w.size)return 0;let hit=0;for(const x of w)if(target.has(x))hit++;return hit/Math.min(w.size,target.size);}));
  const ranked=orders.map(o=>({o,v:score(o)})).sort((a,b)=>b.v-a.v);
  if(ranked[0]?.v>=0.6&&(ranked.length===1||ranked[1].v<ranked[0].v))return ranked[0].o;
 }
 const t=new Date(now).getTime(),near=orders.filter(o=>{const s=Date.parse(o.starts_at);return s-3*3600000<=t&&t<=s+60*60000;});
 return near.length===1?near[0]:null;
}
export function cleanSettings(b,fail){
 const time=(v,label)=>{if(typeof v!=='string'||!/^([01]\d|2[0-3]):[0-5]\d$/.test(v))fail(`${label}: use o formato HH:MM.`);return v;},int=(v,label,min,max)=>{if(!Number.isInteger(v)||v<min||v>max)fail(`${label}: valor inválido.`);return v;};
 const open=time(b.open,'Abertura'),close=time(b.close,'Fechamento');if(hm(close)<=hm(open))fail('O fechamento deve ser depois da abertura.');
 if(!Array.isArray(b.days)||!b.days.length||b.days.some(d=>!Number.isInteger(d)||d<0||d>6))fail('Escolha os dias de funcionamento.');
 if(!['approval','finish','validation'].includes(b.chargeWhen))fail('Momento da cobrança inválido.');
 const numbers=(Array.isArray(b.teamWhatsapp)?b.teamWhatsapp:[]).map(n=>{const v=whatsappNumber(n);if(!v)fail('WhatsApp da equipe inválido: use celular com DDD.');return v;});
 if(numbers.length>5)fail('Informe até cinco números da equipe.');
 const place=typeof b.pickupPlace==='string'&&b.pickupPlace.trim()?b.pickupPlace.trim().slice(0,120):scheduleDefaults.pickupPlace;
 return {open,close,days:[...new Set(b.days)].sort(),buffer:int(b.buffer,'Intervalo entre impressões',0,240),lead:int(b.lead,'Antecedência mínima',0,10080),horizon:int(b.horizon,'Dias de agenda aberta',1,180),maxMinutes:int(b.maxMinutes,'Duração máxima',10,10000),maxActive:int(b.maxActive,'Agendamentos por família',1,20),chargeWhen:b.chargeWhen,teamWhatsapp:[...new Set(numbers)],pickupDays:int(b.pickupDays,'Lembrete de retirada',1,30),lowStockGrams:int(b.lowStockGrams??scheduleDefaults.lowStockGrams,'Aviso de estoque baixo',0,100000),minCharge:int(b.minCharge??scheduleDefaults.minCharge,'Valor mínimo para PIX automático',0,100000),pickupPlace:place};
}
const money=n=>new Intl.NumberFormat('pt-BR',{style:'currency',currency:'BRL'}).format(n/100);
const when=d=>{const p=Object.fromEntries(new Intl.DateTimeFormat('pt-BR',{timeZone:'America/Sao_Paulo',weekday:'long',day:'2-digit',month:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).formatToParts(new Date(d)).map(x=>[x.type,x.value]));return `${p.weekday}, ${p.day}/${p.month} às ${p.hour}:${p.minute}`;};
const span=m=>{const h=Math.floor(m/60),r=m%60;return h?(r?`${h} h ${r} min`:`${h} h`):`${r} min`;};
const number=id=>'#'+String(id).padStart(3,'0');

export function createSchedule({db,quota,billing,credits=null,broadcasts,config,fail,str,num,integer,body,json,event,env=process.env,clock=()=>new Date(),requireTerms=async()=>{}}){
 const one=(q,...a)=>db.one(q,...a),all=(q,...a)=>db.all(q,...a),run=(q,...a)=>db.run(q,...a);
 const stamp=()=>clock().toISOString(),origin=env.PUBLIC_ORIGIN||'https://maker3d.emersol.ai';
 let running=false,measured=()=>null;
 const guardianLike=u=>u.role==='guardian'||(u.role==='admin'&&Boolean(u.family_id));
 async function settings(){const row=await one('SELECT value FROM schedule_settings WHERE id=1');let saved={};try{saved=row?JSON.parse(row.value):{};}catch{}const {homeassistant,whatsapp,...rest}=saved;return {...scheduleDefaults,...rest};}
 const slotOf=id=>one('SELECT * FROM print_slots WHERE project_id=?',id);
 async function intervals(exclude=null){
  const from=new Date(clock().getTime()-1440*MIN).toISOString();
  const slots=await all("SELECT s.project_id,s.starts_at,s.ends_at,p.status FROM print_slots s JOIN projects p ON p.id=s.project_id WHERE p.status IN ('approval','queued','printing') AND s.ends_at>?",from),blocks=await all('SELECT id,starts_at,ends_at FROM schedule_blocks WHERE ends_at>?',from);
  // A queued print whose time passed without starting no longer holds the calendar; it is replaced when it starts.
  const live=slots.filter(s=>s.project_id!==exclude&&(s.status==='printing'||Date.parse(s.ends_at)>clock().getTime()));
  return [...live.map(s=>({id:s.project_id,status:s.status,start:Date.parse(s.starts_at),end:Date.parse(s.ends_at)})),...blocks.map(b=>({block:b.id,start:Date.parse(b.starts_at),end:Date.parse(b.ends_at)}))];
 }
 function parseStart(value){const d=new Date(typeof value==='string'?value:NaN);if(!Number.isFinite(d.getTime()))fail('Escolha o dia e a hora do agendamento.');d.setUTCSeconds(0,0);return d;}
 async function checkStart(cfg,start,minutes,{team=false,exclude=null}={}){
  const t=start.getTime(),nowMs=clock().getTime();
  if(!team){
   if(minutes>cfg.maxMinutes)fail(`Cada agendamento pode ter até ${span(cfg.maxMinutes)}. Para impressões maiores, fale com a equipe.`);
   if(t<nowMs+cfg.lead*MIN)fail(`Agende com pelo menos ${span(cfg.lead)} de antecedência.`);
   if(t>nowMs+cfg.horizon*1440*MIN)fail(`A agenda está aberta para os próximos ${cfg.horizon} dias.`);
   if(!isOpen(cfg,start))fail(`A impressão precisa começar com a equipe presente: entre ${cfg.open} e ${cfg.close}, nos dias de funcionamento.`);
  }
  if(conflict(await intervals(exclude),t,t+minutes*MIN,cfg.buffer))fail('Este horário já está ocupado. Escolha um dos horários livres.',409);
 }
 // Filaments are descriptive; the cost keeps the single grams × rate formula used everywhere else.
 function readFilaments(b,cfg){
  if(!Array.isArray(b.filaments)||!b.filaments.length||b.filaments.length>4)fail('Informe de 1 a 4 filamentos.');
  const colors=cfg.materials.filter(m=>m.active).flatMap(m=>m.colors);let grams=0,cost=0;
  const rows=b.filaments.map(f=>{const m=cfg.materials.find(m=>m.active&&m.name===f?.material);if(!m)fail('Escolha um material disponível.');const color=str(f.color,'Cor',80);if(color!=='Quero ajuda'&&!colors.includes(color))fail('Escolha uma cor disponível.');const g=num(f.grams,'Peso do filamento',0.1,10000),rate=Math.round(m.cost*(1+cfg.markup/100));grams+=g;cost+=g*rate;return {material:m.name,color,grams:Math.round(g*10)/10,rate};});
  grams=Math.round(grams*10)/10;
  return {rows,grams,rate:Math.round(cost/grams),material:[...new Set(rows.map(r=>r.material))].join(' + ').slice(0,80),color:rows[0].color};
 }
 const received=async id=>Number((await one("SELECT COALESCE(SUM(cents),0) n FROM cash_entries WHERE voided_at IS NULL AND (source_key=? OR source_key LIKE ?)",'project:'+id,'project:'+id+':part:%')).n);
 async function estimate(u,b,project=null){
  const cfg=await config(),f=readFilaments(b,cfg),minutes=integer(b.minutes,'Tempo de impressão',1,10000),fid=project?.family_id??u.family_id;
  const bal=fid?await quota.balance(fid):{available:0},back=project&&['queued','printing'].includes(project.status)&&project.period===period()?project.included:0;
  const a=allocation(minutes,bal.available+back,cfg.extra),materialCost=Math.round(f.grams*f.rate/1000);
  const wallet=fid&&credits?await credits.balance(fid,{exclude:project?.id??null}):null,total=a.extraCost+materialCost;
  return {minutes,grams:f.grams,included:a.included,extra:a.extra,extraCost:a.extraCost,materialCost,total,available:bal.available+back,extraRate:cfg.extra,credits:wallet?wallet.available:null,creditsAfter:wallet?wallet.available-total:null};
 }
 // Reserves the family's free minutes for a project in 'approval' and puts it in the queue.
 async function reserveNow(p){
  const b=await quota.balance(p.family_id),q=pricedQuote({minutes:p.minutes,grams:p.grams,available:b.available,extraRate:p.extra_rate,materialRate:p.material_rate,bonusMinutes:p.bonus_minutes,bonusCents:p.bonus_cents,extraItems:p.extra_items});
  if(credits)await credits.ensure(p.family_id,q.total,{exclude:p.id});
  await quota.reserve(p.id,p.family_id,q.included);
  await run("UPDATE projects SET status='queued',included=?,period=?,approved_at=?,charge=?,updated=? WHERE id=?",q.included,period(),stamp(),q.total,stamp(),p.id);
  return {included:q.included,total:q.total};
 }
 // New numbers for a project that already holds minutes (queued or printing): the reservation is redone.
 async function requote(p,minutes,grams,rate,material){
  let included=Math.min(p.included,minutes);
  if(p.period===period()){
   await run('DELETE FROM benefit_allocations WHERE project_id=?',p.id);await run('UPDATE projects SET included=0 WHERE id=?',p.id);
   included=Math.min(minutes,(await quota.balance(p.family_id)).available);await quota.reserve(p.id,p.family_id,included);
  }else{let room=included;for(const a of await all('SELECT * FROM benefit_allocations WHERE project_id=? ORDER BY code',p.id)){const m=Math.min(a.minutes,room);room-=m;if(!m)await run('DELETE FROM benefit_allocations WHERE project_id=? AND code=?',p.id,a.code);else if(m!==a.minutes)await run('UPDATE benefit_allocations SET minutes=? WHERE project_id=? AND code=?',m,p.id,a.code);}}
  const charge=chargeWithBonus({extraMinutes:Math.max(0,minutes-included),extraRate:p.extra_rate,materialCost:Math.round(grams*rate/1000),bonusMinutes:p.bonus_minutes,bonusCents:p.bonus_cents,itemsCost:extraItemsCost(p.extra_items)}).total;
  await run('UPDATE projects SET minutes=?,grams=?,material_rate=?,material=?,included=?,charge=?,updated=? WHERE id=?',minutes,grams,rate,material,included,charge,stamp(),p.id);
  return {included,charge};
 }
 async function author(){return Number((await one("SELECT MIN(id) id FROM users WHERE role='admin'"))?.id)||null;}
 const kick=()=>void broadcasts.tick().catch(()=>console.error('Falha no envio de avisos da agenda.'));
 async function tellFamily(familyId,text,by=null){try{const authorId=by??await author();if(!authorId)return;if((await broadcasts.notifyFamily({authorId,familyId,text})).queued)kick();}catch{console.error('Falha ao avisar a família sobre a agenda.');}}
 async function tellTeam(text,by=null){try{const authorId=by??await author();if(!authorId)return;if((await broadcasts.notifyTeam({authorId,text,numbers:(await settings()).teamWhatsapp})).queued)kick();}catch{console.error('Falha ao avisar a equipe sobre a agenda.');}}
 const link=id=>`${origin}/?pedido=${id}`;
 // Says what the amount is made of: machine hours, filament and extra items. The value comes out of the family credits.
 const costLine=p=>{
  const gifted=Number(p.bonus_minutes)>0||Number(p.bonus_cents)>0;
  if(!(p.charge>0))return gifted?'Sem valor a debitar: a equipe bonificou este orçamento.':'Sem valor a debitar dos créditos.';
  const split=quoteCostParts(p),parts=[split.hours>0?`${money(split.hours)} de horas de impressão`:'',split.material>0?`${money(split.material)} de filamento`:'',split.items>0?`${money(split.items)} de itens adicionais`:''].filter(Boolean);
  const detail=p.minutes===undefined||!parts.length?'':` (${parts.join(' + ')}${split.gifted>0?'; horas bonificadas':''})`;
  return `Valor previsto: ${money(p.charge)}${detail}, debitado dos créditos da família quando a peça ficar pronta.${gifted?' Inclui bonificação da equipe.':''}`;
 };
 async function applyReflow(by=null){
  const cfg=await settings(),list=await intervals(),fixed=list.filter(i=>i.block||i.status==='printing'),queued=list.filter(i=>i.id&&i.status!=='printing'),moved=reflow(cfg,fixed,queued);
  for(const m of moved){
   await run('UPDATE print_slots SET starts_at=?,ends_at=?,updated=? WHERE project_id=?',new Date(m.start).toISOString(),new Date(m.end).toISOString(),stamp(),m.id);
   const p=await one('SELECT id,name,family_id FROM projects WHERE id=?',m.id);await event(m.id,`Horário ajustado pela agenda: agora ${when(m.start)}.`);
   if(Math.abs(m.start-m.from)>=10*MIN)await tellFamily(p.family_id,`Olá, {nome}! A agenda da impressora mudou e o pedido ${number(p.id)} "${p.name}" passou para ${when(m.start)}. Se o novo horário não servir, reagende pelo portal: ${link(p.id)}`,by);
  }
  return moved.length;
 }
 // Called when a guardian approves a quote, and for old queued orders: guarantees a valid slot.
 async function ensureSlot(p,u=null){
  const cfg=await settings(),s=await slotOf(p.id),minutes=Math.max(1,p.minutes),nowMs=clock().getTime();
  if(s){
   const start=Date.parse(s.starts_at),end=start+minutes*MIN;
   if(start>nowMs&&!conflict(await intervals(p.id),start,end,cfg.buffer)){if(end!==Date.parse(s.ends_at))await run('UPDATE print_slots SET ends_at=?,updated=? WHERE project_id=?',new Date(end).toISOString(),stamp(),p.id);return {...s,ends_at:new Date(end).toISOString()};}
  }
  const t=nextFree(cfg,await intervals(p.id),new Date(nowMs+(s?cfg.lead:0)*MIN),minutes)||nextOpen(cfg,new Date(nowMs))||new Date(nowMs),starts=t.toISOString(),ends=new Date(t.getTime()+minutes*MIN).toISOString();
  if(s)await run('UPDATE print_slots SET starts_at=?,ends_at=?,updated=? WHERE project_id=?',starts,ends,stamp(),p.id);
  else await run('INSERT INTO print_slots(project_id,starts_at,ends_at,created_by,self_service,filaments,est_minutes,est_grams,validated_by,validated_at,created,updated) VALUES(?,?,?,?,0,?,?,?,?,?,?,?)',p.id,starts,ends,u?.id??null,JSON.stringify(p.material?[{material:p.material,color:p.color,grams:p.grams,rate:p.material_rate}]:[]),minutes,p.grams,null,stamp(),stamp(),stamp());
  return slotOf(p.id);
 }
 async function backfill(){for(const p of await all("SELECT p.* FROM projects p WHERE p.status IN ('queued','printing') AND NOT EXISTS(SELECT 1 FROM print_slots s WHERE s.project_id=p.id) ORDER BY CASE p.status WHEN 'printing' THEN 0 ELSE 1 END,p.approved_at,p.id")){
  if(p.status==='printing'){const start=Date.parse(p.updated)||clock().getTime();await run('INSERT INTO print_slots(project_id,starts_at,ends_at,self_service,est_minutes,est_grams,validated_at,created,updated) VALUES(?,?,?,0,?,?,?,?,?)',p.id,new Date(start).toISOString(),new Date(Math.max(start+p.minutes*MIN,clock().getTime()+10*MIN)).toISOString(),p.minutes,p.grams,stamp(),stamp(),stamp());}
  else await ensureSlot(p);
 }}
 // ---- hooks called by the order routes, inside the request transaction ----
 async function onApproved(p,u){
  const had=await slotOf(p.id),s=await ensureSlot(p,u),moved=had&&had.starts_at!==s.starts_at;
  await event(p.id,`${had?(moved?'Horário anterior indisponível; novo horário':'Horário confirmado'):'Entrou na agenda da impressora'}: ${when(s.starts_at)}.`);
  if(had?.self_service&&!had.validated_at)await tellTeam(`Clube Maker 3D: o responsável aprovou o agendamento ${number(p.id)} "${p.name}" para ${when(s.starts_at)} (${span(p.minutes)}). Falta a validação da equipe: ${link(p.id)}`,u.id);
  return s;
 }
 // Avisa o responsável de que há um orçamento esperando: valor, uso da cota e o link para aprovar.
 async function onQuoted(p,u,q){
  const hours=m=>`${Number((m/60).toFixed(1)).toLocaleString('pt-BR')} h`;
  const listed=extraItemsText(p.extra_items),missing=q.credits!=null&&q.total>0?q.total-q.credits:0;
  await tellFamily(p.family_id,`Olá, {nome}! O orçamento do pedido ${number(p.id)} "${p.name}" está pronto. Tempo estimado: ${span(p.minutes)} (${p.minutes} min, ${p.grams} g de ${p.material}). ${q.hoursLine}. ${costLine({...p,charge:q.total,included:q.included})}${Number(p.custom_rates)?` Valores deste pedido: hora ${money(p.extra_rate)} e filamento ${money(p.material_rate)}/kg.`:''}${listed?` Itens adicionais: ${listed}.`:''} Proposta: ${p.quote_note}\n${missing>0?`Para aprovar, faltam ${money(missing)} em créditos: o pedido custa ${money(q.total)} e a família tem ${money(q.credits)}. Abra o pedido, toque em Conferir e aprovar orçamento e em Adicionar créditos para gerar o PIX. Quando o pagamento cair, volte e aprove: ${link(p.id)}`:`Ao aprovar, ${q.total>0?`o valor fica reservado nos créditos da família${q.credits!=null?` (disponível agora: ${money(Math.max(0,q.credits))})`:''} e`:''} o pedido entra na fila de impressão. Confira e aprove: ${link(p.id)}`}`,u?.id);
 }
 async function beforeStart(p){
  const s=await slotOf(p.id);if(!s)return;
  if(!s.validated_at)fail('Valide o agendamento antes de iniciar a impressão.');
  const first=await one("SELECT s.project_id FROM print_slots s JOIN projects p ON p.id=s.project_id WHERE p.status='queued' AND s.validated_at IS NOT NULL ORDER BY s.starts_at,s.project_id LIMIT 1");
  if(first&&first.project_id!==p.id)fail('Há um agendamento anterior na agenda. Para adiantar este pedido, mude o horário dele antes de iniciar.');
 }
 async function onStarted(p,u){
  const s=await slotOf(p.id);if(!s)return;const start=clock(),end=new Date(start.getTime()+Math.max(1,p.minutes)*MIN);
  await run('UPDATE print_slots SET starts_at=?,ends_at=?,updated=? WHERE project_id=?',start.toISOString(),end.toISOString(),stamp(),p.id);
  await applyReflow(u.id);
  await tellFamily(p.family_id,`Olá, {nome}! A impressão do pedido ${number(p.id)} "${p.name}" começou agora. Previsão de término: ${when(end)}. Acompanhe a impressora pelo portal: ${origin}/?agenda=1`,u.id);
 }
 // Self-service bookings are charged by the real consumption: the member's own estimate is not a quote from the club.
 async function settle(p,minutes,grams){
  const s=await slotOf(p.id);if(!s?.self_service)return null;
  const r=await requote(p,minutes,grams,p.material_rate,p.material);return {used:r.included,charge:r.charge};
 }
 async function onFinished(p,u,options={}){
  const s=await slotOf(p.id);if(!s)return;const cfg=await settings(),done=await one('SELECT * FROM projects WHERE id=?',p.id),got=await received(p.id);
  await run('UPDATE print_slots SET ends_at=?,updated=? WHERE project_id=?',new Date(Math.max(clock().getTime(),Date.parse(s.starts_at)+MIN)).toISOString(),stamp(),p.id);
  if(got>0&&!Number(done.exempt)&&got>=done.charge)await run('UPDATE projects SET paid=1 WHERE id=?',p.id);
  // The stage change itself does not message anyone. WhatsApp goes out only when the team opts in.
  if(options.notify===true){
   const wallet=credits?await credits.balance(p.family_id):null,debit=Math.max(0,done.charge-got);
   const pay=Number(done.exempt)?'Isento / bonificado: nada foi debitado dos créditos.':debit>0?`Debitamos ${money(debit)} dos créditos da família.${wallet?` Saldo agora: ${money(wallet.balance)}.`:''}${wallet&&wallet.balance<0?' Adicione créditos pelo portal para cobrir a diferença.':''}`:done.charge>0?'Este pedido já estava pago.':'Não houve valor a debitar.';
   await tellFamily(p.family_id,`Olá, {nome}! A peça do pedido ${number(p.id)} "${p.name}" está à retirar. 🎉\nRetire na ${cfg.pickupPlace}, de ${cfg.open} às ${cfg.close}.\nConsumo real: ${span(done.actual_minutes)} de impressão e ${done.actual_grams} g de filamento.\n${pay}\nDetalhes: ${link(p.id)}`,u.id);
   if(got>done.charge)await tellTeam(`Clube Maker 3D: o pedido ${number(p.id)} "${p.name}" terminou custando ${money(done.charge)}, mas a família já pagou ${money(got)}. Lance a diferença de ${money(got-done.charge)} como créditos da família.`,u.id);
  }
  await consumeStock(done,s,u,cfg,'done');
 }
 // The filament used leaves the stock lots (oldest first), split across the order's filaments in the booked proportion.
 // Nothing happens while the club keeps no lots; gaps and low colors are reported to the team.
 async function consumeStock(done,s,u,cfg,attempt){
  const actual=Number(done.actual_grams)||0;if(actual<=0)return;
  const lots=await all('SELECT l.id,l.material,l.color,l.grams,COALESCE((SELECT SUM(x.grams) FROM stock_uses x WHERE x.lot_id=l.id),0) used FROM stock_lots l JOIN cash_entries c ON c.id=l.entry_id WHERE c.voided_at IS NULL ORDER BY c.entry_date,l.id');
  if(!lots.length)return;
  let rows=[];try{rows=JSON.parse(s?.filaments||'[]').filter(r=>Number(r.grams)>0);}catch{}
  if(!rows.length)rows=[{material:done.material,color:done.color,grams:actual}];
  const key=v=>String(v||'').normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase().trim(),planned=rows.reduce((n,r)=>n+Number(r.grams),0);
  const taken=[],missing=[],low=[];let given=0;
  for(const [i,r] of rows.entries()){
   const need=i===rows.length-1?Math.round(actual)-given:Math.round(actual*Number(r.grams)/planned);given+=need;if(need<=0)continue;
   const label=`${r.material} ${r.color}`;if(key(r.color)==='quero ajuda'){missing.push(`${need} g de ${r.material} (cor não definida)`);continue;}
   const match=lots.filter(l=>key(l.material)===key(r.material)&&key(l.color)===key(r.color)),before=match.reduce((n,l)=>n+l.grams-Number(l.used),0);let left=need;
   for(const l of match){const free=l.grams-Number(l.used);if(free<=0||!left)continue;const g=Math.min(free,left);
    await run('INSERT INTO stock_uses(lot_id,grams,reason,created_by,created,request_key) VALUES(?,?,?,?,?,?)',l.id,g,`Pedido ${number(done.id)} "${done.name}"`.slice(0,200),u.id,stamp(),`project:${done.id}:${attempt}:${i}:${l.id}`);l.used=Number(l.used)+g;left-=g;}
   if(need>left)taken.push(`${need-left} g de ${label}`);
   if(left>0)missing.push(`${left} g de ${label}${match.length?' (estoque insuficiente)':' (sem lote cadastrado)'}`);
   const after=before-(need-left);if(match.length&&before>=cfg.lowStockGrams&&after<cfg.lowStockGrams)low.push(`${label}: restam ${after} g`);
  }
  if(taken.length)await event(done.id,`Baixa automática no estoque: ${taken.join(', ')}.`);
  if(missing.length)await tellTeam(`Clube Maker 3D: não consegui dar baixa no estoque de ${missing.join('; ')} do pedido ${number(done.id)} "${done.name}". Registre em Estoque.`,u.id);
  if(low.length)await tellTeam(`Clube Maker 3D: estoque de filamento baixo. ${low.join('; ')}. Hora de comprar mais.`,u.id);
 }
 async function release(p,u,text){
  const s=await slotOf(p.id);if(!s)return;const got=await received(p.id);
  await run('DELETE FROM print_slots WHERE project_id=?',p.id);
  if(canOperate(u))await tellFamily(p.family_id,`Olá, {nome}! ${text} Veja os detalhes no portal: ${link(p.id)}`,u.id);
  else await tellTeam(`Clube Maker 3D: a família cancelou o pedido ${number(p.id)} "${p.name}" (${when(s.starts_at)}). O horário voltou a ficar livre.`,u.id);
  if(got>0)await tellTeam(`Clube Maker 3D: o pedido ${number(p.id)} "${p.name}" foi encerrado com ${money(got)} já recebidos. Lance esse valor como créditos da família.`,u.id);
 }
 // A failed print still spent filament: what the team weighed leaves the stock before the slot is released.
 const onFailed=async(p,u,reason,grams=0)=>{if(grams>0)await consumeStock({...p,actual_grams:grams},await slotOf(p.id),u,await settings(),'fail-'+clock().getTime());return release(p,u,`A impressão do pedido ${number(p.id)} "${p.name}" foi interrompida: ${reason}. Nada foi debitado dos créditos. A equipe vai preparar uma nova tentativa.`)};
 const onCancelled=(p,u)=>release(p,u,`O pedido ${number(p.id)} "${p.name}" foi cancelado pela equipe. Nada foi debitado e o valor reservado voltou para os créditos da família.`);
 // ---- views ----
 const detail=(r,u)=>({id:r.project_id,start:r.starts_at,end:r.ends_at,name:r.name,participant:r.participant,...(isTeam(u)?{family:r.family_name}:{}),status:r.status,validated:Boolean(r.validated_at),selfService:Boolean(r.self_service),minutes:r.minutes,grams:r.grams,material:r.material,quantity:r.quantity,filaments:JSON.parse(r.filaments||'[]').map(({rate,...f})=>f),estMinutes:r.est_minutes,estGrams:r.est_grams,included:r.included,charge:r.charge,paid:Boolean(r.paid),chargeError:isTeam(u)?r.charge_error:null,own:r.family_id===u.family_id});
 const slotSQL='SELECT s.*,p.family_id,p.name,p.participant,p.status,p.minutes,p.grams,p.material,p.quantity,p.included,p.charge,p.paid,f.name family_name FROM print_slots s JOIN projects p ON p.id=s.project_id JOIN families f ON f.id=p.family_id';
 async function view(u,url){
  const cfg=await settings(),team=isTeam(u),day=url.searchParams.get('from'),days=Math.min(31,Math.max(1,Number(url.searchParams.get('days'))||7));
  const from=/^\d{4}-\d{2}-\d{2}$/.test(day||'')?fromLocal(day):fromLocal(localDay(clock())),to=new Date(from.getTime()+days*1440*MIN);
  const d=await db.snapshot({
   range:{sql:slotSQL+" WHERE p.status IN ('approval','queued','printing','ready','picked','completed') AND s.ends_at>? AND s.starts_at<? ORDER BY s.starts_at",params:[from.toISOString(),to.toISOString()]},
   open:{sql:slotSQL+" WHERE p.status IN ('approval','queued','printing','ready')"+(team?'':' AND p.family_id=?')+' ORDER BY s.starts_at',params:team?[]:[u.family_id??-1]},
   blocks:{sql:'SELECT id,starts_at,ends_at,reason FROM schedule_blocks WHERE ends_at>? AND starts_at<? ORDER BY starts_at',params:[from.toISOString(),to.toISOString()]}
  });
  const visible=r=>team||(u.family_id&&r.family_id===u.family_id),nowMs=clock().getTime();
  // A late queued slot of another family is not shown as busy: its time is already gone.
  const slots=d.range.filter(r=>visible(r)||['printing','ready','picked','completed'].includes(r.status)||Date.parse(r.ends_at)>nowMs).map(r=>visible(r)?detail(r,u):{start:r.starts_at,end:r.ends_at,busy:true});
  const {teamWhatsapp,...shared}=cfg;
  return {now:stamp(),from:from.toISOString(),days,settings:isAdmin(u)?cfg:shared,slots,bookings:d.open.map(r=>detail(r,u)),blocks:d.blocks.map(b=>({...(team?{id:b.id}:{}),start:b.starts_at,end:b.ends_at,reason:b.reason})),canBook:Boolean(u.family_id)&&['guardian','learner','admin'].includes(u.role),canManage:canOperate(u),canConfigure:isAdmin(u)};
 }
 async function own(id,u){const p=await one('SELECT * FROM projects WHERE id=?',id);if(!p||(!isTeam(u)&&p.family_id!==u.family_id))fail('Agendamento não encontrado.',404);const s=await slotOf(id);if(!s)fail('Este pedido não tem horário na agenda.',404);return {p,s};}
 async function projectSlot(id,u){const s=await slotOf(id);if(!s)return null;const status=(await one('SELECT status FROM projects WHERE id=?',id))?.status,job=measured();
  // While the order is printing, the team sees what the printer measured in a job that ended after the order started.
  // After a failure only the part already printed was spent: the slicer weight times the progress reached.
  const m=isTeam(u)&&status==='printing'&&job?.finishedAt>s.starts_at&&['finished','failed'].includes(job.state)?{minutes:job.minutes,grams:job.state==='failed'?(job.grams!=null&&job.percent!=null?Math.round(job.grams*job.percent/10)/10:null):job.grams,job:job.job,failed:job.state==='failed',percent:job.percent}:null;
  return {start:s.starts_at,end:s.ends_at,validated:Boolean(s.validated_at),selfService:Boolean(s.self_service),filaments:JSON.parse(s.filaments||'[]').map(({rate,...f})=>f),estMinutes:s.est_minutes,estGrams:s.est_grams,chargeError:isTeam(u)?s.charge_error:null,measured:m};}
 // ---- member and team actions ----
 async function book(u,b){
  if(!u.family_id||!['guardian','learner','admin'].includes(u.role))fail('Agendamentos são feitos pela conta da família.',403);
  await requireTerms(u.family_id);
  const cfg=await settings(),c=await config(),f=readFilaments(b,c),minutes=integer(b.minutes,'Tempo de impressão',1,10000),start=parseStart(b.startsAt);
  const active=await all("SELECT s.project_id FROM print_slots s JOIN projects p ON p.id=s.project_id WHERE p.family_id=? AND p.status IN ('approval','queued')",u.family_id);
  if(active.length>=cfg.maxActive)fail(`Sua família já tem ${active.length} agendamentos aguardando a impressora. Conclua ou cancele um deles para agendar outro.`);
  await checkStart(cfg,start,minutes);
  const name=str(b.name,'Nome da peça',100),description=typeof b.description==='string'&&b.description.trim()?str(b.description,'Descrição',3000):'Agendamento feito pelo portal.',kind=b.hasFile===true?'file':'idea';
  const id=Number((await run('INSERT INTO projects(family_id,name,description,participant,kind,size,color,quantity,status,created,updated,minutes,grams,material,material_rate,extra_rate,quote_note) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',u.family_id,name,description,str(b.participant,'Participante',80),kind,'Conforme o arquivo',f.color,integer(b.quantity,'Quantidade',1,50),'approval',stamp(),stamp(),minutes,f.grams,f.material,f.rate,c.extra,`Agendamento feito por ${u.name}. Tempo e peso informados pela família; a equipe confere antes de imprimir e registra o consumo real ao concluir.`)).lastInsertRowid);
  await run('INSERT INTO print_slots(project_id,starts_at,ends_at,created_by,self_service,filaments,est_minutes,est_grams,created,updated) VALUES(?,?,?,?,1,?,?,?,?,?)',id,start.toISOString(),new Date(start.getTime()+minutes*MIN).toISOString(),u.id,JSON.stringify(f.rows),minutes,f.grams,stamp(),stamp());
  const p=await one('SELECT * FROM projects WHERE id=?',id),summary=`${number(id)} "${name}" para ${when(start)} (${span(minutes)}, ${f.grams} g de ${f.material})`;
  if(guardianLike(u)){
   const q=await reserveNow(p);await event(id,`Agendamento registrado para ${when(start)}. Valor previsto ${money(q.total)}, reservado dos créditos da família. Aguardando a validação da equipe.`);
   await tellTeam(`Clube Maker 3D: novo agendamento ${summary}, de ${u.name}. Valide no portal: ${link(id)}`,u.id);
  }else{
   await event(id,`Agendamento registrado por ${u.name} para ${when(start)}. Aguardando a aprovação do responsável.`);
   await tellFamily(u.family_id,`Olá, {nome}! ${u.name} agendou a impressão ${summary}. O horário fica reservado enquanto você confere e aprova o valor, que sai dos créditos da família: ${link(id)}`,null);
  }
  return {id};
 }
 async function update(u,id,b){
  const {p,s}=await own(id,u),team=canOperate(u),cfg=await settings(),c=await config();
  if(!team&&isTeam(u)&&p.family_id!==u.family_id)fail('Acesso operacional necessário.',403);
  if(!['approval','queued'].includes(p.status))fail('Este agendamento não pode mais ser alterado.');
  if(!team&&s.validated_at)fail('A equipe já validou este agendamento. Para mudar, converse com a equipe pelo pedido.');
  const note=team?str(b.note,'Motivo da alteração',500):'';
  const f=b.filaments?readFilaments(b,c):null,minutes=b.minutes===undefined?p.minutes:integer(b.minutes,'Tempo de impressão',1,10000),start=b.startsAt?parseStart(b.startsAt):new Date(s.starts_at);
  const grams=f?f.grams:p.grams,rate=f?f.rate:p.material_rate,material=f?f.material:p.material,movedTime=start.getTime()!==Date.parse(s.starts_at);
  if(movedTime||minutes!==p.minutes)await checkStart(cfg,start,minutes,{team:team||!movedTime,exclude:id});
  await run('UPDATE print_slots SET starts_at=?,ends_at=?,filaments=?,est_minutes=?,est_grams=?,charge_error=NULL,updated=? WHERE project_id=?',start.toISOString(),new Date(start.getTime()+minutes*MIN).toISOString(),f?JSON.stringify(f.rows):s.filaments,minutes,grams,stamp(),id);
  let charge=p.charge,status=p.status;
  if(p.status==='queued'&&u.role==='learner'){
   // A learner cannot change an approved cost: the booking goes back to the guardian.
   await run('DELETE FROM benefit_allocations WHERE project_id=?',id);await run("UPDATE projects SET status='approval',included=0,charge=0,minutes=?,grams=?,material_rate=?,material=?,updated=? WHERE id=?",minutes,grams,rate,material,stamp(),id);status='approval';
  }else if(p.status==='queued'){charge=(await requote(p,minutes,grams,rate,material)).charge;if(!team&&credits&&charge>p.charge)await credits.ensure(p.family_id,charge,{exclude:id});}
  else await run('UPDATE projects SET minutes=?,grams=?,material_rate=?,material=?,updated=? WHERE id=?',minutes,grams,rate,material,stamp(),id);
  if(f)await run('UPDATE projects SET color=? WHERE id=?',f.color,id);
  const changes=[movedTime?`horário: ${when(s.starts_at)} → ${when(start)}`:'',minutes!==p.minutes?`tempo: ${span(p.minutes)} → ${span(minutes)}`:'',grams!==p.grams?`filamento: ${p.grams} g → ${grams} g`:'',status==='queued'&&charge!==p.charge?`valor previsto: ${money(p.charge)} → ${money(charge)}`:''].filter(Boolean);
  await event(id,`Agendamento alterado por ${team?'equipe':u.name}${changes.length?': '+changes.join('; '):''}.${note?' Motivo: '+note:''}`);
  if(team)await tellFamily(p.family_id,`Olá, {nome}! A equipe ajustou o agendamento ${number(id)} "${p.name}".\n${changes.length?changes.map(c=>'• '+c).join('\n'):'Os dados foram conferidos.'}\nMotivo: ${note}\nAgora: ${when(start)}, ${span(minutes)}. ${status==='queued'?costLine(await one('SELECT * FROM projects WHERE id=?',id)):''}\nDetalhes: ${link(id)}`,u.id);
  else{if(status==='approval'&&p.status==='queued')await tellFamily(p.family_id,`Olá, {nome}! ${u.name} alterou o agendamento ${number(id)} "${p.name}". Confira e aprove de novo no portal: ${link(id)}`,null);else await tellTeam(`Clube Maker 3D: a família alterou o agendamento ${number(id)} "${p.name}"${changes.length?' ('+changes.join('; ')+')':''}. ${link(id)}`,u.id);}
  return {ok:true};
 }
 async function validate(u,id){
  if(!canOperate(u))fail('Acesso operacional necessário.',403);const {p,s}=await own(id,u);
  if(p.status!=='queued')fail(p.status==='approval'?'O responsável da família ainda precisa aprovar este agendamento.':'Este agendamento não está aguardando validação.');
  if(s.validated_at)fail('Este agendamento já foi validado.',409);
  await run('UPDATE print_slots SET validated_by=?,validated_at=?,updated=? WHERE project_id=?',u.id,stamp(),stamp(),id);await event(id,'Agendamento validado pela equipe.');
  await tellFamily(p.family_id,`Olá, {nome}! O agendamento ${number(id)} "${p.name}" foi confirmado pela equipe. ✅\nQuando: ${when(s.starts_at)} (${span(p.minutes)}).\n${costLine(p)}\nA gente avisa quando começar e quando a peça estiver pronta. Detalhes: ${link(id)}`,u.id);
  return {ok:true};
 }
 // The printer already started this order (the team says which one): it becomes the print in progress, whatever its place.
 async function link_(u,id){
  if(!canOperate(u))fail('Acesso operacional necessário.',403);const {p,s}=await own(id,u);
  if(p.status!=='queued'||!s.validated_at)fail('Escolha um agendamento validado que ainda não começou.');if(await one("SELECT id FROM projects WHERE status='printing'"))fail('Já existe um pedido em impressão.',409);
  await startNow(p,u,'Impressão ligada pela equipe ao trabalho que a impressora começou.');return {ok:true};
 }
 async function startNow(p,u,text){await run("UPDATE projects SET status='printing',updated=? WHERE id=?",stamp(),p.id);await event(p.id,text);await onStarted(p,u);}
 function chargeView(c,{whatsapp=false,already=false}={}){return {issued:true,already,amountCents:Number(c.amountCents??c.amount_cents),method:c.method,installments:Number(c.installments)||1,checkoutUrl:c.checkoutUrl||c.checkout_url||null,whatsapp:whatsapp===true,status:c.status};}
 async function issueOne(p,cfg){
  if(['queued','printing'].includes(p.status)&&cfg.chargeWhen!=='approval'&&!(cfg.chargeWhen==='validation'&&p.validated_at))return {skipped:'momento'};
  const state=await db.withRequest(async()=>({got:await received(p.id),pending:await one("SELECT * FROM billing_contracts WHERE project_id=? AND (status IN ('creating','pending','needs_review') OR "+outstandingInstallments+")",p.id),count:Number((await one('SELECT COUNT(*) n FROM billing_contracts WHERE project_id=?',p.id)).n)})),due=p.charge-state.got;
  let g=null;const actor=async()=>{g=g||await primary(p.family_id);return g?{id:g.id,name:g.name,email:g.email,role:'guardian',family_id:p.family_id}:null;};
  if(state.pending){
   const c=state.pending;
   if(c.status==='pending'&&c.amount_cents!==due&&(c.request_key.startsWith('agenda:')||c.request_key.startsWith('order:'))){
    const who=await actor();if(!who)return {skipped:'sem responsável'};
    try{await billing.cancel(c.id,who);await db.transaction(()=>run('UPDATE print_slots SET charged_cents=?,updated=? WHERE project_id=?',state.got,stamp(),p.id));}catch{await chargeFailed(p,'Não foi possível cancelar a cobrança anterior, de outro valor.');return {error:'Não foi possível cancelar a cobrança anterior, de outro valor.'};}
    return {replaced:true};
   }
   if(p.charged_cents<p.charge&&c.amount_cents===due)await db.transaction(()=>run('UPDATE print_slots SET charged_cents=?,updated=? WHERE project_id=?',p.charge,stamp(),p.id));
   return chargeView(c,{already:true});
  }
  if(due<=0){if(!p.paid)await db.transaction(()=>run('UPDATE projects SET paid=1 WHERE id=?',p.id));return {skipped:'pago'};}
  if(p.charged_cents>=p.charge)return {skipped:'já marcado'};
  if(!billing.automatic||due<cfg.minCharge){
   const small=billing.automatic,why=small?` O valor é menor que o mínimo para gerar PIX automático (${money(cfg.minCharge)}).`:'';
   await db.transaction(async()=>{await run('UPDATE print_slots SET charged_cents=?,charge_error=NULL,updated=? WHERE project_id=?',p.charge,stamp(),p.id);
    await tellFamily(p.family_id,`Olá, {nome}! O pedido ${number(p.id)} "${p.name}" tem ${money(due)} a pagar.${why} Pague na retirada, em dinheiro ou PIX para a Emersol. Detalhes: ${link(p.id)}`);
    if(small)await tellTeam(`Clube Maker 3D: o pedido ${number(p.id)} "${p.name}" tem ${money(due)} a receber, abaixo do mínimo de ${money(cfg.minCharge)} para PIX automático. Receba na retirada e use "Registrar pagamento" no pedido: ${link(p.id)}`);});
   return {error:small?`O valor é menor que o mínimo para gerar PIX automático (${money(cfg.minCharge)}).`:'A cobrança automática está desligada. Receba na retirada.'};
  }
  const who=await actor();if(!who){await chargeFailed(p,'A família não tem responsável principal.');return {error:'A família não tem responsável principal.'};}
  if(!Number(g.billing_enabled)){await chargeFailed(p,'A cobrança automática está desativada para esta família.');return {error:'A cobrança automática está desativada para esta família.'};}
  const previous=await db.withRequest(()=>one("SELECT method,installments,amount_cents,status FROM billing_contracts WHERE project_id=? ORDER BY created DESC LIMIT 1",p.id));
  const keepCard=previous?.status==='cancelled'&&previous.method==='card_installments'&&Number(previous.amount_cents)!==due;
  const method=keepCard?'card_installments':'pix_cash',installments=keepCard?Math.min(12,Math.max(1,Number(previous.installments)||1)):undefined;
  let created;
  try{created=await billing.create({familyId:p.family_id,projectId:p.id,purpose:'project',method,installments,requestKey:`agenda:${p.id}:${state.count+1}`,customer:{name:g.name,email:g.email,document:g.document,phone:g.whatsapp||''}},who);}
  catch(e){const message=e.uncertain?'A resposta do Asaas não foi confirmada. Confira a tela Cobranças antes de tentar de novo.':`O Asaas recusou: ${String(e.message||'motivo não informado').slice(0,300)}`;await chargeFailed(p,message);return {error:message};}
  await db.transaction(async()=>{await run('UPDATE print_slots SET charged_cents=?,charge_error=NULL,updated=? WHERE project_id=?',p.charge,stamp(),p.id);await event(p.id,chargeHistory({cents:created.amountCents,method:created.method,installments:created.installments,whatsapp:created.whatsapp}));});
  return chargeView(created,{whatsapp:created.whatsapp});
 }
 // Desde 28/11/2026 os pedidos saem dos créditos da família. A rota fica só para responder às telas antigas.
 async function retryCharge(u,id){if(!canOperate(u)&&!isAdmin(u))fail('Acesso operacional necessário.',403);if(credits)fail('Os pedidos são pagos com os créditos da família; não há PIX por pedido.',409);const {p}=await own(id,u),got=await received(id);if(Number(p.exempt))fail('Pedido isento / bonificado não gera cobrança.');if(p.paid||p.charge<=got)fail('Este pedido não tem valor em aberto.');await run('UPDATE print_slots SET charge_error=NULL,charged_cents=?,updated=? WHERE project_id=?',got,stamp(),id);const fresh=await one('SELECT p.*,s.charged_cents,s.validated_at FROM projects p JOIN print_slots s ON s.project_id=p.id WHERE p.id=?',id),result=await issueOne(fresh,await settings());if(result?.error)return {issued:false,error:result.error,amountCents:Number(p.charge)||0,method:'pix_cash',installments:1,checkoutUrl:null,whatsapp:false,status:'needs_review'};if(result?.replaced)return {issued:false,error:'A cobrança anterior, de outro valor, foi cancelada. Emita de novo para gerar o link atualizado.'};if(!result?.issued)return {issued:false,error:'Não foi possível emitir a cobrança agora.'};return result;}
 async function route(req,res,path,method,u){
  if(!path.startsWith('/api/schedule'))return false;
  const url=new URL(req.url,'http://localhost');
  if(path==='/api/schedule'&&method==='GET'){json(res,await view(u,url));return true;}
  if(path==='/api/schedule/suggest'&&method==='GET'){
   const cfg=await settings(),minutes=Math.min(10000,Math.max(1,Number(url.searchParams.get('minutes'))||60)),exclude=Number(url.searchParams.get('exclude'))||null;
   json(res,{suggestions:suggestions(cfg,await intervals(exclude),new Date(clock().getTime()+cfg.lead*MIN),minutes).map(d=>d.toISOString())});return true;
  }
  if(method!=='POST')return false;
  const b=await body(req);
  if(path==='/api/schedule/quote'){const p=b.projectId?(await own(Number(b.projectId),u)).p:null;json(res,await estimate(u,b,p));return true;}
  if(path==='/api/schedule/analyze'){
   const name=str(b.name,'Arquivo',200);if(typeof b.data!=='string'||!b.data||!/^[A-Za-z0-9+/]*={0,2}$/.test(b.data))fail('Arquivo inválido.');
   const info=analyzePrintFile(name,Buffer.from(b.data,'base64')),materials=(await config()).materials.filter(m=>m.active);
   json(res,info.sliced?{...info,filaments:info.filaments.map(f=>({...f,material:(materials.find(m=>m.name.toLowerCase()===f.type.toLowerCase())||materials.find(m=>f.type&&(f.type.toLowerCase().startsWith(m.name.toLowerCase())||m.name.toLowerCase().startsWith(f.type.toLowerCase()))))?.name||null}))}:info);return true;
  }
  if(path==='/api/schedule/bookings'){json(res,await book(u,b));return true;}
  const action=path.match(/^\/api\/schedule\/bookings\/(\d+)\/(update|validate|charge|link)$/);
  if(action){const id=Number(action[1]);json(res,action[2]==='update'?await update(u,id,b):action[2]==='validate'?await validate(u,id):action[2]==='link'?await link_(u,id):await retryCharge(u,id));return true;}
  if(path==='/api/schedule/blocks'){
   if(!canOperate(u))fail('Acesso operacional necessário.',403);const start=parseStart(b.startsAt),end=parseStart(b.endsAt);
   if(end<=start||end.getTime()-start.getTime()>60*1440*MIN)fail('Informe um período válido de até 60 dias.');if(end.getTime()<clock().getTime())fail('O bloqueio precisa terminar no futuro.');
   if((await intervals()).some(i=>i.status==='printing'&&start.getTime()<i.end&&end.getTime()>i.start))fail('Há uma impressão em andamento neste período.',409);
   await run('INSERT INTO schedule_blocks(id,starts_at,ends_at,reason,created_by,created) VALUES(?,?,?,?,?,?)',randomUUID(),start.toISOString(),end.toISOString(),str(b.reason,'Motivo',120),u.id,stamp());
   json(res,{ok:true,moved:await applyReflow(u.id)});return true;
  }
  const block=path.match(/^\/api\/schedule\/blocks\/([a-f0-9-]+)\/remove$/);
  if(block){if(!canOperate(u))fail('Acesso operacional necessário.',403);await run('DELETE FROM schedule_blocks WHERE id=?',block[1]);json(res,{ok:true});return true;}
  if(path==='/api/schedule/settings'){
   if(!isAdmin(u))fail('Ação exclusiva da administração.',403);const row=await one('SELECT value FROM schedule_settings WHERE id=1');let kept={};try{kept=row?JSON.parse(row.value):{};}catch{}
   // The Home Assistant connection lives in the same row and is kept when the calendar rules change.
   const value=JSON.stringify({...cleanSettings(b,fail),...(kept.homeassistant?{homeassistant:kept.homeassistant}:{}),...(kept.whatsapp?{whatsapp:kept.whatsapp}:{})});
   await run('INSERT INTO schedule_settings(id,value) VALUES(1,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value',value);await run('INSERT INTO audit_log(user_id,action,target,created) VALUES(?,?,?,?)',u.id,'schedule.settings','1',stamp());json(res,{ok:true});return true;
  }
  return false;
 }
 // ---- background work: charges, overruns and pickup reminders. Runs outside any request transaction. ----
 async function primary(fid){return db.withRequest(async()=>(await one("SELECT u.id,u.name,u.email,c.whatsapp,a.document,a.billing_enabled FROM family_automation a JOIN users u ON u.id=a.primary_guardian_id AND u.family_id=a.family_id LEFT JOIN guardian_contacts c ON c.user_id=u.id WHERE a.family_id=?",fid))||(await one("SELECT u.id,u.name,u.email,c.whatsapp,'' document,1 billing_enabled FROM users u LEFT JOIN guardian_contacts c ON c.user_id=u.id WHERE u.family_id=? AND u.role IN ('guardian','admin') ORDER BY u.id LIMIT 1",fid))||null);}
 async function chargeFailed(p,message){await db.transaction(async()=>{await run('UPDATE print_slots SET charge_error=?,updated=? WHERE project_id=?',message,stamp(),p.id);await event(p.id,`Cobrança não emitida: ${message}`);});await db.transaction(()=>tellTeam(`Clube Maker 3D: não consegui emitir a cobrança do pedido ${number(p.id)} "${p.name}" (${money(p.charge)}). ${message} Resolva e use "Emitir cobrança" no pedido: ${link(p.id)}`));}
 async function charges(){
  const cfg=await db.withRequest(()=>settings());
  const rows=await db.withRequest(()=>all("SELECT p.*,s.charged_cents,s.validated_at FROM print_slots s JOIN projects p ON p.id=s.project_id WHERE p.charge>0 AND p.exempt=0 AND s.charge_error IS NULL AND p.status IN ('queued','printing','ready','picked','completed') ORDER BY p.id"));
  for(const p of rows){try{await issueOne(p,cfg);}catch{console.error('Falha ao processar cobrança da agenda.');}}
 }
 async function overruns(){
  const s=await db.withRequest(()=>one("SELECT s.project_id,s.ends_at FROM print_slots s JOIN projects p ON p.id=s.project_id WHERE p.status='printing'"));
  if(s&&Date.parse(s.ends_at)<clock().getTime())await db.transaction(async()=>{await run('UPDATE print_slots SET ends_at=?,updated=? WHERE project_id=?',new Date(clock().getTime()+10*MIN).toISOString(),stamp(),s.project_id);await applyReflow();});
 }
 async function reminders(){
  const cfg=await db.withRequest(()=>settings()),hour=local(clock()).getUTCHours();if(hour<9||hour>=18)return;
  const rows=await db.withRequest(()=>all("SELECT p.id,p.name,p.family_id FROM print_slots s JOIN projects p ON p.id=s.project_id WHERE p.status='ready' AND s.pickup_reminded_at IS NULL AND p.updated<?",new Date(clock().getTime()-cfg.pickupDays*1440*MIN).toISOString()));
  for(const p of rows)await db.transaction(async()=>{await run('UPDATE print_slots SET pickup_reminded_at=? WHERE project_id=?',stamp(),p.id);await tellFamily(p.family_id,`Olá, {nome}! A peça do pedido ${number(p.id)} "${p.name}" continua esperando por você na ${cfg.pickupPlace}. Passe para retirar de ${cfg.open} às ${cfg.close}.`);});
 }
 async function tick(){if(running)return;running=true;try{for(const job of [overruns,reminders]){try{await job();}catch{console.error('Falha no ciclo da agenda.');}}}finally{running=false;}}
 // Payment confirmed by the gateway (or registered by hand in Cobranças): tell the family and the team.
 async function onPaid(e){
  const c=await db.withRequest(()=>one('SELECT b.*,f.name family_name,p.name project_name FROM billing_contracts b JOIN families f ON f.id=b.family_id LEFT JOIN projects p ON p.id=b.project_id WHERE b.id=?',e.externalReference));if(!c)return;
  const what=c.project_id?`do pedido ${number(c.project_id)} "${c.project_name}"`:c.purpose==='credit'?'dos créditos':(c.plan==='annual'?'da anuidade':'da mensalidade');
  await db.transaction(async()=>{
   if(c.project_id){await event(c.project_id,chargeHistory({cents:e.amountCents,method:c.method,installments:c.installments,paid:true}));const fresh=await one('SELECT * FROM projects WHERE id=?',c.project_id);if(fresh?.status==='picked'&&(Number(fresh.paid)||Number(fresh.exempt))){await run("UPDATE projects SET status='completed',updated=? WHERE id=?",stamp(),fresh.id);await event(fresh.id,'Pagamento recebido. Pedido concluído.');}}
   const wallet=!c.project_id&&credits?await credits.balance(c.family_id):null;
   await tellFamily(c.family_id,`Olá, {nome}! Recebemos o pagamento ${what}: ${money(e.amountCents)}.${wallet?` O valor entrou nos créditos da família, que agora tem ${money(wallet.balance)} para imprimir. Créditos não vencem.`:''} Obrigado! 💚\nEquipe Clube Maker 3D`);
   await tellTeam(`Clube Maker 3D: pagamento recebido de ${c.family_name}, ${what}: ${money(e.amountCents)}. Baixa e lançamento no caixa feitos automaticamente.`);
  });
 }
 async function onManualPaid(p,u){await tellFamily(p.family_id,`Olá, {nome}! Recebemos o pagamento do pedido ${number(p.id)} "${p.name}": ${money(p.charge)}. Obrigado! 💚\nEquipe Clube Maker 3D`,u.id);}
 // Events reported by the printer bridge.
 async function onPrinter(kind,info={}){
  const p=await db.withRequest(()=>one("SELECT id,name,family_id FROM projects WHERE status='printing'"));
  await db.transaction(async()=>{
   if(kind==='started'){
    if(p)return;
    const orders=await all("SELECT p.*,s.starts_at FROM print_slots s JOIN projects p ON p.id=s.project_id WHERE p.status='queued' AND s.validated_at IS NOT NULL ORDER BY s.starts_at,p.id");
    const files=orders.length?await all(`SELECT project_id,name FROM files WHERE project_id IN (${orders.map(()=>'?').join(',')})`,...orders.map(o=>o.id)):[];
    const pick=matchJob(info.job,orders,files,clock()),by=await author(),file=info.job?` "${info.job}"`:'';
    if(pick){await startNow(pick,{id:by},`Impressão iniciada: a impressora começou${file} e o portal ligou a este pedido sozinho.`);await tellTeam(`Clube Maker 3D: a impressora começou${file}. Liguei ao pedido ${number(pick.id)} "${pick.name}". Se não for este, registre a falha no pedido e escolha o certo na Agenda: ${link(pick.id)}`,by);}
    else if(orders.length)await tellTeam(`Clube Maker 3D: a impressora começou${file}, mas não sei de qual pedido é. Se for de uma família, escolha o pedido na Agenda: ${origin}/?agenda=1`,by);
    return;
   }
   if(kind==='finished'){
    await tellTeam(`Clube Maker 3D: a impressora terminou${p?` o pedido ${number(p.id)} "${p.name}"`:' um trabalho'}${info.minutes?` em ${span(info.minutes)}`:''}. ${p?`Registre o consumo real para avisar a família e gerar a cobrança: ${link(p.id)}`:'Não há pedido em impressão no portal.'}`);
    if(p){await event(p.id,`A impressora avisou que terminou${info.minutes?` (${span(info.minutes)} medidos)`:''}. Aguardando a conferência da equipe.`);await tellFamily(p.family_id,`Olá, {nome}! A impressora terminou a peça do pedido ${number(p.id)} "${p.name}". A equipe confere no portal antes de liberar a retirada.`);}
   }else if(kind==='failed')await tellTeam(`Clube Maker 3D: a impressora parou com erro${p?` durante o pedido ${number(p.id)} "${p.name}"`:''}. Confira a máquina${p?` e registre no portal: ${link(p.id)}`:'.'}`);
  });
 }
 return {route,settings,backfill,ensureSlot,onApproved,onQuoted,beforeStart,onStarted,settle,onFinished,onFailed,onCancelled,projectSlot,tick,onPaid,onManualPaid,onPrinter,useMeasured:fn=>{measured=fn;},printingFamily:async()=>(await one("SELECT family_id FROM projects WHERE status='printing'"))?.family_id??null};
}
