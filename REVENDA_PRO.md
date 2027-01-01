# Revenda Pro

Serviço de revenda por assinatura, separado do painel do parceiro e da revenda antiga: painel próprio, tela própria no
admin e API própria em `/api/v1/revenda-pro`. Roda na mesma API do DeltaTV porque é nela que as TVs ativam.

## Instalação (3 passos)
1. Faça backup do banco. No `.env` da API, adicione o endereço do novo painel (ele já entra no CORS):
   `REVENDA_PRO_URL=https://revendapro.seu-dominio.com.br`
2. `npm run db:migrate` e reinicie a API (as migrações só adicionam colunas e tabelas).
3. Publique o painel `painel-revenda-pro` (veja o README dele) e o painel de admin atualizado.

Depois: no admin, abra **Revenda Pro**, preencha o contato do suporte em **Configurações** e crie o primeiro Master.
Contas antigas de "Revendas" não viram Revenda Pro: o Master precisa ser criado na tela Revenda Pro (com um e-mail ainda não usado).

## Superadmin (`/api/v1/admin/revenda-pro`)
| Rota | Corpo | Para quê |
|---|---|---|
| GET /settings | | Ver as regras |
| PUT /settings | `priceCents`, `trialDays`, `trialClientLimit`, `graceDays` (0 a 27), `supportContact` | Editar (só Superadmin) |
| GET /accounts | `?role=master&q=&page=` | Listar contas do Revenda Pro |
| POST /masters | `name`, `email`, `password` (12+), `phone?`, `months` (0 = teste) | Criar primeiro Master |
| POST /accounts/:id/grant-months | `months` | Liberar meses sem crédito (pagamento por fora ou cortesia) |

Para dar créditos a um Master: `POST /api/v1/admin/credits/wallets/:id/adjust` `{ "delta": 10, "note": "..." }`.

## Admin de rede (`/api/v1/admin/workspace/revenda-pro`)
`GET /accounts` e `POST /masters` (somente teste, `months: 0`). Exige as permissões `network:resellers:read` /
`network:resellers:write` e respeita o limite `maxResellers` do Admin.

## A escada de pagamento
Cada conta paga **quem está logo acima** e o dinheiro cai na conta de quem vende:

| Quem paga | Para quem | O que recebe | De onde sai |
|---|---|---|---|
| Revenda | o Master acima | meses do próprio painel (renova sozinho) | saldo de créditos do Master |
| Sub-Master | o Master acima | créditos | saldo de créditos do Master |
| Master do topo | o admin da rede, ou a DeltaTV | créditos | créditos novos |

- O Master cadastra o recebimento dele em **Recebimentos** no painel (Chave Pix, Mercado Pago ou InfinitePay) e confirma
  ali os pagamentos da rede (`GET|PUT /receiving`, `GET /sales`, `POST /sales/:id/confirm|reject`).
- Sem recebimento configurado acima, não há compra pelo painel; o Master ainda pode renovar pelo botão **Renovar**.
- O Master precisa ter saldo para vender. Se o dinheiro entrar sozinho (Mercado Pago/InfinitePay) sem saldo, o pedido fica
  "Pago, falta crédito" e é entregue quando ele tiver créditos (ao abrir Recebimentos ou a tela de compra).
- Preço fixo para todos: o Master compra e vende o crédito pelo mesmo valor.

### Renovação emergencial
Quando quem está acima não consegue renovar (sem crédito, em teste, vencida ou inativa), `GET /credits` traz `emergency` e a revenda pode pagar a mensalidade direto à rede (Admin ou DeltaTV): `POST /credits` `{ "credits": 1, "kind": "emergency" }`.
- Liberada só depois de 3 tentativas de "Pagar meu painel" sem sucesso (`EMERGENCY_TRIES`), com 5 minutos de espera após cada uma (`TRY_MINUTES`): 15 minutos depois da primeira. Só vale do dia do vencimento em diante (horário de Brasília); antes disso as tentativas não contam. As tentativas valem por 24 horas.
- O botão de pagar nunca trava: dentro dos 5 minutos o clique funciona e confere o master de novo, só não conta como tentativa nova.
- Cada tentativa confere de novo quem está acima, que é avisado na primeira.
- 1 mês por vez, e ela **continua na rede**; quem está acima é avisado de que não pode virar rotina.
- Na 3ª seguida (`EMERGENCY_LIMIT`; de 20 a 60 dias entre uma e outra; várias no mesmo mês contam como uma), com o pagamento confirmado ela vai para o topo e leva quem está abaixo. A tela avisa antes. Uma renovação normal pela revenda acima zera a contagem.
- O botão aparece sempre, com cadeado até ser liberado.
- Se quem está acima renovar antes de o pagamento cair, ela continua na rede e os meses pagos são somados.
- Ao ir para o topo, a renovação pela TV e a marca herdadas da rede antiga não acompanham: valem as da própria conta.

