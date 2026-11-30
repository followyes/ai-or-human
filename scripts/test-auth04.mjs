import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {
  PlayerAuthService, PlayerAuthError, normalizeActivationCode,
  validatePlayerName, validatePlayerPassword, parsePlayerAuthHash,
  PLAYER_AUTH_STORAGE_KEY, REGISTRATION_RETRY_STORAGE_KEY
} from '../js/player-auth.js?v=auth05final1';
import {PlayerAuthUI} from '../js/player-auth-ui.js';

const root = join(dirname(fileURLToPath(import.meta.url)),'..');
const config = {projectUrl:'https://example.supabase.co',publishableKey:'sb_publishable_TEST_ABCDEFGHIJKLMNOPQRSTUVWXYZ'};
const code = 'AOH-ABCDEFGH-JKLMNPQR-STUVWXYZ-23456789';
const userId = '11111111-1111-4111-8111-111111111111';
const account = {id:userId,email:'someone@example.com'};
const validSession = {
  access_token:'test-player-access',refresh_token:'test-player-refresh',
  expires_at:9999999999,user:account
};
const memory = () => {
  const data = new Map();
  return {
    getItem:k => data.get(k) ?? null,
    setItem:(k,v) => data.set(k,String(v)),
    removeItem:k => data.delete(k),
    entries:()=>[...data.entries()]
  };
};
const json = (data,status=200) => new Response(JSON.stringify(data),{
  status, headers:{'content-type':'application/json'}
});
const service = (fetchImpl,storage=memory(),retryStorage=memory(),options={}) =>
  new PlayerAuthService({config,fetchImpl,storage,retryStorage,...options});

test('AUTH05C.5 default browser fetch retains its Window receiver for probes and authenticated requests',async()=>{
  const originalFetch=globalThis.fetch;
  const calls=[];
  // Real Window.fetch is receiver-sensitive; earlier arrow mocks hid this regression.
  globalThis.fetch=function(url,options){
    if(this!==globalThis) throw new TypeError('Illegal invocation');
    calls.push({url:String(url),options});
    return Promise.resolve(options.method==='GET'
      ? json({error:'METHOD_NOT_ALLOWED'},405)
      : json({ok:true}));
  };
  try {
    const api=new PlayerAuthService({config,storage:memory(),retryStorage:memory()});
    const check=await api.diagnoseRegistrationTransport();
    assert.equal(check.verdict,'GET_AND_PREFLIGHT_OK');
    const response=await api.request('/auth/v1/token?grant_type=password',{
      method:'POST',body:{grant_type:'test'}
    });
    assert.deepEqual(response,{ok:true});
    assert.equal(calls.length,3);
    assert.ok(calls.every(call=>call.url.startsWith(config.projectUrl)));
    assert.ok(calls.slice(0,2).every(call=>call.options.method==='GET'));
    assert.equal(calls[2].options.method,'POST');
  } finally { globalThis.fetch=originalFetch; }
});

test('AUTH-04 invitation fragment only prefills form, never redeems the code',()=>{
  assert.equal(parsePlayerAuthHash('#register='+encodeURIComponent(code)).code, code);
  assert.equal(parsePlayerAuthHash('#register='+encodeURIComponent(code)).kind, 'register');
  assert.equal(parsePlayerAuthHash('#just-a-normal-fragment').kind, 'none');
  assert.equal(normalizeActivationCode(code.toLowerCase()),code);
  assert.equal(normalizeActivationCode(code.replaceAll('-','')),code);
  assert.throws(()=>normalizeActivationCode('AOH-nope'),e=>e.code==='INVALID_CODE');
  assert.throws(()=>validatePlayerName('two words'),e=>e.code==='INVALID_PLAYER_NAME');
  assert.equal(validatePlayerName('Pixel_Fox-3'),'Pixel_Fox-3');
  assert.throws(()=>validatePlayerPassword('short'),e=>e.code==='PASSWORD_REQUIREMENTS');
});

