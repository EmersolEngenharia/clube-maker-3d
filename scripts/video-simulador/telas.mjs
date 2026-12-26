// Fotografa o simulador de verdade, no tamanho de um celular, para cena.html. Usa um banco temporário e dados fictícios.
// Uso: node scripts/video-simulador/telas.mjs   → work/video-simulador/telas/*.png e telas.js
import {spawn} from 'node:child_process';
import {mkdirSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {once} from 'node:events';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
const {chromium}=createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE||'playwright');
const raiz=join(import.meta.dirname,'../..'),out=join(raiz,'work/video-simulador/telas'),dados=mkdtempSync(join(tmpdir(),'simulador-')),base='http://127.0.0.1:3197',senha='Local-test-123';
mkdirSync(out,{recursive:true});
const srv=spawn('node',['server.mjs'],{cwd:raiz,env:{...process.env,PORT:'3197',DATA_DIR:dados,ASAAS_API_KEY:'',DATABASE_URL:''},stdio:['ignore','pipe','inherit']});await once(srv.stdout,'data');
const b=await chromium.launch({args:['--lang=pt-BR'],env:{...process.env,LANGUAGE:'pt_BR',LANG:'pt_BR.UTF-8'}}),telas={};
try{
 const tel={viewport:{width:390,height:844},deviceScaleFactor:3,isMobile:true,hasTouch:true,bypassCSP:true,locale:'pt-BR'},equipe=await b.newContext(),c=await b.newContext(tel);
 const api=async(x,p,data)=>{const r=await x.request.post(base+'/api'+p,{data});if(!r.ok())throw new Error(p+' '+await r.text());return r.json();};
 await api(equipe,'/setup',{name:'Equipe',email:'equipe@exemplo.test',password:senha});const f=await api(equipe,'/families',{name:'Família Teste',plan:'monthly'}),i=await api(equipe,'/invites',{familyId:f.id,role:'learner'});await api(c,'/register',{token:i.token,name:'Helena',email:'helena@exemplo.test',password:senha});
 const p=await c.newPage();p.setDefaultTimeout(8000);await p.goto(base);await p.addStyleTag({content:'[data-action=simulator-video]{display:none!important}'});await p.locator('#simulator').waitFor();await p.waitForTimeout(500);
 await p.locator('.topbar').screenshot({path:join(out,'topo.png')});await p.locator('.tabbar').screenshot({path:join(out,'abas.png')});
 const estilo='.topbar,.tabbar,#toast{visibility:hidden!important}*{caret-color:transparent!important;animation:none!important;transition:none!important}';
 // Cada estado guarda a página inteira e onde está cada elemento, em pixels de CSS.
 const foto=async(nome,sel={})=>{await p.evaluate(()=>scrollTo(0,0));const pos={};for(const [k,s] of Object.entries(sel)){const r=await p.locator(s).first().boundingBox();pos[k]=[r.x,r.y,r.width,r.height].map(Math.round);}await p.screenshot({path:join(out,nome+'.png'),fullPage:true,style:estilo});telas[nome]={h:await p.evaluate(()=>document.documentElement.scrollHeight),pos};};
 const digita=async(nome,campo,texto,sel)=>{await p.locator(`.simulator-form [name=${campo}]`).fill('');for(let n=1;n<=texto.length;n++){await p.keyboard.type(texto[n-1]);await foto(nome+n,sel);}};
 await foto('inicio',{botao:'[data-action=simulator-open]',cartao:'#simulator'});
 await p.locator('[data-action=simulator-open]').tap();await p.locator('.simulator-page').waitFor();await p.evaluate(()=>document.activeElement?.blur());await p.waitForTimeout(400);
 const s={nome:'[name=name]',q:'[name=q]',m:'[name=m]',h:'[name=h]',g:'[name=g]',kilo:'[name=kilo]',hora:'[name=hour]',custo:'[data-simulator=cost]',total:'[data-simulator=cost] .total',venda:'[name=sale]',dobro:'[data-value="2"]',lucro:'[data-simulator=profit]',imagem:'.quote',foto:'.quote-photo',enviar:'[data-action=simulator-share]'};
 await foto('vazio',s);await digita('nome','name','Foguete roxo',s);await digita('q','q','3',s);await digita('m','m','150',s);await digita('g','g','40',s);
 await p.locator('[name=kilo]').focus();await foto('kilo',s);await p.evaluate(()=>document.activeElement?.blur());await foto('custo',s);
 await p.locator('[data-value="2"]').tap();await p.evaluate(()=>document.activeElement?.blur());await foto('dobro',s);
 await digita('v','sale','49,90',s);await p.evaluate(()=>document.activeElement?.blur());await foto('lucro',s);
 // "Foto" da peça: o foguete do vídeo sobre uma mesa, desenhado aqui mesmo.
 const e=await b.newPage({viewport:{width:1200,height:800}});await e.setContent(`<body style="margin:0"><svg width="1200" height="800" viewBox="0 0 1200 800"><defs><linearGradient id="p" x2="0" y2="1"><stop stop-color="#f7dfc2"/><stop offset="1" stop-color="#f0c999"/></linearGradient></defs><path d="M0 0H1200V800H0Z" fill="url(#p)"/><circle cx="600" cy="360" r="300" fill="#fff" opacity=".35"/><path d="M0 610H1200V800H0Z" fill="#a9714b"/><path d="M0 610H1200V624H0Z" fill="#c58d63"/><ellipse cx="600" cy="668" rx="190" ry="24" fill="#6d4229" opacity=".5"/><g transform="translate(290 25) scale(2.42)" stroke="#0b1526" stroke-width="5" stroke-linejoin="round"><path d="M102 171Q73 178 70 260L104 215M154 171Q183 178 186 260L152 215" fill="#13c4d0"/><path d="M104 178H152V226H104Z" fill="#438fd0"/><path d="M128 14Q72 61 94 179H162Q184 61 128 14Z" fill="#b18cff"/><path d="M128 14Q101 37 94 68H162Q155 37 128 14Z" fill="#13c4d0"/><path d="M94 151H162V179H94Z" fill="#ffcf54"/><circle cx="128" cy="110" r="25" fill="#13c4d0"/><circle cx="128" cy="110" r="14" fill="#162846" stroke="none"/></g></svg>`);
 const peca=await e.screenshot();await p.setInputFiles('[name=pricing-photo]',{name:'foguete.png',mimeType:'image/png',buffer:peca});await p.waitForTimeout(500);await foto('foto',s);
 const [d]=await Promise.all([p.waitForEvent('download'),p.locator('[data-action=simulator-download]').tap()]);await d.saveAs(join(out,'orcamento.png'));
 writeFileSync(join(out,'telas.js'),'window.TELAS='+JSON.stringify(telas));console.log(Object.keys(telas).length,'telas',JSON.stringify(telas.foto));
}finally{await b.close();srv.kill();rmSync(dados,{recursive:true,force:true});}
