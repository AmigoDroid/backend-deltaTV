' App white-label: canal SOMENTE-AVISOS (queda/emergencia de DNS), adaptado do DeviceRealtimeTask do app legado.
' Roku OS 16+: roWebSocket WSS nativo. Antigos (ou API sem HTTPS): long-poll HTTPS.
' Nunca usa ws:// sem TLS. O token e o sessionToken do proprio app (lido do registro a cada conexao, pois e renovado).
' Nao envia telemetria, nao recebe comandos: o servidor fecha o canal se receber qualquer outra coisa.
sub init()
    m.top.functionName = "runTransport"
end sub

function WlNativeWebSocketSupported() as Boolean
    di = CreateObject("roDeviceInfo")
    if FindMemberFunction(di, "GetOSVersion") = invalid then return false
    version = di.GetOSVersion()
    if version = invalid or type(version) <> "roAssociativeArray" then return false
    return Val(ToText(version.major)) >= 16
end function

function WlSocketUrl() as String
    origin = DeltaWhiteLabelApiOrigin()
    if LCase(Left(origin, 8)) <> "https://" then return ""
    return "wss://" + Mid(origin, 9) + "/ws/device"
end function

sub runTransport()
    m.port = CreateObject("roMessagePort")
    m.top.observeField("stopNow", m.port)
    m.clock = CreateObject("roTimespan")
    m.clock.Mark()
    m.seq = 0
    m.unauthorized = false
    if RegRead("wl_session") = "" then
        m.top.status = "unavailable"
        return
    end if
    if WlNativeWebSocketSupported() and WlSocketUrl() <> "" then
        runNativeLoop()
    else
        runLegacyLoop(0)
    end if
    m.top.status = "stopped"
end sub

sub deliver(msg as Object)
    if ToText(msg.type) <> "check-status" then return
    m.top.notice = { type: "check-status", topic: ToText(msg.topic), scope: ToText(msg.scope), providerId: ToText(msg.providerId), message: ToText(msg.message) }
end sub

sub runNativeLoop()
    failures = 0
    while not m.top.stopNow and not m.unauthorized
        m.top.status = "connecting"
        authenticated = false
        ws = CreateObject("roWebSocket")
        if ws = invalid then exit while
        ws.SetMessagePort(m.port)
        ws.SetCertificatesFile("common:/certs/ca-bundle.crt")
        ws.SetUrl(WlSocketUrl())
        if ws.Open(2500) then
            lastBeat = m.clock.TotalMilliseconds()
            lastReply = lastBeat
            while not m.top.stopNow
                ev = wait(800, m.port)
                if type(ev) = "roWebSocketEvent" then
                    code = ev.GetType()
                    if code = 1 then
                        ' Autenticacao no primeiro frame; o token nunca vai na URL. DeltaJson preserva maiusculas das chaves.
                        ws.Send(DeltaJson([["type", "auth"], ["mode", "wl"], ["appKey", DeltaWhiteLabelAppKey()], ["token", RegRead("wl_session")], ["build", "wl1"]]))
                    else if code = 5 then
                        info = ev.GetInfo()
                        if info <> invalid then
                            msg = ParseJson(ToText(info.Text))
                            if type(msg) = "roAssociativeArray" then
                                if ToText(msg.type) = "ready" then
                                    authenticated = true
                                    m.top.status = "ready"
                                else
                                    deliver(msg)
                                end if
                            end if
                        end if
                        if authenticated then lastReply = m.clock.TotalMilliseconds()
                    else if code = 2 or code = 3 then
                        info = ev.GetInfo()
                        ' 1008 = sessao recusada (app suspenso, aparelho removido ou app sem codigo): para o canal.
                        ' A cena reinicia o canal depois da proxima renovacao de sessao bem-sucedida.
                        if info <> invalid and info.Code = 1008 and not authenticated then m.unauthorized = true
                        exit while
                    end if
                else if type(ev) = "roSGNodeEvent" then
                    if ev.GetField() = "stopNow" and m.top.stopNow then exit while
                end if
                now = m.clock.TotalMilliseconds()
                if authenticated and now - lastBeat >= 45000 then
                    ws.Send(DeltaJson([["type", "heartbeat"]]))
                    lastBeat = now
                end if
                if authenticated and now - lastReply > 95000 then exit while
                if not authenticated and now - lastBeat > 10000 then exit while
            end while
            ws.Close()
            if authenticated then failures = 0
        end if
        if m.top.stopNow or m.unauthorized then exit while
        failures = failures + 1
        ' Espera crescente com jitter: depois de reinicio do servidor milhares de TVs reconectam juntas.
        pause = 3000 + Rnd(7000)
        if failures > 2 then pause = 20000 + Rnd(20000)
        if failures > 5 then pause = 60000 + Rnd(60000)
        if failures >= 3 then
            ' Varias falhas no WSS: usa o long-poll por 4 minutos enquanto recupera.
            runLegacyLoop(240000)
            failures = 0
            if m.top.stopNow or m.unauthorized then exit while
        end if
        wait(pause, m.port)
    end while
end sub

sub runLegacyLoop(maxMillis as Integer)
    m.top.status = "legacy"
    beganAt = m.clock.TotalMilliseconds()
    failures = 0
    while not m.top.stopNow
        if maxMillis > 0 and m.clock.TotalMilliseconds() - beganAt >= maxMillis then exit while
        token = RegRead("wl_session")
        if token = "" then exit while
        url = DeltaWhiteLabelApiOrigin() + "/api/v1/client/heartbeat/realtime/poll?kind=wl&appKey=" + UrlEscape(DeltaWhiteLabelAppKey()) + "&since=" + ToText(m.seq)
        started = m.clock.TotalMilliseconds()
        response = HttpJson(url, "GET", "", token, 48000)
        if m.top.stopNow then exit while
        if response.status = 200 and type(response.data) = "roAssociativeArray" then
            failures = 0
            seq = response.data.sequence
            if seq <> invalid then m.seq = Int(Val(ToText(seq)))
            hints = response.data.hints
            if type(hints) = "roArray" then
                for each hint in hints
                    if type(hint) = "roAssociativeArray" then deliver(hint)
                end for
            end if
        else if response.status = 401 or response.status = 403 then
            m.unauthorized = true
            exit while
        else
            ' 429/503/timeout: nunca insistir rapido.
            failures = failures + 1
            delay = 5000 + Rnd(5000)
            if failures > 2 then delay = 20000 + Rnd(20000)
            if response.status = 429 or response.status = 503 then delay = 45000 + Rnd(45000)
            wait(delay, m.port)
        end if
        ' O servidor responde na hora (sem segurar a conexao): intervalo curto entre consultas.
        ' 4-6 s mantem a troca de DNS dentro de ~10 s apos o aviso, com ate ~12 consultas/min por TV.
        if response.status = 200 and m.clock.TotalMilliseconds() - started < 4000 and not m.top.stopNow then
            wait(4000 + Rnd(2000), m.port)
        end if
    end while
end sub
