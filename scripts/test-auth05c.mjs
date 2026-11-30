import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {accountPlayability,PlayerAuthService,PlayerAuthError} from '../js/player-auth.js';
import {validateIssueForm} from '../js/admin-users.js';
import {validateBatch} from '../supabase/functions/_shared/auth02-core.mjs';
import {privateAssetAction} from '../js/admin-private-assets.js';

const read = file => readFileSync(new URL(file,import.meta.url),'utf8');
const sql=read('../../OUTSIDE_REPO/SQL/AUTH_05C_LICENSE_AND_ACCESS.sql');
const edgeAdmin=read('../supabase/functions/auth02-admin/index.ts');
const edgeGame=read('../supabase/functions/auth05-game/index.ts');
const ui=read('../js/auth05c-game-ui.js');
const html=read('../preview/index.html');
const adminHtml=read('../admin/index.html');
const config={projectUrl:'https://test.supabase.co',publishableKey:'sb_publishable_test'};

test('AUTH05C two independent durations, allowed presets and no implicit default',()=>{
  assert.deepEqual(validateIssueForm(1,90,'3'),{count:1,days:90,license:'3'});
  assert.deepEqual(validateIssueForm(25,1,'lifetime'),{count:25,days:1,license:'lifetime'});
  assert.throws(()=>validateIssueForm(1,7,undefined),e=>e.code==='INVALID_LICENSE');
  assert.throws(()=>validateIssueForm(1,7,'365'),e=>e.code==='INVALID_LICENSE');
  for(const license of ['3','7','14','30','lifetime']) {
    const batch=validateBatch({count:1,days:7,license});
    assert.equal(batch.license_kind,license==='lifetime'?'lifetime':'limited');
  }
  assert.match(adminHtml,/id="users-license"/);
  assert.match(adminHtml,/Kod ważny przez/);
});

test('AUTH05C frontend licence decision: expiration boundary, blocked, Lifetime',()=>{
  const t=Date.parse('2026-11-18T12:00:00Z');
  const limited={status:'active',license_kind:'limited',license_expires_at:'2026-11-18T12:00:01Z'};
  assert.equal(accountPlayability(limited,t),'active');
  assert.equal(accountPlayability(limited,t+1000),'expired');
  assert.equal(accountPlayability({...limited,status:'blocked'},t),'blocked');
  assert.equal(accountPlayability({...limited,license_expires_at:null},t),'expired');
  assert.equal(accountPlayability({status:'active',license_kind:'lifetime',license_expires_at:null},t),'active');
  assert.equal(accountPlayability(null,t),'unregistered');
});

test('AUTH05C SQL grant is atomic with code consumption and idempotent on retry',()=>{
  assert.match(sql,/BEGIN;/);
  assert.match(sql,/ADD COLUMN license_kind text NOT NULL DEFAULT 'lifetime'/);
  assert.match(sql,/v_activated := clock_timestamp\(\)/);
  assert.match(sql,/INSERT INTO public\.player_accounts\([\s\S]*?license_activated_at,license_expires_at/);
  assert.match(sql,/v_activated\+make_interval\(days=>v_code\.license_days\)/);
  assert.match(sql,/IF v_attempt\.state='committed'[\s\S]*?RETURN jsonb_build_object\('ok',true,'state','committed'\)/);
  assert.match(sql,/DELETE FROM private\.registration_code_envelopes WHERE code_id=v_attempt\.code_id/);
  assert.match(sql,/CREATE OR REPLACE FUNCTION private\.auth05_assert_active/);
  assert.match(sql,/v_expires>clock_timestamp\(\)/);
  assert.match(sql,/IS NOT TRUE THEN/);
  assert.match(sql,/FOR SHARE/);
  assert.match(sql,/TO service_role/);
  assert.doesNotMatch(sql,/GRANT EXECUTE ON FUNCTION .* TO anon/);
  assert.doesNotMatch(sql,/DROP TABLE|TRUNCATE|DELETE FROM public\.game_results/i);
});

test('AUTH05C admin SQL issue validates explicit licence on every code',()=>{
  assert.match(sql,/v_license_kind := v_item->>'license_kind'/);
  assert.match(sql,/v_license_days := NULLIF\(v_item->>'license_days',''\)::integer/);
  assert.match(sql,/v_license_days IN \(3,7,14,30\)/);
  assert.match(sql,/mixed licences in one batch/);
  assert.match(edgeAdmin,/license_kind,license_days/);
  assert.match(edgeAdmin,/created\.license_kind!==license_kind/);
  assert.doesNotMatch(edgeAdmin,/serviceKey:.*?return respond/s);
});

test('AUTH05C private assets quota reservations are serialized; removal gated',()=>{
  assert.match(sql,/FROM private\.application_config c[\s\S]*?WHERE c\.id=1 FOR UPDATE/);
  assert.match(sql,/v_used\+v_pending\+v_bytes>v_quota/);
  assert.match(sql,/IMAGE_IN_ACTIVE_GAME/);
  assert.match(sql,/PRIVATE_COPY_STILL_PRESENT/);
  assert.match(edgeGame,/body\.action==='unstage_asset'/);
  assert.match(edgeGame,/\.remove\(\[details\.private_path\]\)/);
});

test('AUTH05C preview starts only private runtime; legacy root is isolated',()=>{
  assert.match(html,/src="\.\/js\/auth05c-game-ui\.js\?v=auth05c"/);
  assert.doesNotMatch(html,/src="\.\/js\/game\.js\?/);
  assert.match(read('../index.html'),/src="\.\/js\/game\.js\?v=/);
  assert.match(ui,/auth\.game\('start'/);
  assert.match(ui,/auth\.game\('card'/);
  assert.match(ui,/auth\.game\('reveal'/);
  assert.match(ui,/auth\.game\('answer'/);
  assert.match(ui,/auth\.game\('my_results'/);
  assert.doesNotMatch(ui,/game_images|game_results|localPlayers|playerId|content_class|answer_class/);
  assert.match(ui,/await preload\.decode\(\)/);
  assert.match(ui,/await awaitPaint\(\)/);
});

test('AUTH05C refuses game API without a JWT, then sends only the Auth bearer',async()=>{
  const requests=[];
  const service=new PlayerAuthService({config,storage:null,retryStorage:null,
    fetchImpl:async (url,options)=>{
      requests.push({url,options});
      return {ok:true,status:200,text:async()=>'{"game_id":"safe"}'};
    }});
  await assert.rejects(service.game('start',{request_key:'x'}),e=>e instanceof PlayerAuthError && e.code==='LOGIN_REQUIRED');
  assert.equal(requests.length,0);
  service.session={access_token:'eyJ.test.token',refresh_token:'refresh',expires_at:Math.ceil(Date.now()/1000)+3600,user:{id:'u',email:'a@example.com'}};
  const result=await service.game('start',{request_key:'x'});
  assert.equal(result.game_id,'safe');
  assert.equal(requests[0].options.headers.Authorization,'Bearer eyJ.test.token');
  assert.equal(JSON.parse(requests[0].options.body).action,'start');
  assert.match(requests[0].url,/\/functions\/v1\/auth05-game$/);
});

test('AUTH05C stage/removal API refuses invalid actions and unauthenticated calls',async()=>{
  await assert.rejects(privateAssetAction('delete','invalid',{access_token:'token'}));
  await assert.rejects(privateAssetAction('stage_asset','invalid',{access_token:'token'}));
  await assert.rejects(privateAssetAction('stage_asset','12345678-1234-4234-8234-123456789012',null));
});
