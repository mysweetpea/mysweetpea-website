(function () {
 var RB=((window.MSP&&window.MSP.bakedConfig&&window.MSP.bakedConfig().formBase)||'https://subscribe.mysweetpea.cc')+'/webhook',endpoint=RB+'/redeem-code',btn=document.getElementById('rc-submit');
 /* Cloudflare Turnstile token (widget div id -> token). Tokens are single-use;
    the widget is reset after a failed submit so the retry gets a fresh one. */
 function tsToken(id){var c=document.getElementById(id);if(!c)return '';var i=c.querySelector('[name="cf-turnstile-response"]');if(i&&i.value)return i.value;try{return (window.turnstile&&window.turnstile.getResponse(c))||'';}catch(e){return '';}}
 const PW_MIN = 7;
 /* a missing/misnamed element must not abort the whole IIFE (every later
    binding would die silently) — bail with a loud console warn instead */
 if(!btn||!document.getElementById('ledger')||!document.getElementById('lcells')||!document.getElementById('lcount')||!document.getElementById('lhint')||!document.querySelector('.redeem-code-group')){console.warn('[msp] redeem: required DOM missing — redeem wiring skipped');return;}
 var fields={'rc-code':'code','rc-username':'username'};
 function valid(type,v){if(type==='password')return typeof v==='string'&&v.length>=PW_MIN&&v.length<=200;v=v.trim();if(type==='code')return /^(PEA|FAM)-[A-Z0-9]{8}$/.test(v.toUpperCase());if(type==='username')return /^[A-Za-z0-9_]{3,30}$/.test(v);return false;}
 function normCode(v){var c=v.toUpperCase().replace(/[^A-Z0-9]/g,'').slice(0,11);return c.length>=3?c.slice(0,3)+'-'+c.slice(3):c;}
 function readJson(r){return r.text().then(function(t){if(t){try{return JSON.parse(t);}catch(e){return {ok:r.ok};}}return {ok:r.ok};});}
 /* submit gates on the LIVE DB verdict for the code: valid only when the
    check completed OK. Pending/error states keep the button disabled (the
    ledger hint tells the user why). */
 var dbOk=false,posting=false,usernameFree=null,availErr=false;
 function update(){
  var all=Object.keys(fields).every(function(id){var el=document.getElementById(id);if(!el)return false;var v=el.value;if(id==='rc-code'){v=normCode(v);}return valid(fields[id],v);});
  var pw=document.getElementById('rc-password'),pw2=document.getElementById('rc-password2');
  var pwOk=pw&&valid('password',pw.value);
  var matchOk=!!(pw&&pw2&&pw2.value.length>0&&pw.value===pw2.value);
  /* the member confirms they saved their username + password before the account is made */
  var saved=document.getElementById('rc-saved');
  var savedOk=!!(saved&&saved.checked);
  btn.disabled=posting?true:!(all&&pwOk&&matchOk&&dbOk&&(usernameFree===true||availErr)&&savedOk);
 }
 /* === Ledger key tray (approved mockup port) ===
    One invisible real input (#rc-code) drives everything; the 8 underline
    cells, counter and meta line are painted from it. Normalization always
    writes the dashed form (PEA-XXXXXXXX) back into input.value so the
    webhook payload keeps its dash. */
 var cells=document.querySelectorAll('#lcells .cell'),
     lcount=document.getElementById('lcount'),
     ledger=document.getElementById('ledger'),
     lhint=document.getElementById('lhint');
 var input=document.createElement('input');
 input.type='text';input.id='rc-code';input.className='form-input redeem-code-input';input.autocomplete='off';
 input.setAttribute('autocapitalize','characters');input.setAttribute('spellcheck','false');input.setAttribute('aria-label','Invite code');
 input.style.cssText='position:absolute;inset:0;width:100%;height:100%;opacity:0;cursor:text;z-index:3';
 document.querySelector('.redeem-code-group').appendChild(input);
 function codeValidFull(v){var t=v.toUpperCase().trim();return /^(PEA|FAM)-[A-Z0-9]{8}$/.test(t);}
 /* === Live DB check (single owner — moved here from site.js) ===
    Every edit re-queries the database: the painted verdict ALWAYS belongs to the
    exact code currently in the input. A monotonic seq token means in-flight
    fetches for older values can never paint; the per-value memo (dbValue/dbState)
    reuses a verdict on blur/refocus of an UNCHANGED code without refetching. */
 var checkTimer=null,checkSeq=0,dbState='idle',dbValue='';
 function metaRow(pre,tail,complete,full){
  var norm=pre+'-'+tail;
  if(!complete||!full){clearTimeout(checkTimer);dbState='idle';dbValue='';dbOk=false;
   /* invalidating the value must also cancel any in-flight check — an older
      fetch would otherwise still paint 'CODE VALID' into the reset state */
   checkSeq++;update();
   lhint.textContent=complete?'CHECK CODE':(norm.replace('-','').length?'IN PROGRESS':'AWAITING CODE');
   lhint.classList.toggle('err',complete&&!full);return;}
  /* error state must not be a dead-end memo: a fresh paint of the SAME value
     (refocus/click after a transient failure) schedules a real retry. */
  if(dbState==='error'&&dbValue===norm){
   clearTimeout(checkTimer);
   var seqR=++checkSeq;
   checkTimer=setTimeout(function(){
    fetch(RB+'/check-code',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({invite_code:norm})})
    .then(readJson)
    .then(function(data){if(seqR!==checkSeq)return;dbState=data.ok?'valid':'invalid';dbOk=!!data.ok;
     lhint.textContent=data.ok?'CODE VALID':'CODE REJECTED';lhint.classList.toggle('err',!data.ok);update();})
    .catch(function(){if(seqR!==checkSeq)return;dbState='error';dbOk=false;
     lhint.textContent='CHECK FAILED — TRY AGAIN';lhint.classList.add('err');update();});
   },600);
   dbState='checking';
   lhint.textContent='CHECKING…';lhint.classList.remove('err');
   return;
  }
  if(dbValue!==norm){
   // TIMER RULE: clear ONLY when scheduling a replacement. paint() also fires on
   // keyup/click/focus for the same value — clearing there would kill the pending
   // check before it fires (the stuck-at-CHECKING bug).
   clearTimeout(checkTimer);
   /* dbOk must reset with the state: update() gates submit on (all && dbOk),
      so a stale ok from the PREVIOUS code would leave the button enabled
      while this new code's verdict is still in flight. */
   dbValue=norm;dbState='checking';dbOk=false;
   var seq=++checkSeq;
   checkTimer=setTimeout(function(){
    fetch(RB+'/check-code',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({invite_code:norm})})
    .then(readJson)
    .then(function(data){if(seq!==checkSeq)return;dbState=data.ok?'valid':'invalid';dbOk=!!data.ok;
     lhint.textContent=data.ok?'CODE VALID':'CODE REJECTED';lhint.classList.toggle('err',!data.ok);update();})
    .catch(function(){if(seq!==checkSeq)return;dbState='error';dbOk=false;
     lhint.textContent='CHECK FAILED — TRY AGAIN';lhint.classList.add('err');update();});
   },600);
  }
  if(dbState==='checking'){lhint.textContent='CHECKING…';lhint.classList.remove('err');}
  else if(dbState==='valid'){lhint.textContent='CODE VALID';lhint.classList.remove('err');}
  else if(dbState==='invalid'){lhint.textContent='CODE REJECTED';lhint.classList.add('err');}
  else if(dbState==='error'){lhint.textContent='CHECK FAILED — TRY AGAIN';lhint.classList.add('err');}
 }
 function paint(){
  // 11 visible slots: cells 0-2 = prefix letters, dash after slot 3, cells 3-10 = 8 tail chars.
  // DESIGN RULE (learned the hard way): NEVER rewrite input.value during typing.
  // Rewriting fights mobile keyboards (autocapitalize/composition) and produces
  // reversed input. The invisible input is the source of truth; we normalize a
  // SEPARATE copy for display + validation, and normalize the real value only on blur.
  var raw=input.value.toUpperCase().replace(/\s/g,'');
  var alnum=raw.replace(/[^A-Z0-9]/g,'');
  var cl=alnum.slice(0,11);
  // CAP ENFORCEMENT: if the real input exceeds 11 alnum (insertion at cap), rewrite
  // it to the clamped form with the caret kept in place — otherwise edits past the
  // cap silently no-op and a stale VALID keeps showing (user-reported bug).
  if (alnum !== cl) {
    var rebuilt=(cl.length>=3)?cl.slice(0,3)+'-'+cl.slice(3):cl;
    var caret=input.selectionStart||0;
    var alnumBeforeCaret=input.value.slice(0,caret).toUpperCase().replace(/[^A-Z0-9]/g,'').length;
    input.value=rebuilt;
    /* caret after the dash (orig pos > 3 with 3 alnum before it) must STAY
       after the dash — alnum count alone can't distinguish the two sides */
    var pastDash=cl.length>=3&&caret>3;
    var newCaret=cl.length>=3?Math.min(alnumBeforeCaret+(alnumBeforeCaret>3||pastDash?1:0),rebuilt.length):alnumBeforeCaret;
    try{input.setSelectionRange(newCaret,newCaret);}catch(e){}
  }
  var pre=cl.slice(0,3), tail=cl.slice(3,11);
  for(var i=0;i<3;i++){var pc=pre[i]||'';cells[i].textContent=pc;cells[i].classList.toggle('filled',!!pc);}
  for(var i=3;i<11;i++){var tc=tail[i-3]||'';cells[i].textContent=tc;cells[i].classList.toggle('filled',!!tc);}
  // caret glow: the slot being EDITED (selectionStart), else the slot just typed
  var pos=input.selectionStart||0;
  var dashInDisp=input.value.indexOf('-');
  var alnumBefore=(dashInDisp>-1&&pos>dashInDisp)?pos-1:pos;
  var editIdx=Math.max(0,Math.min(alnumBefore,10));
  cells.forEach(function(c,i){c.classList.toggle('cur',i===editIdx&&document.activeElement===input);});
  var complete=cl.length===11;
  var full=codeValidFull(pre+'-'+tail);
  ledger.classList.toggle('valid',complete&&full);
  ledger.classList.toggle('invalid',complete&&!full);
  lcount.textContent=cl.length+' / 11 CHARACTERS';
  metaRow(pre,tail,complete,full);
  update();
  if(full)checkUsername();
  else if(availFor){resetAvailability('');paintUsernameChecks();}
 }
 function normalizeValue(){
  input.value = normCode(input.value);
  paint();
 }
 input.addEventListener('blur',normalizeValue);
 input.addEventListener('input',paint);input.addEventListener('keyup',paint);input.addEventListener('click',paint);input.addEventListener('focus',paint);
 document.getElementById('ledger').addEventListener('click',function(){input.focus();});

 /* === Username checks (shape + live availability) ==================== */
  var availTimer=null,availSeq=0,availFor='';
 function resetAvailability(nextFor){availFor=nextFor;usernameFree=null;availErr=false;availSeq++;clearTimeout(availTimer);}
 function paintUsernameChecks(){
  var el=document.getElementById('rc-username');if(!el)return;
  var v=el.value.trim();
  var checks=document.querySelectorAll('#rc-username-checks .uc-item');
  var rules={len:v.length>=3,underscore:/^[A-Za-z0-9_]+$/.test(v),available:usernameFree===true};
  checks.forEach(function(c){
   var k=c.getAttribute('data-uc');var ok=!!rules[k];
   c.classList.toggle('ok',ok);
   var icon=c.querySelector('.uc-icon');if(icon)icon.textContent=ok?'✓':'×';
   if(k==='available'){
    var t=c.querySelector('.uc-text');
    var codeEl=document.getElementById('rc-code');
    var codeOk=!!(codeEl&&codeValidFull(normCode(codeEl.value)));
    let text;
    if(usernameFree===true)text='That username is free';
    else if(usernameFree===false)text='That username is taken';
    else if(!(rules.len&&rules.underscore))text='Availability is checked as you type';
    else if(availErr)text='Could not check availability — type to retry';
    else text=codeOk?'Checking availability…':'Enter your invite code to check availability';
    if(t)t.textContent=text;
   }
  });
 }
 function checkUsername(){
  var el=document.getElementById('rc-username');if(!el)return;
  var v=el.value.trim();
  /* value changed -> drop the old verdict at once (a stale "is free" chip on a
     new name, and a submit gate still trusting it, is the bug this prevents) */
  if(availFor!==v)resetAvailability(v);
  if(!valid('username',v)){paintUsernameChecks();update();return;}
  if(usernameFree!==null){paintUsernameChecks();update();return;}
  /* no invite code yet -> the webhook cannot answer about the username; asking
     now would record a bogus 'could not check' (and satisfy the gate) */
  if(!codeValidFull(normCode(document.getElementById('rc-code').value))){paintUsernameChecks();update();return;}
  clearTimeout(availTimer);
  availTimer=setTimeout(function(){
   if(availFor!==v)return;
   var seq=++availSeq;
   var code=normCode(document.getElementById('rc-code').value);
   fetch(RB+'/check-code',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({invite_code:code,username:v})})
   .then(readJson)
   .then(function(data){if(seq!==availSeq)return;
    if(data&&data.username_taken===true){usernameFree=false;availErr=false;}
    else if(data&&data.username_taken===false){usernameFree=true;availErr=false;}
    else{usernameFree=null;availErr=true;}
    paintUsernameChecks();update();})
   .catch(function(){if(seq!==availSeq)return;usernameFree=null;availErr=true;paintUsernameChecks();update();});
  },450);
  paintUsernameChecks();update();
 }
 /* === Password checks ================================================= */
 function paintPasswordChecks(){
  var pw=document.getElementById('rc-password'),pw2=document.getElementById('rc-password2');
  if(!pw)return;
  var rules={plen:pw.value.length>=PW_MIN,match:!!(pw2&&pw2.value.length>0&&pw.value===pw2.value)};
  document.querySelectorAll('#rc-password-checks .uc-item, #rc-password2-checks .uc-item').forEach(function(c){
   var k=c.getAttribute('data-uc');if(!(k in rules))return;
   var ok=!!rules[k];c.classList.toggle('ok',ok);
   var icon=c.querySelector('.uc-icon');if(icon)icon.textContent=ok?'✓':'×';
  });
 }

 /* === Field wiring ==================================================== */
 Object.keys(fields).forEach(function(id){
  var el=document.getElementById(id);if(!el)return;
  el.addEventListener('input',function(){
   if(id==='rc-code')return;
   var ok=valid(fields[id],el.value);
   el.classList.toggle('valid',ok);el.classList.toggle('invalid',el.value.trim().length>0&&!ok);
   var icon=document.getElementById(id+'-icon');
   if(icon){icon.classList.toggle('show',el.value.trim().length>0);icon.classList.toggle('valid',ok);icon.classList.toggle('invalid',el.value.trim().length>0&&!ok);icon.textContent=ok?'✓':'×';}
   if(id==='rc-username')checkUsername();
   update();
  });
  el.addEventListener('blur',function(){
   if(id==='rc-code')return;
   var ok=valid(fields[id],el.value);
   el.classList.toggle('valid',ok);el.classList.toggle('invalid',el.value.trim().length>0&&!ok);
   if(id==='rc-username')checkUsername();
   update();
  });
 });
 ['rc-password','rc-password2'].forEach(function(id){
  var el=document.getElementById(id);if(!el)return;
  el.addEventListener('input',function(){paintPasswordChecks();update();});
 });
 var savedBox=document.getElementById('rc-saved');if(savedBox)savedBox.addEventListener('change',update);
 ['rc-code','rc-username','rc-password','rc-password2'].forEach(function(id){
  var el=document.getElementById(id);if(!el)return;
  el.addEventListener('keydown',function(e){if(e.key!=='Enter'||e.isComposing)return;e.preventDefault();if(!btn.disabled&&!posting)btn.click();});
 });
 var plenItem=document.querySelector('#rc-password-checks [data-uc="plen"] .uc-text');
 if(plenItem)plenItem.textContent='At least '+PW_MIN+' characters';
 var pwInput=document.getElementById('rc-password');
 if(pwInput)pwInput.placeholder='At least '+PW_MIN+' characters';
 paintUsernameChecks();paintPasswordChecks();

 /* === Success screen: account ready -> 5s countdown -> dashboard ===== */
 var successTimer=null;
 function showSuccess(redirect){
  /* the redirect comes from the webhook response — pin it to our dashboard */
  try{var ru=new URL(redirect||'',window.location.href);if(ru.protocol!=='https:'||ru.hostname!=='dashboard.mysweetpea.cc')redirect='';}catch(e){redirect='';}
  redirect=redirect||'https://dashboard.mysweetpea.cc/';
  var sc=document.getElementById('rc-success');
  if(!sc){window.location.href=redirect;return;}
  var u=document.getElementById('rc-username'),un=document.getElementById('rc-success-username');
  var go=document.getElementById('rc-success-go');if(go)go.href=redirect;
  var card=document.querySelector('.redeem-section .form-card:not(.rc-success)'),callout=document.querySelector('.redeem-callout'),hero=document.querySelector('.redeem-hero');
  if(card)card.hidden=true;if(callout)callout.hidden=true;if(hero)hero.hidden=true;
  document.body.classList.add('rc-done');
  sc.hidden=false;
  /* pagehide may have hidden the countdown line on an earlier visit: restore it */
  var red=document.querySelector('.rc-success-redirect');if(red)red.hidden=false;
  /* after unhide, so the live-region text change lands in the accessibility tree */
  if(un&&u)un.textContent=u.value.trim();
  try{sc.focus({preventScroll:true});}catch(e){}
  try{sc.scrollIntoView({block:'center'});}catch(e){}
  var c=document.getElementById('rc-success-count'),n=c?(parseInt(c.textContent,10)||5):5;
  if(c)c.textContent=String(n);
  clearInterval(successTimer);
  successTimer=setInterval(function(){
   n-=1;
   if(n<=0){clearInterval(successTimer);successTimer=null;window.location.href=redirect;return;}
   if(c)c.textContent=String(n);
  },1000);
 }
 /* bfcache: a restored success page must not resume the countdown and bounce
    the member forward again (Back would be unusable); the dead countdown line
    is hidden so the screen reads as ready, not frozen */
 window.addEventListener('pagehide',function(){
  clearInterval(successTimer);successTimer=null;
  var red=document.querySelector('.rc-success-redirect');if(red)red.hidden=true;
 });
 btn.addEventListener('click',function(){
  if(btn.disabled||posting)return;
  posting=true;
  var data={invite_code:normCode(document.getElementById('rc-code').value),username:document.getElementById('rc-username').value.trim(),password:document.getElementById('rc-password').value,'cf-turnstile-response':tsToken('rc-ts')};
  var aborter=typeof AbortController!=='undefined'?new AbortController():null,timedOut=false;
  var abortTimer=setTimeout(function(){timedOut=true;if(aborter)aborter.abort();},15000);
  btn.disabled=true;btn.classList.add('loading');btn.textContent='Creating account…';
  fetch(endpoint,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data),signal:aborter?aborter.signal:undefined}).then(readJson).then(function(result){clearTimeout(abortTimer);if(!result.ok)throw new Error(result.msg||'Could not create account');showSuccess(result.redirect);}).catch(function(e){clearTimeout(abortTimer);posting=false;btn.disabled=false;btn.classList.remove('loading');var msg=timedOut?'Request timed out — try again':(e.message||'Try again');btn.textContent=timedOut?msg:'Try again';if(typeof window.showToast==='function'){try{window.showToast(msg,'error');}catch(_e){}}try{if(window.turnstile)window.turnstile.reset();}catch(_e){}setTimeout(function(){btn.textContent='Create MySweetPea Account';update();},3000);});
 });
 paint();

 /* === Prefill from an invite link =====================================
    The invite email carries ?code= — the name and email come from the
    request (stored on the invite row), so the link only needs the code. */
 (function prefill() {
   var q;
   /* Some mail clients hand the href through verbatim, so a link written as
      &amp;... arrives with the entity intact and every param after the first
      is lost. Normalising here is what makes the email button work. */
   try { q = new URLSearchParams(location.search.replace(/&amp;/g, '&')); } catch (e) { return; }
   var code = (q.get('code') || '').trim().toUpperCase();
   if (code) {
     input.value = normCode(code);
     input.dispatchEvent(new Event('input', { bubbles: true }));
   }
   var u = document.getElementById('rc-username');
   if (u) { try { u.focus({ preventScroll: true }); u.scrollIntoView({ block: 'center' }); } catch (e) {} }
 })();
})();
