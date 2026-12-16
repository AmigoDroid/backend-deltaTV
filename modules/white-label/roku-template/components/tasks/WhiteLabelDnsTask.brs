' App white-label: pede ao servidor o melhor DNS do pool do codigo do parceiro.
' A API escolhe e confirma a conta; o aviso em tempo real nunca traz URL nem credencial.
' Usuario e senha saem do registro do proprio Roku (wl_cfg) so para a verificacao; nunca vao para print/log.
sub init()
    m.top.functionName = "refreshWhiteLabelRoute"
end sub

sub refreshWhiteLabelRoute()
    result = { ok: false, changed: false, message: "" }
    p = m.top.params
    if type(p) <> "roAssociativeArray" then p = {}
    reportFailed = false
    if type(p.reportFailed) = "roBoolean" or type(p.reportFailed) = "Boolean" then reportFailed = p.reportFailed
    token = RegRead("wl_session")
    raw = RegRead("wl_cfg")
    before = invalid
    if raw <> "" then before = ParseJson(raw)
    if token = "" or type(before) <> "roAssociativeArray" then
        result.message = "Sessão não encontrada."
        m.top.result = result
        return
    end if
    user = ToText(before.username)
    password = ToText(before.password)
    if user = "" or password = "" then
        m.top.result = result
        return
    end if
    payload = DeltaJson([
        ["sessionToken", token], ["username", user], ["password", password],
        ["reportFailed", reportFailed]
    ])
    response = HttpJson(DeltaWhiteLabelPlayerUrl("route"), "POST", payload, "", 12000)
    payload = ""
    password = ""
    if response.status <> 200 or type(response.data) <> "roAssociativeArray" then
        ' Falha da API ou conta sem DNS de reserva: manter o DNS atual. Video que ainda toca nao e interrompido.
        ' A revogacao do aparelho/app e tratada pela renovacao de sessao (WhiteLabelAuthTask), nao aqui.
        result.message = response.message
        result.status = response.status
        m.top.result = result
        return
    end if
    url = ToText(response.data.baseUrl)
    if Left(url, 7) <> "http://" and Left(url, 8) <> "https://" then
        result.message = "Resposta de rota inválida."
        m.top.result = result
        return
    end if
    providerId = ToText(response.data.providerId)
    mode = ToText(response.data.mode)
    changed = ToText(before.baseUrl) <> url or ToText(before.selectedProviderId) <> providerId
    after = {}
    for each k in before
        after[k] = before[k]
    end for
    after.baseUrl = url
    after.selectedProviderId = providerId
    after.routeMode = mode
    after.at = CreateObject("roDateTime").AsSeconds()
    RegWrite("wl_cfg", FormatJson(after))
    ' O cache do catalogo e chaveado por baseUrl|usuario: so limpa quando o DNS mudou de verdade.
    if changed then
        XtClearCatalogCache()
        XtMemClear()
    end if
    result.ok = true
    result.changed = changed
    result.previousBaseUrl = ToText(before.baseUrl)
    m.top.result = result
end sub
