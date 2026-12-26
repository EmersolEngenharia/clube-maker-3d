# Auditoria de desempenho — 01/11/2026

Objetivo: descobrir por que o portal parece lento e o que fazer, em ordem de impacto.

## Resumo

O código é leve: ~190 KB de front-end sem bibliotecas, tabelas pequenas e consultas
indexadas. O tempo se perde **na distância**:

| Peça | Onde está |
| --- | --- |
| Famílias e equipe | Itumbiara–GO, Brasil |
| Aplicação (VPS Contabo `185.215.180.60`) | Lauterbourg, **França** |
| Banco (Supabase `hzsuckglbihyraaotzba`, session pooler) | **São Paulo** (`sa-east-1`) |

Toda tela faz o caminho Brasil → França → São Paulo (várias vezes) → França → Brasil.
Medido de fora em 01/11/2026, com a conexão já aberta:

| Requisição | Tempo até o 1º byte | Idas ao banco |
| --- | --- | --- |
| `/favicon.svg` (sem banco) | ~0,21 s | 0 |
| `/api/session` sem login | ~0,58 s | 3 |
| `/healthz` | ~0,80 s | 3 |

Cada ida e volta França ↔ São Paulo custa **~0,12–0,2 s**. Por isso o número de
idas ao banco por tela é o que define a velocidade.

## Idas ao banco por tela (medidas com contador, Postgres embutido)

| Tela / ação | Antes | Depois desta revisão |
| --- | --- | --- |
| Abrir projeto `GET /api/projects/:id` | 11 | **6** |
| Aprovar orçamento | 16 | **10** |
| Benefícios da família | 9 | **6** |
| Cobrança/WhatsApp (equipe, 5 famílias) | 29, **+4 por família** | **6, fixo** |
| Painel `/api/dashboard` | 4 | 4 (já otimizado) |
| Sessão, financeiro, estoque, publicações | 4–6 | sem mudança |

Com ~0,15 s por ida, abrir um projeto passa de ~1,7 s para ~0,9 s de banco e a
tela de cobrança de ~4,4 s (crescendo com o clube) para ~0,9 s.

## O que foi alterado nesta revisão

1. **Saldo de horas em uma consulta** (`quota.mjs`): família, projetos, bônus e
   reservas vêm juntos via `db.snapshot` (4 → 1). Beneficia orçamento, aprovação e
   benefícios. Cálculo (`computeQuota`) intacto.
2. **Detalhe do projeto** (`server.mjs`): mensagens, eventos e arquivos numa
   consulta (3 → 1).
3. **Visão da automação** (`messaging/automation.mjs`): era uma transação de
   escrita (com a trava global) que repetia o *seed* e 2 consultas **para cada
   família**. Agora é leitura em lote, constante; o *seed* só roda quando há
   família sem configuração ou responsável a preencher.
4. **Conexões quentes com o banco** (`db.mjs`): a conexão era fechada após 30 s
   ociosa e cada reabertura TLS para São Paulo custa vários round trips. Agora
   `min: 1`, ociosidade de 5 min (`DATABASE_IDLE_MS`), `keepAlive` e renovação a
   cada 30 min.
5. **Projeto + painel em paralelo** (`public/app.js`): `openProject` buscava um
   depois do outro; após cada ação no projeto economiza uma requisição inteira.
6. **Cache dos arquivos estáticos** (`server.mjs`): `index.html` aponta para
   `/app.js?v=<hash>`; com a versão correta o navegador guarda por 1 ano
   (`immutable`) e não pergunta de novo a cada abertura. Endereços sem versão
   continuam revalidando, e a verificação de assets do `deploy-release.sh`
   segue funcionando. ETag pré-calculado e compressão máxima (Brotli 11, gzip 9)
   feita uma vez na inicialização.

Testes: `npm test` e `npm run test:postgres` 63/63 (2 novos testes);
`browser-smoke`, `browser-features` e `browser-finance` aprovados (desktop e celular,
sem erros JS/CSP).

## Recomendações ainda não aplicadas (por impacto)

### 1. Aproximar aplicação e banco — maior ganho, decisão de infraestrutura
Mover a aplicação para uma VPS em São Paulo (ou o mais próximo possível do banco)
reduziria cada ida ao banco de ~150 ms para ~1–5 ms e também a distância das
famílias até o servidor. Estimativa: telas de ~1 s caem para ~0,2–0,3 s. Exige
nova hospedagem, o que o `AGENTS.md` hoje proíbe sem decisão explícita do
responsável. Alternativa inversa (banco na Europa) piora para os usuários.

### 2. Tirar envios ao Storage de dentro da trava global
Toda gravação usa `pg_advisory_xact_lock(733031930)`: só uma escrita por vez no
clube inteiro. Envio de arquivo de projeto, foto de perfil e mídia de publicação
sobem para o Supabase Storage **com essa trava aberta** (até 10 MB, até 20 s de
timeout), bloqueando todas as outras gravações. Sugestão: enviar o arquivo antes
da transação e, dentro dela, só gravar a linha (removendo o objeto se a gravação
falhar). Médio prazo: trocar a trava global por travas por família/projeto.

### 3. Cache de fotos de perfil e mídias
`/api/avatars/:id` e `/api/post-media/:id` respondem com `no-store`, então cada
exibição baixa de novo do Storage em São Paulo, passando pela França. Como a chave
do arquivo muda a cada envio, dá para usar `Cache-Control: private, max-age=86400`
com ETag baseado na chave.