## Convite e recebimento de cada rede
A DeltaTV (Superadmin) e cada Admin têm o próprio link e a própria forma de receber. As rotas existem nos dois prefixos
acima; na tela são as abas **Convite e recebimento** e **Pagamentos**.

| Rota | Para quê | Permissão do Admin |
|---|---|---|
| GET /network | Link, regras do teste e recebimento | `network:resellers:read` |
| POST /network/invite · DELETE /network/invite | Criar/trocar · desativar o link | `network:resellers:write` |
| PUT /network/payment | `method` `pix_key` \| `mercadopago` \| `infinitepay` \| `platform` (só DeltaTV), `contact?` | `network:gateways:write`, só o titular |
| GET /orders | Pedidos de crédito da rede | `network:billing:read` |
| POST /orders/:id/confirm · reject (`reason`) | Conferir Pix na chave | `network:billing:write`, só o titular |

- **Chave Pix** (`pixKeyType`, `pixKey`, `pixName`, `pixCity`): o painel mostra o Pix copia e cola (sem imagem de QR), o
  Master toca em "Já paguei" e o dono da rede confere no banco antes de confirmar. A lista não avisa sozinha: abra **Pagamentos**.
- **Mercado Pago** (`accessToken` de produção, guardado cifrado): confirma sozinho, por consulta à API do Mercado Pago
  (webhook `/api/v1/webhooks/revenda-pro/mercadopago/:pedido`, que usa `PUBLIC_BASE_URL`, ou a própria tela de compra).
- **InfinitePay** (`handle` e `apiKey` opcional): o Master paga na página da InfinitePay (Pix ou cartão). Confirma pelo
  webhook ou pelo retorno ao painel, sempre conferindo em `/payment_check`. Se nenhum dos dois chegar, o dono da rede
  confere no app da InfinitePay e confirma em **Pagamentos**.
- **Pix da plataforma**: é o padrão da rede DeltaTV; redes de Admin sem configuração não vendem crédito.
- O preço, os dias de teste e o limite de ativações são os mesmos em todas as redes (tela **Configurações**).
- Cada rede recebe na própria conta; a DeltaTV não retém parte das vendas das redes de Admin.

## Painel de Revenda (`/api/v1/revenda-pro`)
Login: `POST /api/v1/auth/login` com `"audience": "partner"`; o usuário vem com `panelService: true`. Essa conta não acessa o painel do parceiro nem o da revenda antiga.

- `GET /me`: tipo, plano, situação (`trial`, `active`, `grace`, `disabled`), datas, créditos, limite, preço, suporte.
- `GET /dashboard`
- `GET|POST /providers`, `PATCH|DELETE /providers/:providerId`
- `GET|POST /codes`, `PATCH|DELETE /codes/:id`, `POST /codes/:id/revoke` (um DNS por código: `providerId`)
- `GET /devices`, `GET /devices/:id`, `POST /devices/:id/block|unblock|revoke`, `DELETE /devices/:id`, listas em `/devices/:id/lists`
- `/clients` (mesmas rotas de clientes do painel do parceiro)
- `GET /resellers`
- `GET /invite` (link de convite da Master), `POST /invite/rotate` (gera outro e invalida o anterior). Grátis e liberado também para quem está em teste; painel pago e crédito só são exigidos para renovar as revendas
- `POST /resellers/:id/make-master`
- `POST /mac/configure` (ativar pelo MAC com código de parceiro), `POST /devices/bulk-revoke|bulk-delete`
- `POST /resellers`: `name`, `email`, `password`, `phone?`, `role` (`reseller` ou `master`), `months` (0 = teste)
- `POST /resellers/:id/renew`: `months`, `idempotencyKey` (UUID novo por clique)
- `POST /resellers/:id/transfer-credits` ("Repassar créditos"): `quantity`, `idempotencyKey`
- `POST /renew`: Master renova o próprio painel (`months`, `idempotencyKey`)
- `GET /credits`, `POST /credits` `{ "credits": 2 }` (créditos para Master, meses para revenda; paga quem está acima), `GET /credits/charges/:id`, `POST /credits/charges/:id/claim` ("Já paguei")
- `/notifications`, `/help`

## Cadastro pelo link de convite (público)
Link: `REVENDA_PRO_URL/#cadastro?convite=rv_...`
- Link de uma **rede** (admin ou DeltaTV): a conta nasce como **Master** dessa rede, em teste.
- Link de uma **Master** (no painel dela): a conta nasce como **revenda** na rede dela, em teste.

`POST /api/v1/auth/revenda-pro/invite/verify` e `POST /api/v1/auth/revenda-pro/invite/register`.

