# DeltaTV no Media Station X

Start parameter (MSX → Configurações → Start Parameter → Setup): host `x.deltatv.com.br`, com o *security lock* (HTTPS) ligado.
`start.json` aponta para `menu:https://x.deltatv.com.br/msx/menu.json`; o app/player abre por `link:http://x.deltatv.com.br/`.

- **Login e catálogo**: API do DeltaTV (`/api/v1/msx`: `/login`, `/session/refresh`, `/me`, `/xtream`, `/api`). `/api` é um relay somente-leitura do `player_api.php` (sem CORS no aparelho).
- **Reprodução**: direta no provedor, em ordem: player nativo → hls.js → mpegts.js (`vendor/`, Apache-2.0). hls.js/mpegts.js exigem CORS do provedor.
- Código em ES5 de propósito (navegadores de TV antigos).