test('AUTH-04 registration retries same UUID after lost response; never stores raw code/email/password',async()=>{
  let attempts=0;
  const bodies=[];
  const stored=memory(),retry=memory();
  const api=service(async(url,req)=>{
    assert.match(String(url),/\/functions\/v1\/auth02-register$/);
    assert.equal(req.headers.apikey,config.publishableKey);
    assert.equal(req.headers.Authorization,undefined);
    bodies.push(JSON.parse(req.body));
    if (++attempts === 1) throw new TypeError('connection lost');
    return json({status:'registered_active'},201);
  },stored,retry);
  const input={code,email:'SOMEONE@example.com',password:'good-password-for-test',playerName:'Pixel_Fox'};
  await assert.rejects(api.register(input),e=>e instanceof PlayerAuthError && e.code==='NETWORK' && /rejestracją/.test(e.message));
  const pending=retry.getItem(REGISTRATION_RETRY_STORAGE_KEY);
  assert.ok(pending);
  assert.ok(!pending.includes(code));
  assert.ok(!pending.includes('SOMEONE@example.com'));
  assert.ok(!pending.includes(input.password));
  assert.match(JSON.parse(pending).digest,/^[0-9a-f]{64}$/);
  const finished=await api.register(input);
  assert.equal(finished.status,'registered_active');
  assert.equal(bodies[0].request_key,bodies[1].request_key);
  assert.equal(bodies[0].player_name,input.playerName);
  assert.equal(bodies[0].email,'someone@example.com');
  assert.equal(bodies[1].code,code);
  assert.equal(retry.getItem(REGISTRATION_RETRY_STORAGE_KEY),null);
  assert.equal(stored.getItem(PLAYER_AUTH_STORAGE_KEY),null);
});

test('AUTH-04 register rejects bad input without a server call and does not use Supabase public signup',async()=>{
  let count=0;
  const api=service(async()=>{ count++;return json({status:'already_completed'}); });
  await assert.rejects(api.register({code:'bad',email:'a@example.com',playerName:'X',password:'sufficient-password'}),e=>e.code==='INVALID_CODE');
  await assert.rejects(api.register({code,email:'not-email',playerName:'X',password:'sufficient-password'}),e=>e.code==='INVALID_EMAIL');
  assert.equal(count,0);
  const source=readFileSync(join(root,'js/player-auth.js'),'utf8');
  assert.doesNotMatch(source,/\/auth\/v1\/signup/);
  assert.doesNotMatch(source,/service_role|sb_secret_|SUPABASE_SERVICE_ROLE_KEY/);
});

test('AUTH-04 login verifies session, loads own profile and logout removes browser session',async()=>{
  const calls=[];
  const stored=memory();
  const api=service(async(url,req)=>{
    const u=new URL(url);
    calls.push({path:u.pathname,headers:req.headers,method:req.method});
    if (u.pathname.endsWith('/token')) return json(validSession);
    if (u.pathname.endsWith('/auth/v1/user')) return json(account);
    if (u.pathname.endsWith('/player_accounts')) {
      assert.match(u.search,/user_id=eq\./);
      assert.equal(req.headers.Authorization,'Bearer '+validSession.access_token);
      return json([{player_name:'Pixel_Fox',status:'active'}]);
    }
    if (u.pathname.endsWith('/logout')) return new Response(null,{status:204});
    throw new Error('unexpected '+u.pathname);
  },stored);
  await api.signIn({email:'SOMEONE@example.com',password:'good-password-for-test'});
  const loaded=await api.currentAccount();
  assert.equal(loaded.profile.player_name,'Pixel_Fox');
  assert.equal(loaded.user.id,userId);
  assert.ok(stored.getItem(PLAYER_AUTH_STORAGE_KEY)?.includes('refresh_token'));
  await api.signOut();
  assert.equal(stored.getItem(PLAYER_AUTH_STORAGE_KEY),null);
  assert.equal(await api.currentAccount(),null);
  assert.ok(calls.some(c=>c.path.endsWith('/logout')));
});

test('AUTH-04 concurrent account reads share one refresh operation',async()=>{
  let refreshCalls=0;
  const stored=memory();
  stored.setItem(PLAYER_AUTH_STORAGE_KEY,JSON.stringify({...validSession,expires_at:1}));
  const api=service(async(url)=>{
    const u=new URL(url);
    if (u.pathname.endsWith('/token')) {
      refreshCalls++;
      await new Promise(resolve=>setTimeout(resolve,10));
      return json(validSession);
    }
    if (u.pathname.endsWith('/user')) return json(account);
    if (u.pathname.endsWith('/player_accounts')) return json([{player_name:'Pixel_Fox',status:'active'}]);
    throw new Error('unexpected '+u.pathname);
  },stored);
  const result=await Promise.all([api.currentAccount(),api.currentAccount()]);
  assert.equal(refreshCalls,1);
  assert.equal(result[0].user.id,result[1].user.id);
});