Painel desativado: só `/me`, `/credits`, `/renew`, `/notifications`, `/tickets` e a conversa com a revenda de cima (`/support/upline`, `/support/chat-summary`) respondem; o resto devolve `PANEL_DISABLED`.
Enquanto estiver desativado, o robô do WhatsApp não lembra nem cobra, e a TV não oferece a renovação.
Pedidos pagos são conferidos a cada 2 minutos (`reconcileOrders`), mesmo se o aviso do provedor se perder.

## Controle pelo admin (abas Contas, Balanço e Revendas antigas)
| Rota (nos dois prefixos) | Para quê |
|---|---|
| GET /accounts/:id · /clients · /targets | Ficha da conta, clientes e destinos possíveis |
| PATCH /accounts/:id · POST /password · /role · /move | Cadastro, senha, Master/revenda, lugar na rede |
| POST /accounts/:id/status | Bloquear/reativar; `includeNetwork` vale para a rede abaixo |
| POST /accounts/:id/credits · /grant-months · /expiry · /delete | Créditos, prazo e exclusão |
| POST /accounts/:id/migrate-clients | `targetId`, `macs?` (sem = todos). A TV não muda de DNS nem de usuário |
| POST /accounts/:id/devices/:activationId · DELETE /clients/:clientId | Bloquear/remover aparelho, excluir ficha |
| GET /finance?from=&to= | Balanço da rede (`network=` só Superadmin) |
| GET /legacy · POST /legacy/import | Levar revendas do painel antigo (`ids`, `months`: 0 mantém o vencimento) |

O Admin só enxerga a própria rede. Créditos, prazo, senha, exclusão e migração do painel antigo exigem o titular
(`network:billing:write` ou `network:resellers:write`), nunca por impersonação. Trocar conta de rede é só Superadmin.

## Usando o endereço do painel antigo (revenda.deltatv.com.br)
1. Publique o backend e o admin novos e migre as revendas na aba **Revendas antigas**.
2. Só então publique o `painel-revenda-pro` no lugar do painel antigo.

Quem não foi migrado não entra no novo painel. Links antigos que apontam para esse endereço (convites de rede do menu
"Links de convite" e de parceiro) deixam de funcionar. Para manter o painel antigo por um tempo, publique-o em outro
endereço e coloque esse endereço em `RESELLER_PORTAL_URL`.

## Sigma com usuário e senha (entrada pelo Chromium)
A entrada abre a tela de login do Sigma num Chromium da VPS, digita com 300 ms entre as teclas, espera 5 segundos e aperta o botão. Depois disso o navegador é fechado e o resto segue pela sessão aberta (`PANEL_SESSION_MINUTES`, padrão 30 minutos). Se o Sigma pedir captcha ou código em duas etapas para a pessoa resolver, a entrada para e a tela oferece o token.

Instalação na VPS, com o mesmo usuário que roda o PM2, na pasta do backend:
```
npm ci
npx playwright-core install --with-deps --only-shell chromium
pm2 restart DeltaTV-Server --update-env
```
Repita o segundo comando quando a versão do `playwright-core` mudar.

- **Backend rodando como root:** o Chromium não abre com a proteção (sandbox) ligada. O melhor é rodar o PM2 com um usuário comum. Se não der, use `PANEL_CHROMIUM_SANDBOX=off` no `.env`: funciona, mas uma página maliciosa que explorasse uma falha do Chromium teria acesso de root à VPS.
- **Ubuntu 23.10 ou mais novo:** o sistema pode bloquear a proteção também para usuário comum. O log mostra “Chromium sandboxing failed”.
- **Memória:** até 2 navegadores ao mesmo tempo; os outros pedidos esperam a vez.
- **Nginx:** deixe `proxy_read_timeout` em 90s ou mais na rota da API.
- **Testes:** `tests/integration/panel-sigma-login.test.js` precisa do Chromium instalado.

## Painel por API (`painel_api`): Sigma e qualquer outro
A VPS fala com **uma API do DeltaTV**, que entra no painel de cada revenda. Contrato em `API_PAINEL_DELTATV.md`. São dois acessos:

| Acesso | De quem é | Onde fica |
|---|---|---|
| Endereço e token da API | O dono da API cria e entrega ao DeltaTV; um só para todas as revendas | `.env`: `PANEL_API_URL` e `PANEL_API_TOKEN`. Nunca vai para a tela, o cadastro ou o relatório |
| Endereço, usuário e senha do painel | De cada revenda | Cadastro do painel, cifrado com a `ENCRYPTION_KEY` |

**Para ligar:**
1. No `.env`, preencha `PANEL_API_URL`, `PANEL_API_TOKEN` e `PANEL_API_PANELS` (os painéis que a API atende, como `Sigma,kOffice`).
2. Reinicie o backend. O log diz `[painel-api] ligado em …` ou o que está errado.
3. Libere a novidade `painel-api` em Novidades, no painel do admin. Ela começa em beta.

Sem o `PANEL_API_URL`, a opção não aparece para ninguém, nem para quem é beta.

