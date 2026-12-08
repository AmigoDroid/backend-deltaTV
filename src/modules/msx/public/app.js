(function () {
  "use strict";
  if (!window.Promise) {
    window.Promise = function (executor) {
      var self = this; self.state = 0; self.value = null; self.handlers = [];
      function settle(state, value) { if (self.state) return; if (state === 1 && value && typeof value.then === "function") { value.then(function (v) { settle(1, v); }, function (e) { settle(2, e); }); return; } self.state = state; self.value = value; setTimeout(run, 0); }
      function run() { while (self.handlers.length) { var h = self.handlers.shift(), fn = self.state === 1 ? h.ok : h.fail; if (!fn) { (self.state === 1 ? h.resolve : h.reject)(self.value); continue; } try { h.resolve(fn(self.value)); } catch (e) { h.reject(e); } } }
      self.then = function (ok, fail) { return new window.Promise(function (resolve, reject) { self.handlers.push({ ok: ok, fail: fail, resolve: resolve, reject: reject }); if (self.state) setTimeout(run, 0); }); };
      self.catch = function (fail) { return self.then(null, fail); };
      try { executor(function (v) { settle(1, v); }, function (e) { settle(2, e); }); } catch (e) { settle(2, e); }
    };
    window.Promise.resolve = function (v) { return new window.Promise(function (resolve) { resolve(v); }); };
    window.Promise.reject = function (e) { return new window.Promise(function (_resolve, reject) { reject(e); }); };
  }
  if (!window.fetch) {
    window.fetch = function (url, options) { return new window.Promise(function (resolve, reject) { var xhr = new XMLHttpRequest(); options = options || {}; xhr.open(options.method || "GET", url, true); var headers = options.headers || {}; Object.keys(headers).forEach(function (k) { xhr.setRequestHeader(k, headers[k]); }); xhr.onreadystatechange = function () { if (xhr.readyState !== 4) return; resolve({ status: xhr.status, ok: xhr.status >= 200 && xhr.status < 300, json: function () { try { return window.Promise.resolve(JSON.parse(xhr.responseText || "null")); } catch (e) { return window.Promise.reject(e); } } }); }; xhr.onerror = function () { reject(new Error("Falha de conexão com o DeltaTV.")); }; xhr.send(options.body || null); }); };
  }
  var API = "/api/v1/msx", KEY = "deltatv-msx-session-v1";
  var state = { auth: load(), kind: "live", groupId: null, cursor: null };
  var $ = function (id) { return document.getElementById(id); };
  function load() { try { return JSON.parse(localStorage.getItem(KEY) || "null"); } catch (_) { return null; } }
  function save(value) { state.auth = value; if (value) localStorage.setItem(KEY, JSON.stringify(value)); else localStorage.removeItem(KEY); }
  function deviceId() {
    var key = "deltatv-msx-device-v1", value = localStorage.getItem(key);
    if (value) return value;
    value = "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, function (c) { var r = Math.random() * 16 | 0; return (c === "x" ? r : (r & 3 | 8)).toString(16); });
    localStorage.setItem(key, value); return value;
  }
  function request(path, options) {
    options = options || {}; var headers = { "Content-Type": "application/json" };
    if (state.auth && state.auth.accessToken) headers.Authorization = "Bearer " + state.auth.accessToken;
    return fetch(API + path, { method: options.method || "GET", headers: headers, body: options.body ? JSON.stringify(options.body) : undefined }).then(function (res) {
      if (res.status === 204) return null;
      return res.json().catch(function () { return {}; }).then(function (data) { if (!res.ok) { var e = new Error(data.message || "Não foi possível concluir a operação."); e.status = res.status; throw e; } return data; });
    });
  }
  function refresh() {
    if (!state.auth || !state.auth.refreshToken) return Promise.reject(new Error("Sessão ausente"));
    return fetch(API + "/session/refresh", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ refreshToken: state.auth.refreshToken, installationId: state.auth.installationId }) })
      .then(function (r) { return r.json().then(function (d) { if (!r.ok) throw new Error(d.message || "Sessão expirada"); return d; }); })
      .then(function (d) { state.auth.accessToken = d.tokens.accessToken; state.auth.refreshToken = d.tokens.refreshToken; save(state.auth); });
  }
  function authorized(path) { return request(path).catch(function (e) { if (e.status !== 401 || !state.auth || !state.auth.refreshToken) throw e; return refresh().then(function () { return request(path); }); }); }
  function show(id) { ["login", "home", "player"].forEach(function (name) { var el = $(name); el.className = name === id ? el.className.replace(/\bhidden\b/g, "") : (el.className.indexOf("hidden") >= 0 ? el.className : el.className + " hidden"); }); }
  function notice(message) { var n = $("notice"); n.textContent = message; n.style.display = "block"; setTimeout(function () { n.style.display = "none"; }, 3200); }
  function safe(value) { return String(value == null ? "" : value).replace(/[&<>\"]/g, function (c) { return ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;" })[c]; }); }
  function login() {
    var body = { code: $("partner-code").value.trim(), username: $("username").value.trim(), password: $("password").value, deviceId: deviceId() };
    $("login-error").textContent = "Conectando...";
    fetch(API + "/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }).then(function (r) { return r.json().then(function (d) { if (!r.ok) throw new Error(d.message || "Falha no login"); return d; }); }).then(function (d) {
      save({ accessToken: d.tokens.accessToken, refreshToken: d.tokens.refreshToken, installationId: d.installationId }); $("password").value = ""; $("login-error").textContent = ""; openHome();
    }).catch(function (e) { $("login-error").textContent = e.message; });
  }
  function openHome() { show("home"); authorized("/me").then(function (me) { $("account-label").textContent = me.playlistName || "Conta conectada"; }).catch(failSession); loadGroups(); }
  function failSession(e) { save(null); show("login"); $("login-error").textContent = e.message || "Entre novamente."; }
  function loadGroups() {
    $("groups").innerHTML = ""; $("items").innerHTML = ""; $("catalog-title").textContent = "Carregando categorias...";
    authorized("/catalog/groups?kind=" + encodeURIComponent(state.kind)).then(function (data) {
      var groups = data.groups || []; if (!groups.length) { $("catalog-title").textContent = "Nenhuma categoria encontrada"; return; }
      groups.forEach(function (group, index) { var b = document.createElement("button"); b.className = "group" + (index === 0 ? " active" : ""); b.textContent = group.name; b.onclick = function () { Array.prototype.forEach.call($("groups").children, function (el) { el.classList.remove("active"); }); b.classList.add("active"); state.groupId = group.id; state.cursor = null; loadItems(false); }; $("groups").appendChild(b); });
      state.groupId = groups[0].id; loadItems(false);
    }).catch(function (e) { $("catalog-title").textContent = e.message; if (e.status === 401) failSession(e); });
  }
  function loadItems(append) {
    if (!state.groupId) return; var q = "kind=" + encodeURIComponent(state.kind) + "&groupId=" + encodeURIComponent(state.groupId) + "&pageSize=60";
    if (append && state.cursor) q += "&cursor=" + encodeURIComponent(state.cursor); $("catalog-title").textContent = "Carregando...";
    authorized("/catalog/items?" + q).then(function (data) {
      var rows = state.kind === "series" ? (data.series || []) : (data.items || []); state.cursor = data.nextCursor; if (!append) $("items").innerHTML = "";
      $("catalog-title").textContent = state.kind === "live" ? "Canais" : state.kind === "movie" ? "Filmes" : "Séries"; rows.forEach(addItem); $("more").className = state.cursor ? "ghost" : "ghost hidden";
      if (!rows.length && !append) $("catalog-title").textContent = "Nenhum conteúdo nesta categoria";
    }).catch(function (e) { $("catalog-title").textContent = e.message; if (e.status === 401) failSession(e); });
  }
  function addItem(item) { var b = document.createElement("button"); b.className = "item"; b.innerHTML = "<strong>" + safe(item.title) + "</strong><small>" + (item.kind === "live" ? "AO VIVO" : item.kind === "movie" ? "FILME" : "SÉRIE") + "</small>"; b.onclick = function () { if (state.kind === "series") loadSeasons(item); else play(item.title, item.playUrl); }; $("items").appendChild(b); }
  function loadSeasons(series) { authorized("/catalog/series/" + encodeURIComponent(series.id) + "/seasons").then(function (data) { var seasons = data.seasons || []; if (!seasons.length) { notice("Nenhum episódio disponível."); return; } $("items").innerHTML = ""; $("catalog-title").textContent = series.title + " · Temporadas"; seasons.forEach(function (s) { var b = document.createElement("button"); b.className = "item"; b.innerHTML = "<strong>Temporada " + s.season + "</strong><small>" + s.episodeCount + " episódios</small>"; b.onclick = function () { loadEpisodes(series, s.season); }; $("items").appendChild(b); }); }).catch(function (e) { notice(e.message); }); }
  function loadEpisodes(series, season) { authorized("/catalog/series/" + encodeURIComponent(series.id) + "/episodes?season=" + encodeURIComponent(season) + "&pageSize=100").then(function (data) { $("items").innerHTML = ""; $("catalog-title").textContent = series.title + " · Temporada " + season; (data.episodes || []).forEach(function (ep) { var b = document.createElement("button"); b.className = "item"; b.innerHTML = "<strong>" + safe(ep.title) + "</strong><small>Episódio " + safe(ep.episode || "") + "</small>"; b.onclick = function () { play(ep.title, ep.playUrl); }; $("items").appendChild(b); }); }).catch(function (e) { notice(e.message); }); }
  function play(title, url) { if (!url) { notice("Endereço de reprodução indisponível."); return; } $("player-title").textContent = title; $("player-error").textContent = ""; show("player"); var v = $("video"); v.src = url; v.load(); var p = v.play(); if (p && p.catch) p.catch(function () { $("player-error").textContent = "Pressione OK para iniciar a reprodução."; }); }
  function backPlayer() { var v = $("video"); v.pause(); v.removeAttribute("src"); v.load(); show("home"); }
  function logout() { refresh().catch(function () {}).then(function () { return request("/session/logout", { method: "POST" }).catch(function () {}); }).then(function () { save(null); backPlayer(); show("login"); }); }
  $("login-form").addEventListener("submit", function (e) { e.preventDefault(); login(); }); $("logout").onclick = logout; $("back-player").onclick = backPlayer;
  function exitToMsx() { window.history.go(1 - window.history.length); }
  $("exit-msx").onclick = exitToMsx; $("exit-msx-login").onclick = exitToMsx; $("more").onclick = function () { loadItems(true); };
  Array.prototype.forEach.call(document.querySelectorAll(".tab"), function (tab) { tab.onclick = function () { state.kind = tab.getAttribute("data-kind"); state.groupId = null; state.cursor = null; Array.prototype.forEach.call(document.querySelectorAll(".tab"), function (x) { x.classList.toggle("active", x === tab); }); loadGroups(); }; });
  if (state.auth && state.auth.refreshToken) refresh().then(openHome).catch(function () { save(null); show("login"); }); else show("login");
})();
