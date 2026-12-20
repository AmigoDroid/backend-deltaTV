# WhatsApp do Revenda Pro (Evolution API)

O chatbot do Revenda Pro conversa com o WhatsApp por meio da **Evolution API**, que roda na própria VPS,
só no endereço interno `127.0.0.1:8080`.

## 1. Subir a Evolution API (uma vez)

```bash
cd /var/www/backend-deltaTV/deploy/evolution
cp .env.example .env
nano .env            # troque AUTHENTICATION_API_KEY e EVOLUTION_DB_PASSWORD (openssl rand -hex 32)
docker compose up -d
curl -s http://127.0.0.1:8080 -H "apikey: SUA_CHAVE"   # deve responder com a versão
```

Precisa do Docker instalado (`curl -fsSL https://get.docker.com | sh`).

## 2. Ligar no backend DeltaTV

No `.env` do backend (`/var/www/backend-deltaTV/.env`):

```
EVOLUTION_API_URL=http://127.0.0.1:8080
EVOLUTION_API_KEY=<a mesma AUTHENTICATION_API_KEY>
# opcional: endereço público por onde a Evolution avisa as mensagens (padrão: PUBLIC_BASE_URL)
# WHATSAPP_WEBHOOK_BASE=https://api.deltatv.com.br
```

Depois: `pm2 restart DeltaTV-Server --update-env`.

## 3. Cada revenda conecta o próprio número

Revenda Pro → **WhatsApp** → **Conectar WhatsApp** → no celular: WhatsApp → Aparelhos conectados → Conectar aparelho → ler o QR.

## Cuidados para não perder o número

- O bot **só responde** quem chamou; não dispara mensagens em massa.
- Use um número que já tenha histórico de conversas (número novo tem mais risco de bloqueio).
- Se o número cair, o painel avisa no sino e basta ler o QR de novo.