- **Código:** `panel-api-server.js` lê a configuração; `panel-api.js` traduz os pedidos do `panel-sigma.js`. Telas, renovação por Pix e conferência são as mesmas do Sigma por token. `panel-sigma-named.js` tira o nome Sigma das mensagens.
- **Endereço da API:** completo. Sem `{rota}`, tudo vai por `POST` na mesma rota. Com `{rota}`, cada função usa a sua.
- **Senha da revenda:** vai no corpo ou em cabeçalho, nunca na URL. Mudar o painel ou o usuário pede a senha de novo.
- **Trocar a API:** ao mudar o `PANEL_API_URL`, os acessos das revendas passam a ir para o endereço novo. Use só uma API de confiança.
- **Problema na API** (token recusado, IP bloqueado, resposta que não é JSON): a revenda lê que não é a senha dela e que deve avisar o suporte. O detalhe sai no log com `[painel-api]`.
- **Sem repetição:** só o 429 é repetido. Mudança sem resposta clara relê o cliente. O mesmo pagamento manda sempre o mesmo `id_pedido`.
- **Prova da renovação:** a resposta só vale se for do mesmo cliente e se o vencimento andou o que foi pago. Se andou menos, vira "confira no painel".
- **Senha recusada:** não é tentada de novo por 5 minutos com os mesmos dados. Conferir o acesso na tela libera na hora.
- **Funções:** `conta` pode dizer em `acoes` o que a API faz; fica em `actions`, na configuração cifrada, e é atualizado ao salvar ou conferir o acesso. Também pode mandar `expires_at`, o vencimento da conta da revenda.
- **Prazo:** `PANEL_API_TIMEOUT_SECONDS` (padrão 30 para consultas e 45 para mudanças).
- **Testes:** `tests/integration/panel-api.test.js`.

## Sigma no navegador do administrador (programa local)
Roda no **computador do administrador**, não na VPS. Abre o Chrome instalado, a pessoa entra no Sigma pela janela, e a sessão fica só nesse computador (pasta `.deltatv/sigma` do usuário). O programa não pede, não lê e não envia a senha.

Precisa do Node 22 ou mais novo e do Google Chrome (ou Edge, com `--edge`). Na pasta do backend, depois de `npm ci`:
```
node src/modules/revenda-pro/sigma-local/index.js https://seu-sigma            # entra e mostra o diagnóstico
node src/modules/revenda-pro/sigma-local/index.js https://seu-sigma --mapa     # também anota as telas que você abrir
node src/modules/revenda-pro/sigma-local/index.js https://seu-sigma --ensaio USUARIO # ensaia renovar e criar teste, sem enviar
node src/modules/revenda-pro/sigma-local/index.js https://seu-sigma --esquecer # apaga a sessão deste computador
```
**Direto da página (sem programa):** a tela Painéis → Sigma no navegador entra com URL, usuário e senha e faz tudo pelo navegador da pessoa (`src/sigma-direct.js`, no revenda-DeltaTV). O servidor só guarda quem pediu, barra repetição e recebe o resultado.

- **Pedidos (`kind`):** consultas `clientes`, `testes` e `pacotes`; mudanças `renovar`, `teste`, `criar`, `editar` (nome, WhatsApp e observação), `bloquear` (`on`: bloqueia ou libera) e `apagar`. Toda mudança exige `confirm: true`.
- **Conferência:** cada mudança relê o cliente no Sigma. Sem confirmação, fica `unsure` e não é repetida sozinha.
- **Acesso salvo:** com a caixa marcada, URL, usuário e senha ficam em `sigma_accesses`, cifrados com a `ENCRYPTION_KEY`. A senha volta só para a tela da própria conta (`POST /panels/navegador/acesso/usar`), que faz o login; a VPS não entra no Sigma. Salvar, usar e apagar ficam na auditoria, sem a senha.
- **Dados pessoais:** nome, WhatsApp e observação ficam em `params` só até o pedido terminar. A senha do cliente criado fica 15 minutos na memória.

