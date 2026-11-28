import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,readdirSync} from 'node:fs';

// A imagem copia os módulos da raiz um a um. Um módulo novo fora da lista derruba o deploy (healthcheck recusado).
test('todo módulo da raiz importado pelo servidor entra na imagem Docker',()=>{
 const docker=readFileSync(new URL('../deploy/Dockerfile',import.meta.url),'utf8'),copied=new Set(docker.match(/^COPY[^\n]*server\.mjs[^\n]*$/m)[0].split(/\s+/).filter(f=>f.endsWith('.mjs')));
 const root=new URL('..',import.meta.url),seen=new Set(),queue=['server.mjs'];
 for(const dir of ['payments','messaging'])for(const f of readdirSync(new URL(dir+'/',root)).filter(f=>f.endsWith('.mjs')))queue.push(dir+'/'+f);
 while(queue.length){const file=queue.shift();if(seen.has(file))continue;seen.add(file);const base=file.includes('/')?file.slice(0,file.lastIndexOf('/')+1):'';
  for(const [,spec] of readFileSync(new URL(file,root),'utf8').matchAll(/from\s+'(\.{1,2}\/[^']+\.mjs)'/g)){const path=new URL(spec,new URL(base||'./',root)).pathname.slice(new URL(root).pathname.length);if(!path.includes('/'))queue.push(path);}}
 const missing=[...seen].filter(f=>!f.includes('/')&&!copied.has(f));
 assert.deepEqual(missing,[]);
});
