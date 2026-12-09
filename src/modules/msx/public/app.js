(function () {
  "use strict";
  /* DeltaTV MSX. Login/licença e catálogo pela API do DeltaTV (relay somente-leitura do painel Xtream, sem CORS no aparelho);
     a REPRODUÇÃO é direta no provedor: <video> nativo -> hls.js -> mpegts.js, com diagnóstico na tela. ES5 de propósito (navegadores de TV antigos). */
  var API = "/api/v1/msx", KEY = "deltatv-msx-session-v1", PAGE = 60;
  var $ = function (id) { return document.getElementById(id); };
  var S = { auth: load(), cfg: null, kind: "movie", screen: "login", pane: "home", cats: [], catId: null, rows: [], shown: 0, mem: {}, series: null, seasons: null, from: "cat", cands: [], ci: 0 };

  /* ---------- utilidades ---------- */
  function load() { try { return JSON.parse(localStorage.getItem(KEY) || "null"); } catch (_) { return null; } }
  function save(v) { S.auth = v; try { if (v) localStorage.setItem(KEY, JSON.stringify(v)); else localStorage.removeItem(KEY); } catch (_) {} }
  function deviceId() {
    var k = "deltatv-msx-device-v1", v = null; try { v = localStorage.getItem(k); } catch (_) {}
    if (v) return v;
    v = "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, function (c) { var r = Math.random() * 16 | 0; return (c === "x" ? r : (r & 3 | 8)).toString(16); });
    try { localStorage.setItem(k, v); } catch (_) {} return v;
  }
  function h(tag, cls, txt) { var e = document.createElement(tag); if (cls) e.className = cls; if (txt != null) e.textContent = txt; return e; }
  function notice(m) { var n = $("notice"); n.textContent = m; n.style.display = "block"; setTimeout(function () { n.style.display = "none"; }, 3200); }
  /* o MSX só fala HTTP: imagens vindas do provedor/TMDB são trazidas para http:// (se falharem, aparece o visual de reserva) */
  function http(u) { u = String(u || "").trim(); if (/^\/\//.test(u)) u = "http:" + u; return /^https?:\/\//i.test(u) ? u.replace(/^https:/i, "http:") : ""; }
  function initials(t) { var w = String(t || "").replace(/[^A-Za-zÀ-ÿ0-9 ]/g, " ").trim().split(/\s+/); return ((w[0] || "?").charAt(0) + (w.length > 1 ? w[1].charAt(0) : "")).toUpperCase(); }
  function ajax(method, url, body, headers) {
    return new Promise(function (ok, no) {
      var x = new XMLHttpRequest(); x.open(method, url, true); x.timeout = 45000;
      Object.keys(headers || {}).forEach(function (k) { x.setRequestHeader(k, headers[k]); });
      x.onload = function () { var d = null; try { d = JSON.parse(x.responseText); } catch (_) {} ok({ status: x.status, data: d }); };
      x.onerror = x.ontimeout = function () { no(new Error("Sem conexão.")); };
      x.send(body || null);
    });
  }

  /* ---------- API DeltaTV (login, sessão e conexão com o provedor) ---------- */
  function api(path, opt) {
    opt = opt || {}; var hd = { "Content-Type": "application/json" };
    if (S.auth && S.auth.accessToken) hd.Authorization = "Bearer " + S.auth.accessToken;
    return ajax(opt.method || "GET", API + path, opt.body ? JSON.stringify(opt.body) : null, hd).then(function (r) {
      if (r.status === 204) return null;
      if (r.status >= 400) { var e = new Error((r.data && r.data.message) || "Não foi possível concluir a operação."); e.status = r.status; throw e; }
      return r.data;
    });
  }
  function refresh() {
    if (!S.auth || !S.auth.refreshToken) return Promise.reject(new Error("Sessão ausente"));
    return ajax("POST", API + "/session/refresh", JSON.stringify({ refreshToken: S.auth.refreshToken, installationId: S.auth.installationId }), { "Content-Type": "application/json" }).then(function (r) {
      if (r.status >= 400) throw new Error((r.data && r.data.message) || "Sessão expirada");
      S.auth.accessToken = r.data.tokens.accessToken; S.auth.refreshToken = r.data.tokens.refreshToken; save(S.auth);
    });
  }
  function authed(path) { return api(path).catch(function (e) { if (e.status !== 401) throw e; return refresh().then(function () { return api(path); }); }); }

  /* ---------- catálogo Xtream (via relay da API: painéis quase nunca liberam CORS para navegador) ---------- */
  function px(action, extra, tries) {
    tries = tries || 2;
    return authed("/api?action=" + action + (extra || "")).catch(function (e) {
      if (e.status && e.status < 500) throw e; /* 4xx não adianta repetir */
      if (tries > 1) return new Promise(function (ok) { setTimeout(ok, 500); }).then(function () { return px(action, extra, tries - 1); });
      throw new Error(e.status ? e.message : "Não foi possível consultar o servidor.");
    });
  }
  var ACT = { live: ["get_live_categories", "get_live_streams"], movie: ["get_vod_categories", "get_vod_streams"], series: ["get_series_categories", "get_series"] };
  function getCats(kind) {
    var k = "c" + kind; if (S.mem[k]) return Promise.resolve(S.mem[k]);
    return px(ACT[kind][0]).then(function (a) {
      var o = (Array.isArray(a) ? a : []).filter(function (c) { return c && c.category_id != null; }).map(function (c) { return { id: String(c.category_id), name: String(c.category_name || "") }; });
      return (S.mem[k] = o);
    });
  }
  function getItems(kind, cid) {
    var k = "i" + kind + "_" + cid; if (S.mem[k]) return Promise.resolve(S.mem[k]);
    return px(ACT[kind][1], "&category_id=" + encodeURIComponent(cid)).then(function (a) {
      var o = [];
      (Array.isArray(a) ? a : []).forEach(function (s) {
        if (!s) return;
        if (kind === "series") { if (s.series_id != null) o.push({ id: String(s.series_id), title: String(s.name || ""), logo: s.cover }); }
        else if (s.stream_id != null) o.push({ id: String(s.stream_id), title: String(s.name || ""), logo: s.stream_icon, ext: kind === "movie" ? String(s.container_extension || "mp4").toLowerCase() : "" });
      });
      return (S.mem[k] = o);
    });
  }
  function getEpisodes(sid) {
    var k = "e" + sid; if (S.mem[k]) return Promise.resolve(S.mem[k]);
    return px("get_series_info", "&series_id=" + encodeURIComponent(sid)).then(function (d) {
      var flat = [], eps = d && d.episodes;
      function add(list, fb) { if (!Array.isArray(list)) return; list.forEach(function (e) { if (e && e.id != null) flat.push({ id: String(e.id), season: e.season != null ? parseInt(e.season, 10) || 0 : fb, num: parseInt(e.episode_num, 10) || 0, title: String(e.title || ""), ext: String(e.container_extension || "mp4").toLowerCase() }); }); }
      if (Array.isArray(eps)) eps.forEach(function (g, i) { add(g, i + 1); });
      else if (eps && typeof eps === "object") Object.keys(eps).forEach(function (s) { add(eps[s], parseInt(s, 10) || 0); });
      return (S.mem[k] = flat);
    });
  }
  /* a página aberta por https só consegue tocar provedor https (conteúdo misto); por http usa-se http */
  function streamBase() { var c = S.cfg; return (location.protocol === "https:" && /^https:/i.test(c.originalBaseUrl || "")) ? c.originalBaseUrl : c.baseUrl; }
  function kindOf(ext) { ext = String(ext || "").toLowerCase(); return ext === "m3u8" ? "hls" : ext === "ts" ? "ts" : "file"; }
  function streamUrl(section, id, ext) { var c = S.cfg; return streamBase() + "/" + section + "/" + encodeURIComponent(c.username) + "/" + encodeURIComponent(c.password) + "/" + id + "." + ext; }

  /* ---------- telas ---------- */
  var SCREENS = ["login", "main", "cat", "live", "player"];
  function show(id) { S.screen = id; SCREENS.forEach(function (n) { $(n).classList.toggle("hidden", n !== id); }); }
  function fit() { var s = Math.min(window.innerWidth / 1280, window.innerHeight / 720), st = $("stage"); st.style.transform = "scale(" + s + ")"; st.style.left = (window.innerWidth - 1280 * s) / 2 + "px"; st.style.top = (window.innerHeight - 720 * s) / 2 + "px"; }

  var ICON = {
    home: '<path d="M3 11l9-8 9 8M5 10v10h5v-6h4v6h5V10"/>', live: '<rect x="3" y="5" width="18" height="12" rx="2"/><path d="M8 21h8M12 17v4"/>',
    movie: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 9h18M8 4v5M16 4v5"/>', series: '<path d="M4 7h16v12H4zM8 3l4 4 4-4"/>',
    gear: '<circle cx="12" cy="12" r="3"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3M5 5l2 2M17 17l2 2M19 5l-2 2M7 17l-2 2"/>'
  };
  function svg(name) { return '<svg viewBox="0 0 24 24" aria-hidden="true">' + ICON[name] + "</svg>"; }
  var NAV = [["home", "Início"], ["live", "TV ao vivo"], ["movie", "Filmes"], ["series", "Séries"], ["gear", "Configurações"]];
  function buildNav() {
    var nav = $("nav"); nav.innerHTML = "";
    NAV.forEach(function (n) {
      var b = h("button", "f"); b.type = "button"; b.setAttribute("data-k", n[0]); b.innerHTML = svg(n[0]) + "<span>" + n[1] + "</span>";
      b.onclick = function () { if (n[0] === "home" || n[0] === "gear") setPane(n[0] === "gear" ? "settings" : "home"); else openKind(n[0]); };
      nav.appendChild(b);
    });
  }
  function setPane(p) {
    S.pane = p; show("main"); $("home").classList.toggle("hidden", p !== "home"); $("settings").classList.toggle("hidden", p !== "settings");
    Array.prototype.forEach.call($("nav").children, function (b) { var k = b.getAttribute("data-k"); b.classList.toggle("on", (p === "home" && k === "home") || (p === "settings" && k === "gear")); });
    focusSoon(p === "home" ? $("cards").firstChild : $("exit-msx"));
  }

  /* início: banner rotativo + 3 cartões (igual ao Roku) */
  var SLIDES = [
    ["hero0.jpg", "DELTA TV", "Bem-vindo ao Delta TV", "Seu entretenimento em um só lugar."], ["hero1.jpg", "AO VIVO", "TV ao vivo", "Seus canais favoritos, a qualquer hora."],
    ["hero2.jpg", "FILMES", "Cinema na sua sala", "Explore o catálogo completo."], ["hero3.jpg", "SÉRIES", "Maratone suas séries", "Continue de onde parou."]
  ];
  var CARDS = [["live", "TV ao vivo", "Assista aos canais", "#b9a6ff", 36], ["movie", "Filmes", "Explore o catálogo", "#7fb3ff", 360], ["series", "Séries", "Suas séries favoritas", "#f08cff", 683]];
  var slide = 0;
  function showSlide(i) {
    slide = i % SLIDES.length; var s = SLIDES[slide];
    $("hero").style.backgroundImage = "url(/img/" + s[0] + ")"; $("h-kicker").textContent = s[1]; $("h-title").textContent = s[2]; $("h-sub").textContent = s[3];
    Array.prototype.forEach.call($("dots").children, function (d, n) { d.className = n === slide ? "on" : ""; });
  }
  function buildHome() {
    var d = $("dots"); d.innerHTML = ""; SLIDES.forEach(function () { d.appendChild(document.createElement("i")); });
    var c = $("cards"); c.innerHTML = "";
    CARDS.forEach(function (k, i) {
      var b = h("button", "card f"); b.type = "button"; b.style.left = k[4] + "px"; b.style.backgroundImage = "url(/img/card" + i + ".png)"; b.style.color = k[3];
      b.innerHTML = svg(k[0]) + "<b style='color:#fff'>" + k[1] + "</b><small>" + k[2] + "</small><em style='color:#fff'>›</em>"; b.onclick = function () { openKind(k[0]); }; c.appendChild(b);
    });
    showSlide(0); if (!buildHome.t) buildHome.t = setInterval(function () { if (S.screen === "main" && S.pane === "home") showSlide(slide + 1); }, 7000);
  }

  /* filmes / séries / ao vivo */
  function catButton(c, on, fn) { var b = h("button", "cat f" + (on ? " on" : ""), c.name); b.type = "button"; b.onclick = function () { fn(c, b); }; return b; }
  function openKind(kind) {
    if (!S.cfg) { notice("Conexão com o provedor indisponível."); return; }
    S.kind = kind; S.series = null; S.seasons = null; S.catId = null;
    var live = kind === "live"; show(live ? "live" : "cat");
    var box = live ? $("lcats") : $("cats"), empty = live ? $("live-empty") : $("cat-empty");
    box.innerHTML = ""; empty.textContent = "Carregando..."; (live ? $("chans") : $("grid")).innerHTML = "";
    if (!live) { $("cat-title").textContent = kind === "movie" ? "Filmes" : "Séries"; $("grid-title").textContent = ""; $("grid-count").textContent = ""; }
    getCats(kind).then(function (cats) {
      S.cats = cats; empty.textContent = cats.length ? "" : "Nenhuma categoria encontrada.";
      (live ? $("live-count") : $("cat-count")).textContent = cats.length + (cats.length === 1 ? " categoria" : " categorias");
      cats.forEach(function (c, i) { box.appendChild(catButton(c, i === 0, function (cc, b) { Array.prototype.forEach.call(box.children, function (x) { x.classList.remove("on"); }); b.classList.add("on"); loadCat(cc.id, cc.name); })); });
      if (cats.length) { loadCat(cats[0].id, cats[0].name); focusSoon(box.firstChild); }
    }).catch(function (e) { empty.textContent = e.message; });
  }
  function loadCat(cid, name) {
    S.catId = cid; var live = S.kind === "live", empty = live ? $("live-empty") : $("cat-empty");
    (live ? $("chans") : $("grid")).innerHTML = ""; empty.textContent = "Carregando...";
    if (!live) { $("grid-title").textContent = name; $("grid-count").textContent = ""; }
    getItems(S.kind, cid).then(function (rows) {
      if (S.catId !== cid) return; S.rows = rows; S.shown = 0; empty.textContent = rows.length ? "" : "Nenhum conteúdo nesta categoria.";
      if (!live) $("grid-count").textContent = rows.length + (rows.length === 1 ? " item" : " itens"); else if (rows[0]) preview(rows[0]);
      more();
    }).catch(function (e) { empty.textContent = e.message; });
  }
  function logo(box, src, ph) {
    var u = http(src); if (!u) { ph(); return; }
    var img = document.createElement("img"); img.alt = ""; img.setAttribute("referrerpolicy", "no-referrer"); img.onerror = function () { if (img.parentNode) img.parentNode.removeChild(img); ph(); }; img.src = u; box.appendChild(img);
  }
  function more() {
    var live = S.kind === "live", host = live ? $("chans") : $("grid"), old = host.querySelector(".more"); if (old) host.removeChild(old);
    S.rows.slice(S.shown, S.shown + PAGE).forEach(function (it) { host.appendChild(live ? chanRow(it) : poster(it)); }); S.shown += PAGE;
    if (S.shown < S.rows.length) { var b = h("button", "btn more f", "Carregar mais"); b.type = "button"; b.onclick = function () { more(); var n = host.children[S.shown - PAGE]; if (n) n.focus(); }; host.appendChild(b); }
  }
  function poster(it) {
    var b = h("button", "poster f"), art = h("span", "art"), ph = h("b", "", initials(it.title)); b.type = "button"; art.appendChild(ph); logo(art, it.logo, function () {});
    b.appendChild(art); b.appendChild(h("strong", "", it.title));
    b.onclick = function () { if (S.kind === "series") openSeries(it); else play(it.title, [cand("movie", it.id, it.ext || "mp4")], "cat", false); };
    return b;
  }
  function chanRow(it) {
    var b = h("button", "chan f"), lg = h("span", "lg", initials(it.title)); b.type = "button";
    logo(lg, it.logo, function () {}); b.appendChild(lg); b.appendChild(h("span", "", it.title));
    b.onfocus = function () { preview(it); }; b.onclick = function () { playLive(it); }; return b;
  }
  function preview(it) {
    var art = $("pv-art"); art.innerHTML = ""; art.textContent = initials(it.title); logo(art, it.logo, function () {});
    $("pv-name").textContent = it.title; $("pv-play").onclick = function () { playLive(it); };
  }
  function cand(section, id, ext) { return { url: streamUrl(section, id, ext), kind: kindOf(ext) }; }
  function playLive(it) { play(it.title, [cand("live", it.id, "m3u8"), cand("live", it.id, "ts")], "live", true); }

  /* séries: temporadas na lateral, episódios na grade */
  function openSeries(s) {
    getEpisodes(s.id).then(function (eps) {
      if (!eps.length) { notice("Nenhum episódio disponível."); return; }
      var nums = []; eps.forEach(function (e) { if (nums.indexOf(e.season) < 0) nums.push(e.season); }); nums.sort(function (a, b) { return a - b; });
      S.series = s; S.seasons = nums; $("cat-title").textContent = s.title; $("cat-count").textContent = nums.length + (nums.length === 1 ? " temporada" : " temporadas");
      var box = $("cats"); box.innerHTML = "";
      nums.forEach(function (n, i) { box.appendChild(catButton({ name: "Temporada " + n }, i === 0, function (_c, b) { Array.prototype.forEach.call(box.children, function (x) { x.classList.remove("on"); }); b.classList.add("on"); showEpisodes(s, eps, n); })); });
      showEpisodes(s, eps, nums[0]); focusSoon(box.firstChild);
    }).catch(function (e) { notice(e.message); });
  }
  function showEpisodes(s, eps, season) {
    var g = $("grid"); g.innerHTML = ""; $("grid-title").textContent = s.title + " · Temporada " + season;
    var list = eps.filter(function (e) { return e.season === season; }).sort(function (a, b) { return a.num - b.num; });
    $("grid-count").textContent = list.length + (list.length === 1 ? " episódio" : " episódios");
    list.forEach(function (e) {
      var b = h("button", "poster ep f"), art = h("span", "art", "E" + (e.num || "")); b.type = "button"; b.appendChild(art); b.appendChild(h("strong", "", e.title || "Episódio " + e.num));
      b.onclick = function () { play(s.title + " · T" + season + " E" + e.num, [cand("series", e.id, e.ext)], "cat", false); }; g.appendChild(b);
    });
    var f = g.firstChild; if (f) f.focus();
  }
  function leaveSeries() { S.series = null; S.seasons = null; openKind("series"); }

  /* player: tenta, em ordem, o motor nativo do aparelho, hls.js (HLS por MSE) e mpegts.js (TS por MSE).
     hls.js/mpegts.js leem o stream por XHR/fetch, então só funcionam se o provedor liberar CORS; o nativo não precisa. */
  var PL = { tok: 0, timer: null, hls: null, ts: null, q: [], log: [], live: false, blocked: false, idle: null };
  function nat(type) { try { return !!document.createElement("video").canPlayType(type); } catch (_) { return false; } }
  function hlsOk() { try { return !!(window.Hls && window.Hls.isSupported()); } catch (_) { return false; } }
  function tsOk() { try { return !!(window.mpegts && window.mpegts.isSupported()); } catch (_) { return false; } }
  function status(t) { $("player-status").textContent = t || ""; }
  function killEngines() {
    clearTimeout(PL.timer); PL.timer = null;
    if (PL.hls) { try { PL.hls.destroy(); } catch (_) {} PL.hls = null; }
    if (PL.ts) { try { PL.ts.pause(); PL.ts.unload(); PL.ts.detachMediaElement(); PL.ts.destroy(); } catch (_) {} PL.ts = null; }
  }
  function buildQueue(cands) {
    var q = [];
    cands.forEach(function (c) {
      var N = { label: "nativo", run: runNative, url: c.url };
      if (c.kind === "hls") {
        var H = { label: "hls.js", run: runHls, url: c.url };
        if (hlsOk() && !(nat("application/vnd.apple.mpegurl") || nat("application/x-mpegURL"))) q.push(H, N); else { q.push(N); if (hlsOk()) q.push(H); }
      } else if (c.kind === "ts") {
        var T = { label: "mpegts.js", run: runTs, url: c.url };
        if (tsOk() && !nat("video/mp2t")) q.push(T, N); else { q.push(N); if (tsOk()) q.push(T); }
      } else q.push(N);
    });
    return q;
  }
  function runNative(a, v) { v.src = a.url; v.load(); startPlay(v); }
  function startPlay(v) { var p = v.play(); if (p && p.catch) p.catch(function (e) { if (e && e.name === "NotAllowedError") { PL.blocked = true; status("Pressione OK para iniciar a reprodução."); } }); }
  function runHls(a, v, fail) {
    var h = new window.Hls({ lowLatencyMode: false, manifestLoadingMaxRetry: 1, levelLoadingMaxRetry: 2, fragLoadingMaxRetry: 3, maxBufferLength: 30, backBufferLength: 30 }), rec = false;
    PL.hls = h;
    h.on(window.Hls.Events.ERROR, function (_e, d) {
      if (!d || !d.fatal) return;
      if (d.type === window.Hls.ErrorTypes.MEDIA_ERROR && !rec) { rec = true; try { h.recoverMediaError(); } catch (_) {} return; }
      var code = d.response && d.response.code != null ? " HTTP " + d.response.code : "";
      fail(d.details + code + (/ManifestLoad|FragLoad|LevelLoad/.test(d.details || "") && d.response && d.response.code === 0 ? " (provedor sem CORS?)" : ""));
    });
    h.on(window.Hls.Events.MANIFEST_PARSED, function () { startPlay(v); });
    h.loadSource(a.url); h.attachMedia(v);
  }
  function runTs(a, v, fail) {
    var t = window.mpegts.createPlayer({ type: "mpegts", isLive: PL.live, url: a.url }, { enableWorker: false, lazyLoadMaxDuration: 40, liveBufferLatencyChasing: false });
    PL.ts = t;
    t.on(window.mpegts.Events.ERROR, function (type, detail) { fail(type + (detail ? "/" + detail : "")); });
    t.attachMediaElement(v); t.load(); startPlay(v);
  }
  function nextAttempt() {
    var v = $("video"), a = PL.q.shift(), tok;
    killEngines();
    if (!a) { giveUp(); return; }
    tok = ++PL.tok; PL.blocked = false;
    status("Carregando (" + a.label + ")...");
    function fail(why) { if (tok !== PL.tok) return; PL.log.push(a.label + ": " + why); nextAttempt(); }
    function good() { if (tok !== PL.tok) return; clearTimeout(PL.timer); status(""); $("player-error").textContent = "";
      v.onerror = function () { if (tok === PL.tok) $("player-error").textContent = "A reprodução foi interrompida."; }; }
    v.onplaying = good; v.ontimeupdate = function () { if (v.currentTime > 0) good(); };
    v.onerror = function () { var e = v.error; fail("erro do player" + (e ? " (código " + e.code + ")" : "")); };
    PL.timer = setTimeout(function () { if (PL.blocked) return; fail("sem imagem em " + (PL.live ? 12 : 25) + "s"); }, PL.live ? 12000 : 25000);
    try { a.run(a, v, fail); } catch (e) { fail("exceção " + (e && e.message)); }
  }
  function giveUp() {
    var all = PL.log.join(" | "), hint = "";
    if (location.protocol === "https:" && /^http:/i.test((S.cands[0] || {}).url || "")) hint = " A página está em HTTPS e o provedor em HTTP (conteúdo misto bloqueado): abra o app por http://.";
    else if (/sem CORS|HTTP 0/.test(all)) hint = " O provedor não libera acesso pelo navegador e o player nativo do aparelho não abriu este formato.";
    status(""); $("player-error").textContent = "Não foi possível reproduzir este conteúdo." + hint + (all ? " [" + all + "]" : "");
  }
  function play(title, cands, from, live) {
    S.from = from; S.cands = cands; PL.live = !!live; PL.log = []; PL.q = buildQueue(cands);
    $("player-title").textContent = title; $("player-error").textContent = ""; show("player");
    if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
    showBar(); nextAttempt();
  }
  function stopPlayer() {
    var v = $("video"); PL.tok++; PL.q = []; killEngines(); clearTimeout(PL.idle);
    v.onerror = v.onplaying = v.ontimeupdate = null; v.pause(); v.removeAttribute("src"); v.load(); status(""); $("player-error").textContent = "";
  }
  function backPlayer() { stopPlayer(); show(S.from === "live" ? "live" : "cat"); focusSoon(S.from === "live" ? ($("chans").querySelector(".chan") || $("lcats").firstChild) : ($("grid").querySelector(".poster") || $("cats").firstChild)); }
  /* barra do player some após 4s; qualquer tecla mostra de novo */
  function showBar() { var b = $("player").querySelector(".pbar"); b.classList.remove("off"); clearTimeout(PL.idle); PL.idle = setTimeout(function () { if (S.screen === "player") b.classList.add("off"); }, 4000); }
  function seek(d) { var v = $("video"); if (PL.live || !isFinite(v.duration) || !v.duration) return; v.currentTime = Math.max(0, Math.min(v.duration - 1, v.currentTime + d)); notice((d > 0 ? "▶▶ +" : "◀◀ -") + Math.abs(d) + "s"); }
  /* teclas no player: OK/Play/Pause alterna; ←/→ pula (só filmes e episódios); ↑ foca "Voltar"; Stop sai */
  function playerKey(e) {
    var k = e.keyCode, v = $("video"), onBack = document.activeElement && document.activeElement.id === "back-player"; showBar();
    if (k === 413 || k === 178) { e.preventDefault(); backPlayer(); return true; }
    if (k === 415 || k === 19 || k === 10252 || k === 179 || ((k === 13 || k === 32) && !onBack)) { e.preventDefault(); if (v.paused) startPlay(v); else v.pause(); return true; }
    if (k === 412 || k === 37) { e.preventDefault(); seek(k === 412 ? -30 : -10); return true; }
    if (k === 417 || k === 39) { e.preventDefault(); seek(k === 417 ? 30 : 10); return true; }
    if (k === 38) { e.preventDefault(); $("back-player").focus(); return true; }
    if (k === 40) { e.preventDefault(); if (onBack) document.activeElement.blur(); return true; }
    return false;
  }

  /* login / sessão */
  function toLogin(msg) { stopPlayer(); S.cfg = null; show("login"); $("login-error").textContent = msg || ""; focusSoon($("partner-code")); }
  function connect() {
    return authed("/xtream").then(function (c) { S.cfg = c; S.mem = {}; }).then(function () { return authed("/me").then(function (me) { $("acc").textContent = me.playlistName || "Conta conectada"; }).catch(function () {}); });
  }
  function openMain() { buildNav(); buildHome(); return connect().then(function () { setPane("home"); }); }
  function doLogin() {
    $("login-error").textContent = "Conectando...";
    api("/login", { method: "POST", body: { code: $("partner-code").value.trim(), username: $("username").value.trim(), password: $("password").value, deviceId: deviceId() } }).then(function (d) {
      save({ accessToken: d.tokens.accessToken, refreshToken: d.tokens.refreshToken, installationId: d.installationId }); $("password").value = ""; $("login-error").textContent = "";
      return openMain();
    }).catch(function (e) { toLogin(e.message); });
  }
  function logout() { api("/session/logout", { method: "POST" }).catch(function () {}).then(function () { save(null); toLogin(); }); }
  function exitToMsx() {
    var before = location.href;
    if (window.history.length > 1) window.history.back();
    setTimeout(function () { if (location.href === before) { try { window.close(); } catch (_) {} notice("Para sair, use o botão Voltar ou Início do controle."); } }, 700);
  }

  /* ---------- controle remoto ---------- */
  function visible(el) { return !el.disabled && el.offsetWidth > 0 && el.offsetHeight > 0; }
  function focusables() { return Array.prototype.filter.call(document.querySelectorAll("button, input"), visible); }
  function focusSoon(el) { setTimeout(function () { if (el && visible(el)) el.focus(); else { var l = focusables(); if (l.length) l[0].focus(); } }, 60); }
  function move(dir) {
    var cur = document.activeElement, list = focusables(); if (!cur || list.indexOf(cur) < 0) { if (list.length) list[0].focus(); return; }
    var r = cur.getBoundingClientRect(), cx = r.left + r.width / 2, cy = r.top + r.height / 2, best = null, bs = 1e12;
    list.forEach(function (el) {
      if (el === cur) return; var b = el.getBoundingClientRect(), dx = b.left + b.width / 2 - cx, dy = b.top + b.height / 2 - cy, main, cross;
      if (dir === "right") { if (dx <= 2) return; main = dx; cross = Math.abs(dy); } else if (dir === "left") { if (dx >= -2) return; main = -dx; cross = Math.abs(dy); }
      else if (dir === "down") { if (dy <= 2) return; main = dy; cross = Math.abs(dx); } else { if (dy >= -2) return; main = -dy; cross = Math.abs(dx); }
      if ((dir === "left" || dir === "right") && cross > Math.max(r.height, b.height) * 0.75) return;
      var sc = main + cross * 2.2; if (sc < bs) { bs = sc; best = el; }
    });
    if (best) best.focus();
  }
  function goBack() {
    if (S.screen === "player") backPlayer();
    else if (S.screen === "cat") { if (S.series) leaveSeries(); else setPane("home"); }
    else if (S.screen === "live") setPane("home");
    else if (S.screen === "main" && S.pane !== "home") setPane("home");
    else exitToMsx();
  }
  document.addEventListener("keydown", function (e) {
    var k = e.keyCode, tag = (document.activeElement && document.activeElement.tagName) || "";
    if (k === 8 && tag === "INPUT") return;
    if (k === 27 || k === 8 || k === 10009 || k === 461 || k === 166 || e.key === "XF86Back" || e.key === "GoBack" || e.key === "BrowserBack") { e.preventDefault(); goBack(); return; }
    if (S.screen === "player") { playerKey(e); return; }
    var map = { 37: "left", 38: "up", 39: "right", 40: "down" }; if (!map[k]) return;
    if (tag === "INPUT" && (k === 37 || k === 39)) return;
    e.preventDefault(); move(map[k]);
  });

  $("login-form").addEventListener("submit", function (e) { e.preventDefault(); doLogin(); });
  $("logout").onclick = logout; $("back-player").onclick = backPlayer; $("exit-msx").onclick = exitToMsx; $("exit-login").onclick = exitToMsx;
  $("cat-home").onclick = function () { if (S.series) leaveSeries(); else setPane("home"); };
  window.addEventListener("resize", fit); fit();
  if (S.auth && S.auth.refreshToken) refresh().then(openMain).catch(function (e) { if (e.message !== "Sem conexão.") save(null); toLogin(e.message); });
  else toLogin();
})();