**Ligado ao Revenda Pro** (novidade `sigma-navegador`, começa em beta): em Painéis → Sigma no navegador, gere o comando e rode no computador. Nas próximas vezes basta `--conectar`, sem o código.
- **Consultas:** o programa abre a tela de clientes e lê a resposta que a própria tela recebeu. Senha, telefone e link da lista não saem do computador. A lista fica 15 minutos na memória do servidor; no banco ficam os números, quem pediu e o resultado. Com mais de um processo do backend, a lista só aparece no processo que a recebeu.
- **Sem repetição:** o mesmo pedido é um só, e há uma consulta aberta por vez. Programa que some no meio termina como falha.
- **Renovar e criar teste:** pela interface (Ações → Renovar; botões de Teste Rápido). O navegador barra toda gravação e libera uma só, com o cliente e o pacote esperados. Sucesso é o vencimento novo, ou o teste novo, lido de volta na lista.
- **"Confira no Sigma" (`unsure`):** o pedido saiu e não deu para confirmar. Nunca é repetido sozinho; renovar de novo pede uma segunda confirmação. Se a conexão cair sem nenhum byte de resposta, o próprio Chrome pode reenviar o pedido: compare o vencimento de antes e o de depois no histórico.
- **Janela do programa:** não serve para trabalhar no Sigma, porque as gravações da pessoa são barradas. Use o Chrome normal.
- **Banco:** migração `20270122000038-sigma-browser` (duas tabelas novas).
- **Testes:** `tests/integration/sigma-navegador*.test.js` e `tests/unit/sigma-operacoes.test.js` (painel simulado em `fake-sigma-tela.js`).
- **Mapa:** durante ele, o navegador barra todo pedido que não seja leitura. O arquivo `sigma-mapa-*.json` sai sem senha, sessão, endereço e conteúdo de tabelas; leia antes de mandar.
- **CAP:** roda sozinho na página. Se recusar o navegador automatizado, o programa para e diz o motivo. O navegador não se disfarça.
- **403 antes do login:** é bloqueio do servidor ou da Cloudflare do Sigma, não do CAP. Na VPS, a tela agora mostra `PANEL_BLOCKED` em vez de “captcha” ou “endereço incompatível”.
- **Testes:** `tests/unit/sigma-local.test.js` (as partes com navegador são puladas sem o Chrome).

## Sigma Integração Residencial (worker no PC de casa)

Novidade `integracao-sigma` (começa em beta), **em paralelo** ao de cima, sem tocá-lo. Um worker instalado num PC da casa da revenda (repo `integracao-sigma`) faz o login no Sigma pela conexão residencial; a VPS só orquestra e nunca entra no Sigma. Módulo: `integracao-sigma.{service,routes}.js`; migração aditiva `20270122000040-sigma-integracao` (tabelas `sigma_workers`, `sigma_panels`, `sigma_tasks`).

- **Painéis (`sigma_panels`):** cadastrados pela tela com nome, URL, usuário e senha; a credencial fica cifrada com a `ENCRYPTION_KEY` (como `iptv_panels`). A senha nunca volta ao front nem entra em log/auditoria. CRUD em `/panels/integracao-sigma/paineis`.
- **Worker (`sigma_workers`):** pareado por código de uso único (guardamos só o hash), com token próprio revogável. Rotas de chave própria em `/panels/integracao-sigma/worker` (`/parear`, `/sinal`, `/tarefa/:id/estado`, `/tarefa/:id/resultado`), montadas antes do login do painel.
- **Entrega da credencial:** no sinal de vida, a tarefa leva a credencial **decifrada** do painel, só para o worker pareado da conta, por HTTPS. A VPS não guarda sessão do Sigma.
- **Só renova quem pagou (`sigma_renewals`):** o DNS é ligado ao painel (`partner_providers.sigma_panel_id`, `PUT /paineis/:id/dns`). Pagamento confirmado de uma TV nesse DNS entra na fila; estar vencido nunca é motivo. Estados: `fila`, `enviado`, `executando`, `renovado`, `conferir`, `falhou`, `cancelado`. Regras em `sigma-fila.service.js`.
- **Renovar sozinho quem pagou (`auto_renovar`):** ligado, o executor recebe os pagos no próximo sinal. Desligado, só quando a revenda toca em “Renovar pagos agora”. `cap` é o máximo por tarefa.
- **Licença por item (`/tarefa/:id/comecar`):** vale uma vez. PC que caiu depois dela deixa `conferir` (não se repete sozinho); antes dela, volta para a fila, até 3 vezes, com 15 minutos de espera.
- **Não renova duas vezes (`base_until`, `force`):** na hora do pagamento a VPS lê o vencimento da linha no servidor IPTV. Quem renova compara antes: avançou depois do pagamento e cobre o que foi pago = `renovado`, sem gastar crédito. Avançou menos, ou a data já cobria o pagamento = `conferir`. A revenda decide em `POST /fila/:id/decidir` (`feito` ou `renovar`). A mesma regra está em `sigma-direct.js` (`alreadyRenewed`) e no executor (`jaRenovado`): mude as duas juntas.
- **Pagamento (`whatsapp_renewals.line_status`):** fica `queued` até o Sigma responder; depois `renewed`, `failed` ou `manual`, e o cliente e a revenda são avisados.
- **Tarefas (`sigma_tasks`):** `validar_login`, `sincronizar` (só lê) e `renovar`. Uma ativa por worker. O sinal `ocupado` mantém a tarefa viva; tarefa abandonada vira `erro_comunicacao`.
- **Ordem de publicação:** backend (com a migração `20270122000042`), executor e, por último, a tela.
- **Sem PC executor (padrão):** a página entra no Sigma pelo navegador da revenda (`#/sigma-navegador/:painel`, `src/sigma-direct.js`), com o acesso de `POST /paineis/:id/acesso`. Uma tentativa de login por clique. Conectada, ela renova os pagos um por vez: `POST /paineis/:id/fila/pegar` já dá a licença e `POST /fila/:id/resultado` responde. Sem clique (`auto`), só com a opção ligada e o PC executor desligado. Página fechada no meio vira `conferir` depois de 5 minutos. A sessão dura enquanto o Revenda Pro estiver aberto.
- **Abrir o painel (`POST /paineis/:id/abrir`):** com o worker online, enfileira `renovar` se houver pagos na fila, ou `sincronizar`. Com ele desligado, devolve `modo: "navegador"`.
- **Testes:** `tests/integration/sigma-fila.test.js` (do Pix à renovação) e `tests/integration/integracao-sigma.test.js` (worker simulado por HTTP). O worker em si tem testes no próprio repo, com Chromium real e Sigma simulado.

