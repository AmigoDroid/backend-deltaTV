# Painel de Revenda (serviço novo)

API própria em `/api/v1/revenda`. As revendas de licença já existentes (`/api/v1/partner`) continuam como antes.
As telas (frontend) não fazem parte deste projeto: este documento é o que o frontend precisa chamar.

## Instalação
1. Faça backup do banco.
2. Copie os arquivos para o projeto.
3. `npm run db:migrate` (migrações `20270121000001` e `20270121000002`; só adicionam, não apagam dados).
   Confira `RESELLER_PORTAL_URL`: é o endereço usado no link de convite.
4. Reinicie a API.
5. Como Superadmin, preencha o contato do suporte (`PUT /api/v1/admin/revenda/settings`).
6. Se o painel ficar em um domínio novo, inclua-o em `CORS_ORIGINS`.

## Superadmin (`/api/v1/admin/revenda`)
| Rota | Corpo | Para quê |
|---|---|---|
| GET /settings | | Ver as regras |
| PUT /settings | `priceCents`, `trialDays`, `trialClientLimit`, `graceDays` (0 a 27), `supportContact` | Editar (só Superadmin) |
| GET /masters | `?page=&pageSize=` | Listar Masters |
| POST /masters | `name`, `email`, `password` (12+), `phone?`, `months` (0 = teste) | Criar primeiro Master |
| POST /accounts/:id/grant-months | `months` | Liberar meses sem crédito (pagamento por fora ou cortesia) |

Para dar créditos a um Master: `POST /api/v1/admin/credits/wallets/:id/adjust` `{ "delta": 10, "note": "..." }`.

## Admin de rede (`/api/v1/admin/workspace/revenda`)
`GET /masters` e `POST /masters` (somente teste, `months: 0`). Exige as permissões `network:resellers:read` /
`network:resellers:write` e respeita o limite `maxResellers` do Admin.

## Painel de Revenda (`/api/v1/revenda`)
Login: `POST /api/v1/auth/login` com `"audience": "partner"`. Se o login devolver `panelService: true` no usuário,
o frontend deve abrir o Painel de Revenda (essa conta não acessa o painel do parceiro).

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