### 4. Automação a cada minuto
`automation.tick()` roda a cada 60 s e, para **cada família vinculada**, consulta
a API do Asaas (paginada), além de checar a Evolution e fazer o *seed* sob a trava
global. As mensagens só são criadas após 9h e são deduplicadas por dia, então
consultar o Asaas a cada 10–15 min (e só após 9h) teria o mesmo resultado com
muito menos tráfego e conexões ocupadas (pool de 5).

### 5. Menos recarregamentos completos no navegador
Após cada ação o front-end recarrega o painel inteiro (`/api/dashboard`), que para
a equipe traz todos os projetos de todas as famílias. Com 10 famílias está ok;
ao crescer, paginar projetos concluídos e devolver o item alterado na própria
resposta da ação.

### 6. Upload em base64 dentro de JSON
Arquivos STL/3MF de até 25 MB viajam como base64 (+33%) e ficam inteiros na memória
(contêiner com 384 MB). Envio binário direto (ou URL assinada do Storage) reduz
tempo e memória.

### 7. Itens menores
- Banco: Supabase aponta 11 chaves estrangeiras sem índice e 8 índices nunca usados
  no schema `maker3d`. No tamanho atual não afeta a velocidade; revisar se o clube
  crescer.
- Segurança (não desempenho): o Supabase lista políticas RLS de tabelas do schema
  `public` (outros sistemas do projeto Emersoft) aplicáveis ao papel
  `maker3d_app` (provavelmente criadas `TO public`). Vale confirmar que
  `maker3d_app` não tem `GRANT` nessas tabelas.

## Publicação

Esta revisão não foi publicada. Não há migração de banco; é atualização de código
comum, seguindo `docs/DEPLOY_RAPIDO.md`.

---

# Segunda rodada — 25/12/2026: velocidade e uso no celular

## O que deixava lento

1. **Idas ao banco em fila.** O painel da equipe fazia 4 idas fixas e mais 3 por família: 28 idas com 8 famílias, crescendo com o clube.
2. **A tela esperava o servidor para trocar.** Todo toque no menu só aparecia depois de uma ou mais respostas completas.
3. **Sessão lida no banco em toda leitura.**
4. **Pedidos em sequência** no navegador (sessão, depois painel; diagnóstico depois das cobranças).

## O que mudou

- Cada leitura (`GET`) agrupa as consultas em um `db.snapshot`: **uma ida ao banco por tela**, com o mesmo resultado. A tela de comunicados faz duas.
- A sessão fica até 30 s na memória do servidor, só para leituras. Qualquer gravação feita pelo portal limpa essa memória e as gravações sempre conferem a sessão no banco. Uma alteração feita direto no Supabase pode levar até 30 s para valer.
- `public/navigation.js`: a tela troca na hora com o que já está na memória e é conferida em segundo plano. Só redesenha se algo mudou e se ninguém começou a escrever.
- Sessão e painel são pedidos juntos ao abrir. O navegador guarda só a informação "já houve login aqui"; nenhum dado pessoal fica salvo.
- Fotos de perfil ficam 1 h no navegador do próprio usuário.
- O banco mantém duas conexões abertas (era uma).

## Medições

Postgres local com TLS e 150 ms por ida ao banco, 8 famílias e 56 pedidos. São valores de simulação: servem para comparar antes e depois, não para prever o tempo exato em produção, onde ainda soma o caminho Itumbiara ↔ França.

| Requisição | Antes (idas / ms) | Depois (idas / ms) |
| --- | --- | --- |
| Painel da equipe | 28 / 4.265 | 1 / 161 |
| Painel da família | 6 / 917 | 1 / ~155 |
| Abrir pedido | 10 / 1.526 | 1 / ~155 |
| Créditos | 6 / 915 | 1 / ~155 |
| Sessão | 4 / 611 | 1 / ~155 |
| Equipe, regulamento, estoque, agenda, financeiro | 3–4 / 455–609 | 1 / ~155 |

Com a sessão fora da memória, soma uma ida.

| Do toque até a tela pronta | Antes | Depois |
| --- | --- | --- |
| Família: Projetos ou Fila | ~930 ms | 6–8 ms |
| Família: abrir pedido | 928 ms | 167 ms (nome e etapa aparecem na hora) |
| Equipe: Pedidos ou Famílias | ~4.280 ms | 11–18 ms |
| Equipe: abrir pedido | 4.271 ms | 170 ms |
| Voltar a uma tela já aberta | 315–4.280 ms | 4–13 ms |

## Celular

- Barra de abas embaixo, com **Criar** no centro para as famílias e um contador do que espera a pessoa.
- Letras de pelo menos 12 px no conteúdo, botões de 44 px e campos de 16 px (o iPhone não aproxima mais a tela). Antes havia até 98 alvos com menos de 40 px em uma tela e 213 textos abaixo de 12 px no financeiro.
- Tabelas viram cartões; janelas sobem do rodapé; projetos em uma coluna; Visão geral da equipe mostra primeiro os pedidos.
- O botão **Voltar** do aparelho volta de tela ou fecha a janela, e recarregar mantém o lugar (`#/projects`, `#/pedido/12`).
- Sem internet, a tela explica e oferece "Tentar de novo". Um novo pedido começado continua de onde parou se a pessoa trocar de aba.

## Defeito encontrado e corrigido

No Financeiro da família, o gráfico "Mês a mês" nunca aparecia e as barras de categoria saíam todas cheias: usavam estilo embutido, que a política de segurança do site bloqueia. Agora são SVG, e um teste impede a volta de `style="`.

## O que continua custando tempo

- **A distância França ↔ São Paulo.** Aplicação e banco na mesma região reduziria cada ida de ~150 ms para poucos ms. É decisão de infraestrutura e não foi alterada.
- Gravações (aprovar, concluir) ainda fazem várias idas dentro da transação, de propósito: conferem saldo e etapa na hora.