## Vencimento da ficha x painel (`due-sync.service.js`, tela `#/vencimentos`)

- **Novidade `vencimentos-painel`.** A cada 30 minutos a rotina lê no servidor da lista (`player_api`) o vencimento dos clientes com TV em DNS ligado a painel; cada cliente é lido a cada 12 h (`client_due_checks`). Diferença de 2 dias ou mais vira **um** aviso no sino, no máximo um por dia.
- **Nunca muda ficha sozinho nem mexe no painel.** `POST /due-sync/apply` relê a data e só grava se a ficha e o painel continuam como a revenda viu. `lido: true` = data recém-lida na lista do painel, ou desfazer.
- **Preso (`HOLD`):** pagou e está na fila; pagou e falta renovar no painel; cobrança em aberto. Vale também para "Atualizar junto" (renovar, editar e cortesia) em Clientes do painel. Qualquer caminho novo que copie a data do painel para a ficha deve usar `apply`.
- **Sem leitura não há comparação:** servidor fora, usuário recusado, linha sem vencimento e leitura mais antiga que a ficha, que o último pagamento ou que a última ativação.

## Gerador de banner (`banner.service.js`, tela `#/banners`)

O servidor só entrega os dados do TMDB. O banner é desenhado no navegador (canvas), então gerar imagem não usa a VPS e nada é guardado no banco. Novidade `gerador-banner`: nasce em beta e é liberada em Revenda Pro > Novidades. Precisa da chave do TMDB em Configurações Globais > TMDB.

| Rota (`/api/v1/revenda-pro`) | O que faz |
| --- | --- |
| `GET /banners/catalog?type=movie\|tv&list&page` | Listas prontas. Filme: `alta`, `cinema`, `breve`, `populares`, `avaliados`. Série: `alta`, `noar`, `populares`, `avaliados`. Também por gênero (`terror`, `comedia`, `acao`…, em `GENRES`): os mais vistos daquele gênero. |
| `GET /banners/search?type&q&page` | Busca pelo nome. |
| `GET /banners/title/:type/:id` | Sinopse, nota, gêneros, duração, classificação, fundos, cartazes e logos do título. |
| `GET /banners/image/:size/:name` | Plano B: só é usada quando o navegador não consegue abrir `image.tmdb.org`. |