test('AUTH-04A code-only flow never triggers SMTP/recovery endpoints or accepts URL tokens',()=>{
  assert.equal(parsePlayerAuthHash('#access_token=x&refresh_token=y&type=recovery').kind,'unsupported');
  assert.equal(parsePlayerAuthHash('#access_token=x&refresh_token=y&type=signup').kind,'unsupported');
  const source=readFileSync(join(root,'js/player-auth.js'),'utf8');
  const ui=readFileSync(join(root,'js/player-auth-ui.js'),'utf8');
  const register=readFileSync(join(root,'supabase/functions/auth02-register/index.ts'),'utf8');
  assert.doesNotMatch(source,/\/auth\/v1\/(recover|resend)/);
  assert.doesNotMatch(ui,/requestPasswordReset|resendSignupConfirmation|acceptCallback/);
  assert.match(register,/email_confirm:true/);
  assert.match(register,/auth02_email_ownership_unverified:true/);
  assert.doesNotMatch(register,/auth\.admin\.inviteUserByEmail/);
});

test('AUTH05C.2 public code-registration endpoint requires JWT verification OFF and CORS preflight',()=>{
  const configToml=readFileSync(join(root,'supabase/config.toml'),'utf8');
  const http=readFileSync(join(root,'supabase/functions/_shared/http.ts'),'utf8');
  assert.match(configToml,/\[functions\.auth02-register\]\s*verify_jwt = false/);
  assert.match(configToml,/\[functions\.auth02-admin\]\s*verify_jwt = true/);
  assert.match(configToml,/\[functions\.auth05-game\]\s*verify_jwt = true/);
  assert.match(http,/DEFAULT_ALLOWED_ORIGIN = 'https:\/\/followyes\.github\.io'/);
  assert.match(http,/if \(req\.method==='OPTIONS'\) return new Response\(null,\{status:204,headers:corsHeaders\(origin\)\}\)/);
});

