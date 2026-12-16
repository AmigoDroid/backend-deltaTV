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

## Painel de Revenda (`/api/v1/revenda-pro`)
Login: `POST /api/v1/auth/login` com `"audience": "partner"`; o usuário vem com `panelService: true`. Essa conta não acessa o painel do parceiro nem o da revenda antiga.

- `GET /me`: tipo, plano, situação (`trial`, `active`, `grace`, `disabled`), datas, créditos, limite, preço, suporte.
- `GET /dashboard`
- `GET|POST /providers`, `PATCH|DELETE /providers/:providerId`
- `GET|POST /codes`, `PATCH|DELETE /codes/:id`, `POST /codes/:id/revoke` (um DNS por código: `providerId`)
- `GET /devices`, `GET /devices/:id`, `POST /devices/:id/block|unblock|revoke`, `DELETE /devices/:id`, listas em `/devices/:id/lists`
- `/clients` (mesmas rotas de clientes do painel do parceiro)
- `GET /resellers`
- `GET /invite` (link de convite da Master), `POST /invite/rotate` (gera outro e invalida o anterior)
- `POST /resellers/:id/make-master`
- `POST /mac/configure` (ativar pelo MAC com código de parceiro), `POST /devices/bulk-revoke|bulk-delete`
- `POST /resellers`: `name`, `email`, `password`, `phone?`, `role` (`reseller` ou `master`), `months` (0 = teste)
- `POST /resellers/:id/renew`: `months`, `idempotencyKey` (UUID novo por clique)
- `POST /resellers/:id/transfer-credits` ("Repassar créditos"): `quantity`, `idempotencyKey`
- `POST /renew`: Master renova o próprio painel (`months`, `idempotencyKey`)
- `GET /credits`, `POST /credits` `{ "credits": 2 }` (gera Pix), `GET /credits/charges/:id`
- `/notifications`, `/help`

## Cadastro pelo link de convite (público)
Link: `RESELLER_PORTAL_URL/#cadastro?convite=rv_...`. A conta entra na rede de quem convidou, como revenda em teste.
`POST /api/v1/auth/revenda-invite/verify` e `POST /api/v1/auth/revenda-invite/register`.

Painel desativado: só `/me`, `/credits` e `/renew` respondem; o resto devolve `PANEL_DISABLED`.