- Sem limite de geração por enquanto (decisão do dono: limite só quando existir a geração de vídeo). Há só a trava contra abuso: 90 consultas e 240 imagens por minuto.
- No site: `src/banner/models.js` tem a lista dos modelos (24 de um título, 8 de vários) e os 4 formatos; o desenho fica nele, em `modelos-filme.js` e em `modelos-lista.js`. A tela é `src/pages/Banners.jsx` e `src/pages/banner/`. Modelo novo = mais um item em `SINGLE` ou `MULTI`.
- Sugestão automática (`src/banner/smart.js`): são regras nossas, no aparelho, sem IA paga. Gênero, nota, data, tamanho do nome e formato dão pontos a cada modelo; daí saem também cor, selo, botão e frase. Para mudar o gosto, ajuste a tabela `CLIMAS`. Nota abaixo de 6 não aparece no banner, a não ser que a pessoa ligue.
- Enquadramento (`src/banner/foco.js`): lê uma miniatura da imagem para achar o assunto, não cortar o personagem e escolher a melhor cena do TMDB para o formato.
- Aba Aleatório (`src/pages/banner/Sorteio.jsx`): sorteia títulos sem repetir os últimos 200, monta 4, 8 ou 12 banners sem repetir modelo e baixa tudo em um `.zip` com as legendas.
- Logo: usa sozinha a que a revenda já tem, nesta ordem: marca do painel (Configurações), app (Personalizar Sistema), foto de perfil. A da rede de cima aparece só como opção. Dá para trocar com um toque, enviar outra (fica só no aparelho, em `localStorage`) ou ficar sem logo.
- **Vídeo de 30 s** (novidade separada, `gerador-video`): botão Vídeo dentro do editor. Também é feito no aparelho da revenda, sem usar a VPS: `src/banner/video/filme.js` desenha qualquer instante (6 estilos, um título ou lista de até 7), `musica.js` compõe a trilha por síntese (sem gravação de terceiros) e `gerar.js` grava o MP4 (H.264 + AAC, com a biblioteca `mediabunny`). A qualidade se ajusta para ficar pronto em até 1 minuto: 1080p, 720p ou 540p.
- Estilo **Cinema 3D** (`tresd`): separa o personagem do fundo e move os dois em planos diferentes, com o título entre eles. O recorte também é no aparelho (`src/banner/recorte/`): dois modelos de licença livre (MODNet para pessoas, u2netp para o resto) olham a mesma foto, e quando discordam a imagem é usada com movimento normal. Os arquivos (uns 19 MB, em `src/assets/recorte/`) só baixam quando alguém escolhe esse estilo. O `motor.bin` tem que ser da mesma versão do pacote `onnxruntime-web`: ver `LICENCAS.txt` na pasta.
- **Narração** (opcional, desligada por padrão): uma voz brasileira conta o resumo por cima da música. O texto é montado por regras de português, sem IA paga (`src/banner/voz/redator.js`, no site): abertura pelo gênero (ou a frase oficial do título, ou a que a revenda escreveu), nome, resumo, nota e chamada. O resumo só usa frases completas da sinopse do TMDB, encurta em pausa natural e para antes do que entrega a história; sinopse curta ou ausente é completada com elenco, ano e temporadas. Não usa pergunta, porque a voz não sobe o tom no fim. A revenda vê o texto inteiro, pode editar o resumo e pedir "Outro texto". O resumo é falado de uma vez só; as cenas trocam nas pausas da voz, a legenda acende a palavra que está sendo dita e a música abaixa enquanto a voz fala. Há dois tipos de voz:
  - **Do aparelho** (Piper, voz CC0 em três tons): criada no aparelho da revenda, sem custo; uns 20 MB na primeira vez (`src/assets/voz/`). A pronúncia vem de `POST /banners/fala` (`banner-fala.js`), que usa o pacote `espeak-ng`, de licença GPL: fica **só no servidor**, em uma thread separada. Não coloque esse pacote no site.
  - **Naturais** (Kokoro, português do Brasil: Feminina, Masculina e Grave de cinema): criadas neste servidor. Só aparecem depois de instalar, uma vez: `npm run voz:instalar` e reiniciar a API. Baixa uns 240 MB e ocupa uns 220 MB em `modelos/narracao` (fora do git; mude com `NARRACAO_DIR` no `.env`). Quem tinha instalado a primeira versão, com sotaque de Portugal, roda o mesmo comando: ele troca. Para desligar, apague essa pasta e reinicie.
    - Uso do servidor: uns 10 segundos por vídeo, usando até 2 núcleos, e 600 MB de memória enquanto fala. Roda em um processo à parte (`banner-voz.processo.js`), com prioridade baixa e sem acesso às senhas do `.env`; fala uma de cada vez, fecha após 3 minutos parado e não abre com menos de 1 GB livre (aí a tela sugere as vozes do aparelho). O que já foi falado fica guardado em `modelos/narracao/prontas`, até 300 MB.
    - Licença: Apache 2.0, permite uso comercial, sem aviso obrigatório no vídeo.
    - Para trocar ou incluir voz, alguém precisa ouvir o sotaque antes: ver `src/modules/revenda-pro/vozes/LICENCA.txt`.
- **Texto da narração por IA** (Gemini, opcional). A chave e os ajustes ficam no painel admin, em Configurações Globais > IA (Gemini). A chave é guardada cifrada (`platform_settings`, chave `gemini`) e nenhuma resposta a devolve; `GEMINI_API_KEY` no `.env` é a reserva.
  - Caminho (`narracao-ia.js`): número do título no TMDB → Wikidata → artigo da Wikipédia em português (ou inglês) → Gemini escreve 3 versões → conferência → banco. A tela pede em `POST /banners/texto`; lista vazia = usa o texto por regras. Nenhuma falha chega à revenda.
  - **Nunca mande texto do TMDB para a IA**: os termos deles proíbem. Só os números (`externalIds`) saem de lá. O teste `narracao-ia.test.js` garante isso.
  - Spoiler: a IA recebe só a abertura do artigo e os primeiros 40% do enredo; depois, versão com sinal de final é descartada.
  - Cada título é escrito uma vez e vale para toda a rede (tabela `narration_texts`). Sem artigo, tenta de novo em 30 dias; texto ruim, em 7. Há um limite de pedidos por dia no painel (`narration_ai_usage`), que zera junto com o do Google. Cota do Google esgotada: espera 15 minutos antes de insistir.
  - Modelo "automático": o `gemini-*-flash-lite` mais novo que a chave alcança.
  - Crédito: a licença da Wikipédia (CC BY-SA) pede. Ele aparece pequeno na cena final e com o link do artigo na tela. Não remova.
  - No plano gratuito o Google pode usar o que recebe para melhorar os produtos dele. Só vai texto público da Wikipédia: nada de cliente nem de revenda.
