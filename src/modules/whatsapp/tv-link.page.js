/*
 * Página do link do cliente: só ler o QR da TV ou digitar o MAC. Nada de usuário, senha ou painel.
 * Leu o QR, ativa sozinho. Sem bibliotecas de fora: o leitor em JavaScript (jsQR) só é baixado se o navegador não tiver o próprio.
 */
export const tvLinkPage = `<!doctype html>
<html lang="pt-BR">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="robots" content="noindex">
<meta name="theme-color" content="#0b0716">
<title>Ativar canais na TV</title>
<style>
*{box-sizing:border-box}
[hidden]{display:none!important}
body{margin:0;min-height:100vh;min-height:100dvh;background:radial-gradient(120% 60% at 50% 0,#2a1658 0,#0b0716 62%);color:#f4f1ff;font:17px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;display:flex;justify-content:center;padding:max(20px,env(safe-area-inset-top)) 18px 28px}
main{width:100%;max-width:440px;display:flex;flex-direction:column;gap:16px}
header{text-align:center;padding-top:10px}
.logo{font-weight:800;font-size:19px;letter-spacing:.2px}.logo i{font-style:normal;color:#a57bff}
h1{font-size:27px;line-height:1.2;margin:14px 0 6px;letter-spacing:-.3px}
p{margin:0}.sub{color:#c2b8e0}
.card{background:#171029;border:1px solid #33264f;border-radius:20px;padding:18px;display:flex;flex-direction:column;gap:14px}
button,.file{appearance:none;border:0;border-radius:14px;min-height:58px;padding:0 18px;font:inherit;font-weight:700;font-size:18px;cursor:pointer;width:100%;display:flex;align-items:center;justify-content:center;gap:10px;color:#fff;background:#7c4dff}
button:active{transform:translateY(1px)}button:disabled{opacity:.45;cursor:default}
button:focus-visible,input:focus-visible,.file:focus-within{outline:3px solid #c9b3ff;outline-offset:2px}
.ghost,.file{background:#251a40;border:1px solid #46356d;min-height:50px;font-size:16px}
.file{position:relative;overflow:hidden}.file.main{background:#7c4dff;border:0;min-height:58px;font-size:18px}
.file input{position:absolute;inset:0;opacity:0;width:100%;height:100%;font-size:0;cursor:pointer}
.or{display:flex;align-items:center;gap:12px;color:#9c91bd;font-size:14px}.or:before,.or:after{content:"";flex:1;height:1px;background:#33264f}
label.f{font-weight:700;display:block;margin-bottom:8px}
input[type=text]{width:100%;height:60px;border-radius:14px;border:1px solid #46356d;background:#0f0a1d;color:#fff;font:700 21px/1 ui-monospace,Menlo,Consolas,monospace;letter-spacing:1px;text-align:center;text-transform:uppercase;padding:0 8px}
input::placeholder{color:#5f5384}
.cam{position:relative;border-radius:16px;overflow:hidden;background:#000;aspect-ratio:1}
.cam video{width:100%;height:100%;object-fit:cover;display:block}
.cam:after{content:"";position:absolute;inset:16%;border:3px solid #fff;border-radius:20px;box-shadow:0 0 0 100vmax rgba(5,2,14,.45)}
.msg{border-radius:14px;padding:13px 15px;background:#3b1220;border:1px solid #8a2c48;color:#ffd9e2}
.tip{font-size:15px;color:#c2b8e0}.tip b{color:#fff}
.big{text-align:center;align-items:center;padding:34px 20px}
.ok{width:92px;height:92px;border-radius:50%;background:#1fbf75;display:grid;place-items:center}
.ok svg{width:50px;height:50px}
.spin{width:64px;height:64px;border-radius:50%;border:6px solid #33264f;border-top-color:#a57bff;animation:s 1s linear infinite}
@keyframes s{to{transform:rotate(1turn)}}
@media (prefers-reduced-motion:reduce){.spin{animation-duration:3s}}
</style>
</head>
<body>
<main>
  <header><div class="logo">Delta<i>TV</i></div><h1 id="t">Ativar canais na TV</h1><p class="sub" id="s">Deixe o DeltaTV aberto na TV, mostrando o QR Code.</p></header>
  <p class="msg" id="e" role="alert" hidden></p>
  <section class="card" id="form">
    <div id="cam" hidden><div class="cam"><video id="v" muted playsinline></video></div></div>
    <button type="button" id="scan"><svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M4 8V5a1 1 0 0 1 1-1h3M16 4h3a1 1 0 0 1 1 1v3M20 16v3a1 1 0 0 1-1 1h-3M8 20H5a1 1 0 0 1-1-1v-3M4 12h16"/></svg>Ler QR Code da TV</button>
    <button type="button" class="ghost" id="stop" hidden>Fechar câmera</button>
    <label class="file" id="photo" hidden>Tirar foto do QR Code<input type="file" id="img" accept="image/*" capture="environment"></label>
    <label class="file" id="pick"><span id="pickt">Usar uma foto do QR Code</span><input type="file" id="gal" accept="image/*"></label>
    <div class="or">ou</div>
    <form id="f" novalidate>
      <label class="f" for="m" id="ml">Digite o MAC que aparece na TV</label>
      <input type="text" id="m" inputmode="text" autocomplete="off" autocapitalize="characters" autocorrect="off" spellcheck="false" maxlength="17" placeholder="AA:BB:CC:11:22:33">
      <button type="submit" id="go" style="margin-top:12px" disabled>Ativar</button>
    </form>
  </section>
  <section class="card big" id="wait" hidden role="status"><div class="spin"></div><h1 style="margin:6px 0 0">Ativando…</h1><p class="sub" id="ws">Olhe para a TV, leva poucos segundos.</p></section>
  <section class="card big" id="done" hidden role="status"><div class="ok"><svg viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 13l4 4L19 7"/></svg></div><h1 style="margin:8px 0 0">Pronto!</h1><p id="d"></p><button type="button" class="ghost" id="again">Usei a TV errada, ativar em outra</button></section>
  <p class="tip" id="tip"><b>Onde fica o MAC?</b> Na tela do DeltaTV, embaixo do QR Code. São 12 letras e números.</p>
</main>
<script>
(function(){
  var $=function(i){return document.getElementById(i)},base=location.pathname.replace(/\\/+$/,""),stream=null,timer=null,busy=false,native,lib=null,cel=/[?&]c=1(&|$)/.test(location.search);
  /* DeltaTV instalado neste mesmo celular (?c=1): o QR está na tela dele, então o caminho é o print, e não a câmera */
  if(cel){$("t").textContent="Ativar canais neste celular";$("s").textContent="Tire um print da tela do DeltaTV que mostra o QR Code e abra ele aqui.";$("scan").hidden=true;$("pick").className="file main";$("pickt").textContent="Abrir o print do QR Code";$("ml").textContent="Digite o MAC que aparece no DeltaTV";$("ws").textContent="Leva poucos segundos.";$("again").textContent="Tentar em outro aparelho"}
  function show(id){["form","wait","done"].forEach(function(x){$(x).hidden=x!==id});$("tip").hidden=id!=="form";$("s").hidden=id==="done"}
  function err(t){$("e").textContent=t||"";$("e").hidden=!t;if(t)$("e").scrollIntoView({block:"center"})}
  function hex(v){return String(v||"").replace(/[^0-9a-f]/gi,"").toUpperCase().slice(0,12)}
  function fmt(h){return (h.match(/.{1,2}/g)||[]).join(":")}
  /* mesmo entendimento do painel: link com ?mac=, MAC solto ou endereço /pair#codigo */
  function parse(text){
    var v=String(text||"").trim(),m=v.match(/\\/pair\\/?#([A-Za-z0-9_-]{20,200})$/);if(m)return{pair:m[1]};
    try{var u=new URL(v),k=null;u.searchParams.forEach(function(x,n){if(n.toLowerCase()==="mac")k=x});if(k&&hex(k).length===12)return{mac:fmt(hex(k))}}catch(e){}
    m=v.match(/(?:^|[^0-9a-f])((?:[0-9a-f]{2}[:-]){5}[0-9a-f]{2})(?![0-9a-f])/i);if(m)return{mac:fmt(hex(m[1]))};
    return /^[0-9a-f]{12}$/i.test(v)?{mac:fmt(v.toUpperCase())}:null}
  function send(body){
    if(busy)return;busy=true;err("");close();show("wait");
    fetch(base,{method:"POST",credentials:"omit",headers:{"Content-Type":"application/json"},body:JSON.stringify(cel?Object.assign({phone:true},body):body)})
      .then(function(r){return r.json().catch(function(){return{}}).then(function(b){return{ok:r.ok,b:b}})})
      .then(function(r){busy=false;
        if(!r.ok){show("form");err((r.b.error&&r.b.error.message)||r.b.message||"Não deu certo. Tente de novo.");return}
        $("t").textContent=cel?"Canais no celular":"Canais na TV";$("d").textContent=cel?"Agora volte ao app DeltaTV: os canais já vão estar lá.":r.b.live?"Os canais já estão abrindo na sua TV. Pode fechar esta página e aproveitar!":"Os canais foram enviados. Se a TV não mudar em alguns segundos, feche o DeltaTV nela e abra de novo.";show("done")})
      .catch(function(){busy=false;show("form");err("Sem internet neste momento. Confira a conexão do celular e tente de novo.")})}
  function got(text){var p=parse(text);if(!p){err(cel?"Este QR Code não é do DeltaTV. Abra o print da tela do DeltaTV.":"Este QR Code não é do DeltaTV. Aponte para o QR que aparece na TV.");return false}try{navigator.vibrate&&navigator.vibrate(60)}catch(e){}send(p);return true}
  function load(){return lib||(lib=new Promise(function(ok,no){var s=document.createElement("script");s.src="/ativar/leitor.js";s.onload=ok;s.onerror=function(){lib=null;no()};document.head.appendChild(s)}))}
  function read(src,w,h,tries){
    if(native===undefined){try{native="BarcodeDetector" in window?new BarcodeDetector({formats:["qr_code"]}):null}catch(e){native=null}}
    var first=native?native.detect(src).then(function(r){return r[0]&&r[0].rawValue},function(){return null}):Promise.resolve(null);
    return first.then(function(t){if(t)return t;return load().then(function(){
      var c=document.createElement("canvas"),x=c.getContext("2d",{willReadFrequently:true});
      for(var i=0;i<tries.length;i++){var sw=Math.round(w*tries[i][0]),sh=Math.round(h*tries[i][0]),k=Math.min(1.6,tries[i][1]/Math.max(sw,sh));c.width=Math.max(1,Math.round(sw*k));c.height=Math.max(1,Math.round(sh*k));
        x.drawImage(src,(w-sw)/2,(h-sh)/2,sw,sh,0,0,c.width,c.height);var q=window.jsQR(x.getImageData(0,0,c.width,c.height).data,c.width,c.height);if(q&&q.data)return q.data}
      return null})})}
  var TRY=[[1,1000],[.55,700],[1,700],[.35,600],[.7,900],[1,450]];
  /* print de celular: tela comprida e QR pequeno, em qualquer altura */
  var SHOT=[[1,1600],[1,1000],[1,2400]].concat(TRY.slice(1));
  function close(){clearTimeout(timer);if(stream)stream.getTracks().forEach(function(t){t.stop()});stream=null;$("cam").hidden=true;$("stop").hidden=true;$("scan").hidden=cel}
  function noCam(){close();$("scan").hidden=true;$("photo").hidden=false;err("Não consegui abrir a câmera. Toque em “Tirar foto do QR Code” ou digite o MAC.")}
  $("scan").onclick=function(){
    err("");if(!navigator.mediaDevices||!navigator.mediaDevices.getUserMedia)return noCam();
    navigator.mediaDevices.getUserMedia({video:{facingMode:{ideal:"environment"},width:{ideal:1920},height:{ideal:1080}},audio:false}).then(function(st){
      stream=st;var v=$("v");v.srcObject=st;$("cam").hidden=false;$("stop").hidden=false;$("scan").hidden=true;v.play().catch(function(){});
      try{var t=st.getVideoTracks()[0],cap=t.getCapabilities?t.getCapabilities():{};if(cap.focusMode&&cap.focusMode.indexOf("continuous")>=0)t.applyConstraints({advanced:[{focusMode:"continuous"}]}).catch(function(){})}catch(e){}
      var n=0;(function tick(){if(!stream)return;var next=250;(v.videoWidth?read(v,v.videoWidth,v.videoHeight,[TRY[n++%TRY.length]]):Promise.resolve(null)).then(function(t){if(!stream)return;if(t&&got(t))return;if(t)next=2200;timer=setTimeout(tick,next)},function(){timer=setTimeout(tick,600)})})();
      $("photo").hidden=false;
    },noCam)};
  $("stop").onclick=close;
  $("img").onchange=$("gal").onchange=function(){var f=this.files&&this.files[0];this.value="";if(!f)return;err("");var u=URL.createObjectURL(f),im=new Image();im.onload=function(){read(im,im.naturalWidth,im.naturalHeight,SHOT).then(function(t){URL.revokeObjectURL(u);if(t)got(t);else err(cel?"Não achei o QR Code nessa imagem. Abra o DeltaTV, tire um print com o QR Code inteiro na tela e tente de novo.":"Não achei o QR Code na foto. Chegue mais perto da TV e tire outra.")},function(){err("Não consegui ler a foto. Digite o MAC.")})};im.onerror=function(){err("Não consegui abrir a foto. Digite o MAC.")};im.src=u};
  $("m").oninput=function(){var h=hex(this.value);this.value=fmt(h);$("go").disabled=h.length!==12};
  $("f").onsubmit=function(e){e.preventDefault();var h=hex($("m").value);if(h.length===12)send({mac:fmt(h)});else err("Confira o MAC: são 12 letras e números.")};
  $("again").onclick=function(){$("t").textContent=cel?"Ativar canais neste celular":"Ativar canais na TV";$("m").value="";$("go").disabled=true;show("form")};
  fetch(base+"/info",{credentials:"omit"}).then(function(r){return r.json().then(function(b){return{ok:r.ok,b:b}})}).then(function(r){if(!r.ok){$("form").hidden=true;$("tip").hidden=true;$("s").hidden=true;err((r.b.error&&r.b.error.message)||"Este link não vale mais. Peça outro no WhatsApp.")}}).catch(function(){});
})();
</script>
</body>
</html>`;
