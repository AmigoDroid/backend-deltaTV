' Avisa o servidor que o cliente EXCLUIU listas neste aparelho (a exclusao tambem aparece no painel).
' POST /client/lists/<activationId>/remove com a sessao da propria lista excluida (ou, se ela venceu, renovada
' com o refresh token dela). A TV ja esqueceu a lista localmente; aqui so se confirma no servidor.
'
' params: { items: [{ activationId, accessToken, refreshToken, attempts }] }
' result: { done: [activationId], remaining: [{ activationId, accessToken, refreshToken, attempts }] }
'   done      = servidor confirmou (200) ou a lista/sessao nao existe mais (404/401 apos renovar) -> nada a repetir
'   remaining = falha temporaria (sem rede, 5xx): tenta de novo depois, com tokens eventualmente renovados
sub init()
    m.top.functionName = "removeLists"
end sub

sub removeLists()
    p = m.top.params
    res = { done: [], remaining: [] }
    if p = invalid then
        m.top.result = res
        return
    end if
    if p.items = invalid or not DeltaServerConfigured() then
        m.top.result = res
        return
    end if
    if type(p.items) <> "roArray" then
        m.top.result = res
        return
    end if
    installationId = ToText(DeltaGetIdentity().installationId)
    for each it in p.items
        aid = ToText(it.activationId)
        if aid <> "" then
            outcome = removeOne(aid, ToText(it.accessToken), ToText(it.refreshToken), installationId)
            if outcome.finished then
                res.done.push(aid)
            else
                attempts = 0
                if it.attempts <> invalid then attempts = Int(Val(ToText(it.attempts)))
                res.remaining.push({ activationId: aid, accessToken: outcome.accessToken, refreshToken: outcome.refreshToken, attempts: attempts + 1 })
            end if
        end if
    end for
    m.top.result = res
end sub

function removeOne(aid as String, accessToken as String, refreshToken as String, installationId as String) as Object
    out = { finished: false, accessToken: accessToken, refreshToken: refreshToken }
    status = -1
    if accessToken <> "" then status = postRemove(aid, accessToken)
    if (status = 401 or accessToken = "") and refreshToken <> "" then
        tokens = refreshSession(refreshToken, installationId)
        if tokens.status = 200 then
            out.accessToken = tokens.accessToken
            out.refreshToken = tokens.refreshToken
            status = postRemove(aid, tokens.accessToken)
        else if tokens.status = 401 or tokens.status = 403 or tokens.status = 404 then
            ' sessao ja invalida no servidor (lista revogada/removida): nada mais a fazer
            out.finished = true
            return out
        else
            return out
        end if
    end if
    ' 200 = removida (ou ja removida); 404/403 = lista nao existe mais para este aparelho; 401 = sessao morta
    if status = 200 or status = 404 or status = 403 or status = 401 then out.finished = true
    return out
end function

function postRemove(aid as String, accessToken as String) as Integer
    r = taskPost(DeltaListRemoveUrl(aid), "{}", accessToken)
    return r.status
end function

function refreshSession(refreshToken as String, installationId as String) as Object
    out = { status: -1, accessToken: "", refreshToken: "" }
    body = DeltaJson([["refreshToken", refreshToken], ["installationId", installationId]])
    r = taskPost(DeltaRefreshUrl(), body, "")
    out.status = r.status
    if r.status = 200 and r.data <> invalid and type(r.data) = "roAssociativeArray" then
        t = r.data.tokens
        if r.data.allowed = true and t <> invalid and type(t) = "roAssociativeArray" then
            out.accessToken = ToText(t.accessToken)
            out.refreshToken = ToText(t.refreshToken)
        end if
        if out.accessToken = "" or out.refreshToken = "" then out.status = 401
    end if
    return out
end function

function taskPost(url as String, body as String, accessToken as String) as Object
    result = { status: -1, data: invalid }
    transfer = CreateObject("roUrlTransfer")
    port = CreateObject("roMessagePort")
    transfer.SetMessagePort(port)
    transfer.SetUrl(url)
    transfer.SetCertificatesFile("common:/certs/ca-bundle.crt")
    transfer.AddHeader("Accept", "application/json")
    transfer.AddHeader("Content-Type", "application/json")
    if accessToken <> "" then transfer.AddHeader("Authorization", "Bearer " + accessToken)
    transfer.RetainBodyOnError(true)
    transfer.EnableEncodings(true)
    if not transfer.AsyncPostFromString(body) then return result
    event = wait(15000, port)
    if type(event) <> "roUrlEvent" then
        transfer.AsyncCancel()
        return result
    end if
    result.status = event.GetResponseCode()
    result.data = ParseJson(event.GetString())
    return result
end function