- Antes de cada vídeo a tela chama `POST /banners/video`, que grava `revenda.video.generate` na auditoria (quem, quando, título, estilo e formato). O limite por dia entra nesse ponto: responder 429 com a mensagem já basta para a tela parar. Como o vídeo é montado no navegador, é um limite de uso normal, não uma trava contra quem mexe no código.
- O TMDB pede o crédito que aparece no fim da tela: não remova. Uso comercial da API depende de acordo com o TMDB.

## Foto dos clientes (novidade `fotos-whatsapp`)
Mostra a foto de perfil do WhatsApp em Clientes e TVs. Enquanto está em beta, só as contas beta têm. Para quem tem, já vem **ligada**; a revenda desliga em WhatsApp > Fotos dos clientes.
- Guarda só o **link** da foto (tabela `whatsapp_photos`, migration 48). A imagem vai do WhatsApp direto para o navegador. Desligar as fotos apaga os links; desconectar o número, não.
- Cada cliente é consultado **uma vez**. Depois, o link só muda quando a Evolution manda um novo (`CONTACTS_UPDATE`/`CONTACTS_UPSERT`, no mesmo webhook): a cada mensagem do cliente e quando o WhatsApp avisa que ele trocou a foto. Consulta que falhou é tentada mais duas vezes.
- O link do WhatsApp vence. Se o cliente não escrever até lá, o painel volta a mostrar as iniciais dele. O botão "Atualizar fotos" (uma vez por semana) confere todos de novo, pela mesma fila lenta.
- `POST /revenda-pro/whatsapp/photos` responde na hora com o que está guardado e põe o resto na fila. O painel manda os ids das fichas, nunca o número.
- Busca adiantada a cada 5 min (scheduler). Quem está na tela passa na frente.
- Proteção do número: uma consulta por vez; 6 a 12 s de intervalo para quem está na tela e 40 a 90 s na busca adiantada; no máximo 100 por dia por robô, sendo até 70 adiantadas. A contagem fica no banco e vale mesmo se o servidor reiniciar. Quatro falhas seguidas param a fila por 10 minutos.
- Nono dígito: tenta sem e com o 9, porque a Evolution tira o 9 sozinha.
- Teste: `tests/unit/whatsapp-photo-book.test.js` e `tests/integration/whatsapp-photos.test.js`.

## Exame do banco e limpeza do histórico
- `npm run db:backup`: backup completo em `~/backups-deltatv`, conferido no fim; guarda os 7 mais novos. Rode antes de cada `db:migrate`.
- `node scripts/db-check.mjs`: só lê. Mostra migrations pendentes, tabelas diferentes do projeto, tamanho, tabelas vazias, dados estranhos, saldo x extrato e ligações quebradas. Não mostra nome, telefone, MAC, código nem senha. Com `--detalhes`, mostra quais são os itens da parte 7 (tem dados de clientes).
- Histórico do DNS (`provider_health_events`): só mudança confirmada; uma falha isolada não gera linha.
- Limpeza diária (`src/jobs/history-cleanup.js`, 10 min depois de ligar o servidor): sessões vencidas há mais de 30 dias, cliques do Superadmin com mais de 6 meses, linhas alteradas e logins com mais de 12 meses. Ações de negócio na auditoria não são apagadas.
- Tabela nova precisa do gatilho `deltatv_row_audit` ou entrar em `NO_ROW_AUDIT` (migration 49). `tests/integration/db-structure.test.js` cobra isso.
- Ao criar migration que muda tabela ou coluna, refaça `scripts/db-check.schema.json`.

## Monitor de DNS e e-mail de queda
- Cada endereço é testado a cada 4 s (limite de 2 s). Falhou, testa de novo em 1 s; duas falhas seguidas marcam `down` e avisam as TVs. Duas respostas boas marcam a volta.
- O IP de cada domínio fica guardado entre os testes (`probe-address.js`). Sem isso, poucos domínios mortos ocupavam as vagas de consulta de nome do processo e DNS bons eram marcados como fora do ar.
- E-mail (`outage-alerts.js`): só depois de 5 min sem nenhuma resposta em todos os DNS do código; um e-mail por endereço, no máximo 1 por hora; o mesmo código só avisa de novo depois de recuperar e de 6 h. Se metade ou mais dos DNS cair junto, segura o e-mail e registra no log (internet da VPS).
- Teste: `tests/unit/dns-outage-alerts.test.js` e `tests/integration/dns-outage-alerts.test.js`.
