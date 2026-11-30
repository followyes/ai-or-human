import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {listAdminResults,deleteAdminResult,clearAdminResults,normalizeResultFilters,dateInputRange} from '../js/admin-results.js';

const read=(path)=>readFileSync(new URL(path,import.meta.url),'utf8');
const account='11111111-1111-4111-8111-111111111111';
const game='22222222-2222-4222-8222-222222222222';
const config={projectUrl:'https://test.supabase.co',publishableKey:'sb_publishable_ABC'};
const session={access_token:'jwt-test-only'};
const row={game_id:game,user_id:account,player_name:'Riv',email:'riv@test.pl',mode:'classic',attempts:20,correct_answers:18,accuracy_percent:90,finished_at:'2026-11-30T12:00:00Z'};

function mocked(data,code=200){
  const calls=[];
  const fetchImpl=async (url,req)=>{
    assert.equal(url,`${config.projectUrl}/functions/v1/auth05-game`);
    assert.equal(req.method,'POST');
    assert.equal(req.headers.Authorization,`Bearer ${session.access_token}`);
    assert.equal(req.headers.apikey,config.publishableKey);
    const body=JSON.parse(req.body);
    calls.push(body);
    return {ok:code>=200 && code<300,status:code,json:async()=>data};
  };
  return {calls,opts:{session,config,fetchImpl}};
}

test('AUTH05D Admin Wyniki uses only logged-in auth05-game and real account/game IDs',async()=>{
  const {calls,opts}=mocked({total:2,items:[row]});
  const result=await listAdminResults({...opts,page:1,filters:{search:'Riv',mode:'classic'}});
  assert.equal(result.rows[0].user_id,account);
  assert.equal(result.rows[0].game_id,game);
  assert.deepEqual(calls,[{action:'admin_results',limit:25,offset:25,
    filters:{search:'Riv',mode:'classic',difficulty:'',from:null,until:null,sort:'newest'}}]);
  assert.equal(result.hasNext,false);
});

test('AUTH05D Admin single-delete targets only game_id, clear requires server confirmation',async()=>{
  const item=mocked({deleted:1});
  assert.equal(await deleteAdminResult(game,item.opts),1);
  assert.deepEqual(item.calls,[{action:'admin_delete_result',game_id:game}]);
  const all=mocked({deleted:2});
  assert.equal(await clearAdminResults(all.opts),2);
  assert.deepEqual(all.calls,[{action:'admin_clear_results'}]);
  await assert.rejects(deleteAdminResult('browser-id',item.opts),/identyfikator/);
  await assert.rejects(clearAdminResults(mocked({deleted:'2'}).opts),/potwierdził/);
});

test('AUTH05D rejects anonymous access, invalid server rows and non-admin responses',async()=>{
  await assert.rejects(listAdminResults({config,fetchImpl:async()=>{throw new Error('must not fetch');}}),/Zaloguj/);
  await assert.rejects(listAdminResults(mocked({total:1,items:[{...row,user_id:'browser'}]}).opts),/potwierdził/);
  await assert.rejects(listAdminResults(mocked({error:'ADMIN_FORBIDDEN'},403).opts),/brak dostępu/);
});

test('AUTH05D filters are strict and explicit, with half-open date range',()=>{
  assert.deepEqual(normalizeResultFilters(),{search:'',mode:'',difficulty:'',from:null,until:null,sort:'newest'});
  const {fromInstant,untilInstant}=dateInputRange('2026-11-29','2026-11-30');
  assert.ok(Date.parse(untilInstant)>Date.parse(fromInstant));
  assert.throws(()=>normalizeResultFilters({mode:'guest'}),/filtry/);
  assert.throws(()=>normalizeResultFilters({mode:'classic',difficulty:'hard'}),/filtry/);
  assert.throws(()=>normalizeResultFilters({search:'X'.repeat(81)}),/filtry/);
  assert.throws(()=>normalizeResultFilters({fromInstant:untilInstant,untilInstant:fromInstant}),/zakres/);
});

test('AUTH05D deployment contract contains no legacy results read or browser identity',()=>{
  const api=read('../js/admin-results.js');
  const ui=read('../js/admin-results-ui.js');
  const edge=read('../supabase/functions/auth05-game/index.ts');
  const html=read('../admin/index.html');
  const admin=read('../admin/admin.js');
  assert.doesNotMatch(api,/\/rest\/v1\/game_results|localStorage|sessionStorage/);
  assert.doesNotMatch(ui,/browser_id|player_id|client_session_id|auth01/);
  assert.match(ui,/record\.user_id/);
  assert.match(ui,/record\.game_id/);
  assert.match(html,/id="results-workspace"/);
  assert.match(admin,/auth05d1/);
  assert.match(edge,/if \(body\.action==='admin_results'\)/);
  assert.match(edge,/p_filters:filters/);
  assert.match(edge,/if \(body\.action==='admin_delete_result'\)/);
  assert.match(edge,/if \(body\.action==='admin_clear_results'\)/);
  assert.match(edge,/const actor=await ensureAdmin\(req\)/);
  assert.doesNotMatch(edge,/admin_delete_game_result|admin_clear_game_results/);
});
