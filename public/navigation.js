// Navegação do portal: troca de tela imediata, histórico (botão Voltar) e barra de abas do celular.
// A tela aparece na hora com o que já está na memória; os dados são conferidos em segundo plano e a
// página só é redesenhada se algo mudou e a pessoa não começou a escrever.
let view=0,session=0,booted=false,dataVersion=0,touched=false,pendingRequests=0,historyMode='push',currentRoute='';
const seenBodies=new Map(),latestGet=new Map(),scrollByRoute=new Map();
const pageDataKeys=['finance','financeDashboard','stock','billing','automation','billingDiagnostic','messages','gallery','creditView','terms','termsAdmin','schedule','printer','posts','post','team','invitations','project','wizard','familyAccounts','financeView','financeRange'];
// Ao entrar, sair ou trocar de conta nada da conta anterior fica na memória, nem respostas atrasadas (ver api).
const forgetPageData=()=>{view++;session++;for(const k of pageDataKeys)state[k]=null;state.financeView=undefined;state.financeRange=undefined;state.waiting=null;seenBodies.clear();latestGet.clear();scrollByRoute.clear();};

// Barra fina no topo enquanto houver pedido ao servidor. A leitura periódica da impressora não conta.
function trackRequest(path,delta){if(path==='/printer')return;pendingRequests+=delta;document.documentElement.classList.toggle('is-loading',pendingRequests>0);}
function noteBody(path,text){if(seenBodies.get(path)!==text){seenBodies.set(path,text);dataVersion++;}}

// O que cada tela precisa ter carregado para ser desenhada sem esperar.
function pageReady(page){
 const financeHome=page==='home'&&financeUser()&&!operatorUser();
 if(financeHome||page==='finance-club')return state.finance?.scope==='club';
 if(page==='finance-family')return state.finance?.scope==='family';
 const needs={'finance-dashboard':'financeDashboard',stock:'stock',billing:'billing',messages:'messages',gallery:'gallery',schedule:'schedule',terms:'terms',posts:'posts',team:'team',invitations:'invitations'}[page];
 if(page==='balance')return !state.user?.family_id||Boolean(state.creditView);
 return !needs||Boolean(state[needs]);
}
const pageTitle=page=>state.menu?.find(m=>m[1]===page)?.[0]||'';
function skeletonPage(){
 if(state.waiting.failed)return `<div class="empty">${icon('help')}<h3>Não deu para carregar esta tela</h3><p>${esc(state.waiting.failed)}</p>${state.page==='project'?`<button class="btn" data-project="${state.openId}">Tentar de novo</button>`:`<button class="btn" data-nav="${esc(state.page)}">Tentar de novo</button>`}</div>`;
 const p=state.page==='project'?state.data?.projects?.find(x=>x.id===state.openId):null,title=p?esc(p.name):pageTitle(state.page);
 return `${state.page==='project'?`<button class="text-btn" data-nav="projects">${icon('back')} Voltar aos projetos</button>`:''}<div class="page-head"><div><h1>${title||'Carregando…'}</h1>${p?badge(p.status):''}</div></div><div class="skeleton" role="status"><span class="sr-only">Carregando…</span><i></i><i></i><i></i></div>`;
}
const toTop=()=>window.scrollTo({top:0,behavior:'instant'});
async function loadDashboard(){state.data=await api('/dashboard');}
const lightPages=['profile','learn','finance-dashboard','finance-club','finance-family','stock','billing','messages','pricing','simulator'];
async function goTo(page,{scroll=0,fresh=false}={}){
 if(state.wizard&&state.page==='new'&&$('#wizard-form'))captureWizard();
 const mine=++view,painted=Boolean(state.data)&&pageReady(page);
 state.page=page;
 if(state.data){state.waiting=painted?null:{page};render();window.scrollTo({top:scroll,behavior:'instant'});$('#main')?.focus({preventScroll:true});}
 const seen=dataVersion;
 try{await Promise.all([loadFeaturePage(),fresh||(state.data&&lightPages.includes(page))?null:loadDashboard()]);}
 catch(e){
  if(mine!==view||state.page!==page)return;
  if(e.status===401){await boot();return;}
  if(!state.data)throw e;
  if(painted)toast(e.message);else{state.waiting={page,failed:e.message};render();}
  return;
 }
 if(mine!==view||state.page!==page)return;
 if(!painted||(dataVersion!==seen&&!touched)){state.waiting=null;render();}
}
// Depois de gravar algo: recarrega tudo da tela atual e só então redesenha.
async function refresh({navigate=false}={}){
 if(navigate)return goTo(state.page);
 const mine=++view,jobs=[loadFeaturePage(),loadDashboard()];
 if(guardianUser()&&!teamUser())jobs.push(api('/family-accounts').then(r=>{state.familyAccounts=r.accounts;}));
 await Promise.all(jobs);
 if(mine===view){state.waiting=null;render();}
}
async function openProject(id){
 id=Number(id);
 if(state.wizard&&state.page==='new'&&$('#wizard-form'))captureWizard();
 const mine=++view,same=state.page==='project'&&state.project?.id===id;
 state.openId=id;
 if(!same){state.project=null;state.page='project';state.waiting={page:'project'};render();toTop();}
 const dashboard=loadDashboard().catch(()=>{});let project;
 try{project=await api('/projects/'+id);}
 catch(e){if(mine===view&&!same){state.waiting={page:'project',failed:e.message};render();return;}throw e;}
 if(mine!==view)return;
 state.project=project;state.page='project';state.waiting=null;const quoteNow=state.openQuote;state.openQuote=false;render();
 dashboard.then(()=>{const strip=$('.quota-strip');if(mine===view&&strip)strip.outerHTML=creditStrip();});
 if(quoteNow){if(project.model&&licensePending(project.model))toast('Pedido criado. Confira a licença e depois prepare o orçamento.');else projectModal('quote-dialog');}
}

