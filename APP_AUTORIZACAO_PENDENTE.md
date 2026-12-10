# Apps próprios que se anunciam e aguardam autorização

## Fluxo
1. O app abre e chama `POST /api/v1/player-apps/:appKey/hello`. Se o `appKey` é novo, o servidor cria o app como **pending** (sem parceiro).
2. No painel admin: **Aplicativos white-label → Aguardando autorização** (com contador e atualização em tempo real).
3. O superadmin clica **Autorizar**, escolhe o **parceiro**, o plano de aparelhos e se é sem mensalidade.
4. O **parceiro** cadastra os servidores (DNS) do app (`/partner/white-label/:id/servers`, já existente).
5. O cliente entra só com **usuário e senha** (`/activate`); o servidor testa a conta nos DNS do parceiro. Nada é gravado.

## Regra do plano
- O plano do parceiro manda: precisa ter vaga de app (`maxApps`). As vagas são **um único pool** com os "Apps da plataforma".
- Sem vaga, a autorização falha com `APP_PLAN_NOT_SUPPORTED` e o app continua pendente.
- **Somente o superadmin** pode marcar *Passar por cima do plano* (`overridePlan`). Esse app não consome vaga e não é bloqueado se o plano mudar.
- Apps sem override são rechecados em `/activate` e em `/session`: se o parceiro for rebaixado para um plano sem apps, o app para.
- Apps **já existentes** na migration viram `plan_override = true` (nada em produção para de funcionar). Para submeter um deles à regra, desmarque "Liberar por fora do plano" em *Editar plano*.

## Contrato para o app da TV
`POST /api/v1/player-apps/:appKey/hello`  — corpo: `{ "platform": "androidtv|samsung|lg|roku|web|other", "appName": "opcional" }`
Cabeçalho opcional: `X-App-Registration-Key: <WL_REGISTRATION_KEY>`

Resposta: `{ state, authorized, hasServers, name, message }`

| state | O que o app mostra |
|---|---|
| `pending` | "Aguardando autorização" (tentar de novo depois) |
| `rejected` | "Aplicativo não autorizado" |
| `active` e `hasServers=false` | "Aguardando o responsável configurar os servidores" |
| `active` e `hasServers=true` | tela de usuário e senha |
| `payment_required`, `owner_inactive`, `suspended` | "Aplicativo indisponível" |

`POST /:appKey/activate` com `{ installationId, platform, username, password }` devolve `selectedBaseUrl`, `servers[]`, `sessionToken`.
Erros 403/503: `APP_PENDING_AUTHORIZATION`, `APP_REJECTED`, `APP_PLAN_NOT_SUPPORTED`, `APP_SUBSCRIPTION_INACTIVE`, `NO_SERVERS`, `XTREAM_INVALID`, `DEVICE_REVOKED`.
`/activate` com `appKey` desconhecido também registra o app como pendente.
Renovação: `POST /:appKey/session` `{ sessionToken }` a cada ~5 min.

## Variáveis de ambiente (opcionais)
- `WL_REGISTRATION_KEY` — segredo embutido no app. Sem ele, qualquer `appKey` novo vira pendente. É um freio contra spam, não um segredo forte (fica dentro do app).
- `WL_MAX_PENDING_APPS` — teto de pendentes simultâneos (padrão 100). Há ainda limite de 20 registros por hora por IP.

## Aplicar
1. Backend: `npm run db:migrate` (migration `20270117000001`) e reiniciar.
2. Painel: `npm run build` e publicar o `dist`.
3. (Opcional) rodar o teste: `npm i --no-save --legacy-peer-deps @electric-sql/pglite-socket` e `NODE_ENV=test node --test tests/white-label-authorization/authorization.test.js`.

## Fora deste pacote
- A tela do **portal do parceiro** não veio nos zips; o backend dele já expõe `/partner/white-label/:id/servers`.
- Apps recusados ficam na tabela (não há limpeza automática).
