# DeltaTV no Media Station X

Configure no MSX o parâmetro de início:

`menu:https://x.deltatv.com.br/msx/menu.json`

A interface é servida pelo backend DeltaTV na raiz `/` do domínio `x.deltatv.com.br` (e também em `/msx/`). O login usa código do parceiro + usuário + senha. A identidade do aparelho é um UUID persistido localmente no armazenamento do navegador do MSX; o backend deriva dele um MAC virtual com prefixo `webtv-` para reutilizar o fluxo de ativação existente.

A API de integração fica em `/api/v1/msx`. As credenciais Xtream permanecem no backend; o cliente recebe somente páginas de catálogo e URLs temporárias do gateway DeltaTV.


## Domínio dedicado

O domínio `x.deltatv.com.br` deve apontar para o mesmo backend Node do DeltaTV por meio de um virtual host Nginx com proxy para `127.0.0.1:3000`. O app usa caminhos relativos para `/api/v1/msx`, portanto o proxy precisa encaminhar também essas rotas para o mesmo backend. A API de reprodução continua usando `env.publicBaseUrl` do backend.