// Endereço de cada tela (#/projects, #/pedido/12): o botão Voltar do celular volta de tela e recarregar não perde o lugar.
const baseUrl=()=>location.pathname+location.search;
const routeOf=()=>state.page==='home'?'':state.page==='project'?`#/pedido/${state.project?.id??state.openId}`:`#/${state.page}`;
function syncRoute(){
 const next=routeOf(),here=location.hash.startsWith('#/')?location.hash:'';
 if(next!==here){const drop=historyMode==='replace'||(here==='#/new'&&!state.wizard);history[drop?'replaceState':'pushState'](null,'',next||baseUrl());}
 currentRoute=next;
}
function readRoute(){
 const [,page,id]=location.hash.match(/^#\/([a-z-]+)(?:\/(\d+))?$/)||[];
 if(page==='pedido'&&id)return {project:Number(id)};
 if(page==='new'&&state.wizard)return {page};
 if(page==='post'&&state.post)return {page};
 return {page:page==='queue'||state.menu?.some(m=>m[1]===page)?page:'home'};
}
async function followRoute({scroll=0,fresh=false,route=readRoute()}={}){
 const r=route;historyMode='replace';
 let done;try{done=r.project?openProject(r.project):goTo(r.page,{scroll,fresh});}finally{historyMode='push';}
 await done;
}
if('scrollRestoration' in history)history.scrollRestoration='manual';
window.addEventListener('popstate',()=>{
 if(!state.user||!state.data||location.hash==='#main')return;
 // Com uma janela aberta, Voltar fecha a janela e mantém a tela.
 if($('#dialog').open){close();history.pushState(null,'',currentRoute||baseUrl());return;}
 if(busy){history.pushState(null,'',currentRoute||baseUrl());return;}
 followRoute({scroll:scrollByRoute.get(location.hash)||0}).catch(error);
});
document.addEventListener('input',e=>{if(e.target.closest('#main'))touched=true;});
document.addEventListener('click',e=>{if(e.target.closest('#main summary'))touched=true;});

// Barra de abas do celular: o que mais se usa ao alcance do polegar.
function tabBar(admin){
 const waiting=(state.data.projects||[]).filter(p=>(admin?['review','failed']:['approval','question']).includes(p.status)).length;
 const tab=([label,page,ico])=>`<button data-nav="${page}" class="${state.page===page||(page==='projects'&&state.page==='project')?'active':''}" ${state.page===page?'aria-current="page"':''}><span class="tab-icon">${icon(ico)}${page==='projects'&&waiting?`<b class="tab-count" aria-label="${waiting} esperando você">${waiting>9?'9+':waiting}</b>`:''}</span><span>${label}</span></button>`;
 const tabs=admin?[['Início','home','home'],['Famílias','families','users'],['Pedidos','projects','folder'],['Agenda','schedule','calendar']]:[['Início','home','home'],['Projetos','projects','folder'],null,['Agenda','schedule','calendar']];
 state.tabs=tabs.filter(Boolean).map(t=>t[1]);
 const inMore=!['project','new','post',...state.tabs].includes(state.page);
 return `<nav class="tabbar" aria-label="Atalhos">${tabs.map(t=>t?tab(t):`<button class="tab-create ${state.page==='new'?'active':''}" data-action="new"><span class="tab-icon">${icon('plus')}</span><span>Criar</span></button>`).join('')}<button data-action="more-menu" class="${inMore?'active':''}"><span class="tab-icon">${icon('grid')}</span><span>Mais</span></button></nav>`;
}
// Em telas estreitas as tabelas viram cartões; cada célula leva o nome da sua coluna.
const labelTables=()=>{for(const table of document.querySelectorAll('table:not([data-labelled]):not(.pa-table):not(.ov-rev-table):not(.fin-months)')){const names=[...table.querySelectorAll('thead th')].map(th=>th.textContent.trim());table.dataset.labelled='';for(const tr of table.tBodies[0]?.rows||[])[...tr.cells].forEach((td,i)=>{if(names[i])td.dataset.label=names[i];});}};
new MutationObserver(labelTables).observe(document.body,{childList:true,subtree:true});