test('AUTH05C-FINAL root shows only account UI; Admin codes reveal on demand',()=>{
  const html=readFileSync(join(root,'index.html'),'utf8');
  const css=readFileSync(join(root,'css/style.css'),'utf8');
  const admin=readFileSync(join(root,'js/admin-users-ui.js'),'utf8');
  const adminHtml=readFileSync(join(root,'admin/index.html'),'utf8');
  assert.match(html,/id="account-dialog"[^>]+role="dialog"[^>]+aria-modal="true"/);
  assert.match(html,/auth05c-game-ui\.js\?v=auth05final1/);
  assert.doesNotMatch(html,/src="\.\/js\/game\.js/);
  assert.match(html,/data-account-panel="register"/);
  assert.doesNotMatch(html,/data-account-panel="(update|forgot|resend|confirm)"/);
  assert.match(html,/Na razie nie ma odzyskiwania hasła/);
  assert.doesNotMatch(html,/Wyślij e-mail potwierdzający|Nie pamiętasz hasła/);
  assert.match(css,/\.account-dialog-backdrop\[hidden\]/);
  assert.match(admin, /item\.can_reveal/);
  assert.doesNotMatch(admin,/issuedCodes|renderIssued|copyAll/);
  assert.match(admin,/Kod skopiowany!/);
  assert.match(adminHtml,/id="users-toast"[^>]+aria-live="polite"/);
  assert.doesNotMatch(adminHtml,/value="revoked">Unieważnione/);
  assert.equal((adminHtml.match(/data-users-choice/g) || []).length,5);
});

test('AUTH05C.2 password eyes are present in login and registration fields on canonical root',()=>{
  const fields=[
    ['account-login-password','password','current-password'],
    ['account-register-password','password','new-password'],
    ['account-register-confirm-password','confirmPassword','new-password']
  ];
  for(const page of ['index.html']) {
    const html=readFileSync(join(root,page),'utf8');
    for(const [id,name,autocomplete] of fields) {
      assert.match(html,new RegExp(`<input id="${id}" name="${name}" type="password" autocomplete="${autocomplete}"`));
      assert.match(html,new RegExp(`type="button" data-account-password-toggle="${id}"[\\s\\S]*?aria-label="Pokaż hasło" aria-pressed="false"`));
    }
    assert.equal((html.match(/class="account-password-toggle"/g)||[]).length,3);
  }
  const uiSource=readFileSync(join(root,'js/player-auth-ui.js'),'utf8');
  assert.match(uiSource,/event\.target\.closest\('\[data-account-password-toggle\]'\)/);
});

test('AUTH05C.2 visibility toggle updates accessibility and closing always clears revealed secrets',()=>{
  const ids=['account-login-password','account-register-password','account-register-confirm-password'];
  const inputs=new Map(ids.map((id,i)=>[id,{name:i===2?'confirmPassword':'password',type:'password',value:'secret-'+i}]));
  const toggles=ids.map(id=>({
    dataset:{accountPasswordToggle:id},title:'Pokaż hasło',attrs:{'aria-pressed':'false'},
    setAttribute(name,value){this.attrs[name]=value;},getAttribute(name){return this.attrs[name];}
  }));
  const codeInput={name:'code',type:'text',value:'a-test-code'};
  const ui=Object.create(PlayerAuthUI.prototype);
  ui.doc={getElementById:id=>inputs.get(id),body:{classList:{remove(){}}}};
  ui.dialog={querySelectorAll:selector=>selector==='[data-account-password-toggle]'?toggles:
    selector==='input'?[...inputs.values(),codeInput]:[]};
  ui.backdrop={hidden:false};ui.opened=true;ui.busy=false;ui.notice=()=>{};
  ui.setPasswordVisibility(toggles[1],true);
  assert.equal(inputs.get(ids[1]).type,'text');
  assert.equal(toggles[1].attrs['aria-pressed'],'true');
  assert.equal(toggles[1].attrs['aria-label'],'Ukryj hasło');
  ui.maskPasswords();
  assert.equal(inputs.get(ids[1]).type,'password');
  assert.equal(toggles[1].attrs['aria-pressed'],'false');
  ui.setPasswordVisibility(toggles[0],true);
  ui.setPasswordVisibility(toggles[2],true);
  ui.close();
  assert.equal(ui.opened,false);
  assert.equal(ui.backdrop.hidden,true);
  assert.deepEqual([...inputs.values()].map(value=>[value.type,value.value]),[
    ['password',''],['password',''],['password','']
  ]);
  assert.equal(codeInput.value,'');
  assert.ok(toggles.every(toggle=>toggle.attrs['aria-pressed']==='false'));
});

test('AUTH05C.3 native invalid fields replace stale transport errors even without a submit event',()=>{
  const listener = () => ({callbacks:new Map(),addEventListener(kind,handler){
    this.callbacks.set(kind,handler);
  }});
  const invalidInput={name:'password',validity:{tooShort:true,valueMissing:false}};
  const loginForm={...listener(),querySelector:()=>null};
  const registerForm={...listener(),querySelector:selector=>selector==='input:invalid'?invalidInput:null};
  const elements={
    'account-login-form':loginForm,'account-register-form':registerForm,
    'account-signout':listener()
  };
  const ui=Object.create(PlayerAuthUI.prototype);
  ui.entry=listener();ui.closeButton=listener();ui.backdrop=listener();ui.dialog=listener();
  ui.doc={getElementById:id=>elements[id]};
  ui.message={textContent:'Nie udało się połączyć z rejestracją.',hidden:false,dataset:{tone:'error'}};
  ui.busy=false;
  ui.bind();
  registerForm.callbacks.get('invalid')({target:invalidInput});
  assert.equal(ui.message.textContent,'Hasło musi mieć co najmniej 12 znaków.');
  assert.equal(ui.message.dataset.tone,'error');
  registerForm.callbacks.get('input')();
  assert.equal(ui.message.hidden,true);
  assert.equal(ui.message.textContent,'');
  invalidInput.name='confirmPassword';invalidInput.validity={valueMissing:true};
  assert.equal(ui.invalidFieldMessage(invalidInput),'Powtórz hasło.');
  invalidInput.name='email';invalidInput.validity={typeMismatch:true};
  assert.equal(ui.invalidFieldMessage(invalidInput),'Podaj prawidłowy adres e-mail.');
});

test('AUTH05C.3 registration visibly enters busy state and recovers on failed transport',async()=>{
  const attrs=new Map();
  const submit={textContent:'Utwórz konto',disabled:false,
    setAttribute:(key,value)=>attrs.set(key,value),removeAttribute:key=>attrs.delete(key)};
  const input={disabled:false};
  const ui=Object.create(PlayerAuthUI.prototype);
  ui.busy=false;ui.view='register';ui.closeButton={};
  ui.panels=[{dataset:{accountPanel:'register'},querySelector:()=>submit}];
  ui.dialog={querySelectorAll:()=>[input,submit]};
  ui.message={textContent:'',hidden:true,dataset:{tone:'neutral'}};
  await ui.act(async()=>{
    assert.equal(ui.busy,true);
    assert.equal(submit.textContent,'Tworzenie konta…');
    assert.equal(attrs.get('aria-busy'),'true');
    assert.equal(input.disabled,true);
    throw new PlayerAuthError('NETWORK','Nie udało się połączyć z rejestracją.');
  },{pendingText:'Tworzenie konta…'});
  assert.equal(ui.busy,false);
  assert.equal(input.disabled,false);
  assert.equal(submit.textContent,'Utwórz konto');
  assert.equal(attrs.has('aria-busy'),false);
  assert.equal(ui.message.textContent,'Nie udało się połączyć z rejestracją.');
  assert.equal(ui.message.dataset.tone,'error');
  const css=readFileSync(join(root,'css/style.css'),'utf8');
  assert.match(css,/\.account-primary:hover:not\(:disabled\)/);
});

test('AUTH05C.4 in-browser probe sends GET only, first simple then JSON-header preflight, with no registration data',async()=>{
  const calls=[];
  const api=service(async(url,init)=>{
    calls.push({url,init});
    return json({error:'METHOD_NOT_ALLOWED'},405);
  });
  const result=await api.diagnoseRegistrationTransport();
  assert.equal(result.verdict,'GET_AND_PREFLIGHT_OK');
  assert.deepEqual([result.simple.status,result.preflight.status],[405,405]);
  assert.equal(calls.length,2);
  for(const {url,init} of calls){
    assert.equal(new URL(url).pathname,'/functions/v1/auth02-register');
    assert.equal(init.method,'GET');
    assert.equal(init.mode,'cors');
    assert.equal(init.credentials,'omit');
    assert.equal(init.body,undefined);
    assert.equal(init.headers.Authorization,undefined);
    assert.equal(new URL(url).search,'');
    assert.equal(new URL(url).hash,'');
  }
  assert.deepEqual(Object.keys(calls[0].init.headers),['Accept']);
  assert.equal(calls[0].init.headers.apikey,undefined);
  assert.equal(calls[1].init.headers.apikey,config.publishableKey);
  assert.equal(calls[1].init.headers['Content-Type'],'application/json');
  assert.equal(calls[1].init.headers.Accept,'application/json');
  assert.equal(api.retryStorage.entries().length,0);
  assert.equal(api.storage.entries().length,0);
});

test('AUTH05C.4 basic fetch failure skips preflight and never claims CORS root cause',async()=>{
  let attempts=0;
  const api=service(async()=>{attempts++;throw new TypeError('secret-not-for-ui');});
  const report=await api.diagnoseRegistrationTransport();
  assert.equal(attempts,1);
  assert.deepEqual([report.simple.kind,report.preflight,report.verdict],['FETCH_FAILED',null,'SIMPLE_FAILED']);
  const ui=Object.create(PlayerAuthUI.prototype);
  const message=ui.connectionDiagnosticMessage(report);
  assert.match(message,/Możliwa blokada/);
  assert.doesNotMatch(message,/secret-not-for-ui/);
});

test('AUTH05C.4 preflight failure and unexpected gateway status are distinct from success',async()=>{
  let attempts=0;
  const api=service(async()=>{
    if(++attempts===1) return json({error:'METHOD_NOT_ALLOWED'},405);
    throw Object.assign(new Error('blocked'),{name:'AbortError'});
  });
  const report=await api.diagnoseRegistrationTransport();
  assert.equal(report.verdict,'PREFLIGHT_FAILED');
  assert.equal(report.preflight.kind,'TIMEOUT');
  const ui=Object.create(PlayerAuthUI.prototype);
  assert.match(ui.connectionDiagnosticMessage(report),/Test nagłówków: timeout/);
  const gateway=service(async()=>json({error:'Unauthorized'},401));
  const failure=await gateway.diagnoseRegistrationTransport();
  assert.equal(failure.verdict,'SIMPLE_FAILED');
  assert.equal(failure.simple.status,401);
  assert.match(ui.connectionDiagnosticMessage(failure),/HTTP 401/);
});

test('AUTH05C.4 on-demand diagnostic works before code submission and clears on any form action',async()=>{
  const attrs=new Map();
  const submit={textContent:'Utwórz konto',disabled:false,
    setAttribute:(key,value)=>attrs.set(key,value),removeAttribute:key=>attrs.delete(key)};
  const controls=[submit,{disabled:false}];
  const ui=Object.create(PlayerAuthUI.prototype);
  ui.busy=false;ui.view='register';ui.closeButton={};
  ui.panels=[{dataset:{accountPanel:'register'},querySelector:()=>submit}];
  ui.dialog={querySelectorAll:()=>controls};
  ui.message={textContent:'',hidden:true,dataset:{tone:'neutral'}};
  ui.connectivity={hidden:false};
  ui.connectivityButton={textContent:'Sprawdź połączenie',disabled:false};
  ui.connectivityResult={textContent:'',hidden:true,dataset:{}};
  ui.service={diagnoseRegistrationTransport:async()=>({
    simple:{kind:'OK',status:405},preflight:{kind:'OK',status:405},verdict:'GET_AND_PREFLIGHT_OK'
  })};
  // User can inspect transport before any registration attempt or code entry.
  await ui.diagnoseRegistrationConnection();
  assert.match(ui.connectivityResult.textContent,/Nie sprawdzano wysyłki rejestracji \(POST\)/);
  assert.equal(ui.connectivityResult.dataset.verdict,'GET_AND_PREFLIGHT_OK');
  await ui.act(async()=>{throw new PlayerAuthError('NETWORK','Nie udało się połączyć z rejestracją.');},
    {pendingText:'Tworzenie konta…'});
  assert.equal(ui.connectivityResult.hidden,true);
  await ui.diagnoseRegistrationConnection();
  assert.match(ui.connectivityResult.textContent,/Nie sprawdzano wysyłki rejestracji \(POST\)/);
  assert.equal(ui.connectivityResult.dataset.verdict,'GET_AND_PREFLIGHT_OK');
  assert.equal(ui.connectivityButton.disabled,false);
  ui.notice('');
  assert.equal(ui.connectivity.hidden,false);
  assert.equal(ui.connectivityResult.hidden,true);
  await ui.act(async()=>{throw new PlayerAuthError('INVALID_CODE');},{pendingText:'Tworzenie konta…'});
  assert.equal(ui.connectivityResult.hidden,true);
  ui.view='login';
  await ui.diagnoseRegistrationConnection();
  assert.equal(ui.connectivityResult.hidden,true);
});

test('AUTH05C.4 connectivity test is available on canonical root, only inside the registration panel',()=>{
  for(const page of ['index.html']){
    const html=readFileSync(join(root,page),'utf8');
    assert.match(html,/id="account-connectivity" class="account-connectivity">/);
    assert.match(html,/id="account-connectivity-check" type="button">Sprawdź połączenie/);
    assert.match(html,/id="account-connectivity-result"[^>]+aria-live="polite" hidden/);
    assert.match(html,/style\.css\?v=auth05final1/);
    assert.ok(html.indexOf('id="account-connectivity"')>html.indexOf('id="account-register-form"'));
    assert.ok(html.indexOf('id="account-connectivity"')<html.indexOf('data-account-panel="account"'));
  }
  assert.match(readFileSync(join(root,'js/auth05c-game-ui.js'),'utf8'),/player-auth-ui\.js\?v=auth05final1/);
  assert.match(readFileSync(join(root,'js/player-auth-ui.js'),'utf8'),/from '\.\/player-auth\.js\?v=auth05final1'/);
  assert.match(readFileSync(join(root,'js/auth05c-game-ui.js'),'utf8'),/from '\.\/player-auth\.js\?v=auth05final1'/);
});
