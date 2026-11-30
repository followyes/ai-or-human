import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,existsSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import {listGameImages,AdminContentError} from '../js/admin-content.js';
import {privateAssetAction} from '../js/admin-private-assets.js';
import {resolveSupabasePublicConfig} from '../js/supabase-public-config.js';
import {REGISTRATION_LINK_BASE,buildInvitationLink} from '../supabase/functions/_shared/auth02-core.mjs';

const read=path=>readFileSync(new URL(path,import.meta.url),'utf8');
const config={projectUrl:'https://unit-test.supabase.co',publishableKey:'sb_publishable_test'};
const session={access_token:'fake-jwt-only-for-local-mock'};
const row={id:'11111111-1111-4111-8111-111111111111',content_class:'ai',
  storage_bucket:'game-images',storage_path:'ai/private-original.avif',
  thumbnail_path:'ai/_previews/v1/private-original.avif',is_active:true};
const ok=json=>({ok:true,status:200,json:async()=>json});

test('one entry: root Auth-only, preview redirects hash, never load guest runtime',()=>{
  const root=read('../index.html');
  const preview=read('../preview/index.html');
  const ui=read('../js/auth05c-game-ui.js');
  assert.match(root,/src="\.\/js\/auth05c-game-ui\.js\?v=auth05final2"/);
  assert.doesNotMatch(root,/src="\.\/js\/(game|player-profiles)\.js/);
  assert.match(preview,/location\.replace\(new URL\('\.\.\/' \+ location\.search \+ location\.hash/);
  assert.doesNotMatch(preview,/auth05c-game-ui\.js|id="game-screen"/);
  assert.match(ui,/accountPlayability\(profile\)/);
  assert.match(ui,/auth\.game\('start'/);
  assert.match(ui,/auth\.game\('my_results'/);
  assert.equal(existsSync(new URL('../js/game.js',import.meta.url)),false);
  assert.equal(existsSync(new URL('../js/content-source.js',import.meta.url)),false);
  const workflow=read('../.github/workflows/pages.yml');
  assert.match(workflow,/test ! -e dist\/js\/game\.js/);
  assert.match(workflow,/test ! -e dist\/js\/content-source\.js/);
});

test('decoded private AVIF actually becomes visible before choices unlock',async()=>{
  const ui=read('../js/auth05c-game-ui.js');
  const css=read('../css/style.css');
  assert.match(css,/#game-image\s*\{[^}]*opacity:\s*0\s*;/);
  assert.match(css,/#game-image\.is-ready\s*\{[^}]*opacity:\s*1\s*;/);

  const loadSource=ui.slice(ui.indexOf('async function loadCard()'),ui.indexOf('\nfunction startTimer('));
  const homeSource=ui.slice(ui.indexOf('function home()'),ui.indexOf('\nasync function start()'));
  assert.match(homeSource,/picture\.classList\.remove\('is-ready'\)/);
  assert.match(homeSource,/picture\.removeAttribute\('src'\)/);

  const classes=new Set();
  const picture={
    src:'data:image/avif;base64,OLD',alt:'',
    classList:{add:name=>classes.add(name),remove:name=>classes.delete(name)},
    removeAttribute(name){if(name==='src')this.src='';},
    async decode(){assert.match(this.src,/^data:image\/avif;base64,/);}
  };
  classes.add('is-ready');
  const imageData='data:image/avif;base64,AAAA';
  const events=[];
  const context={
    generation:0,game:{game_id:'round'},card:null,mode:'classic',stage:'home',
    cancelTimer(){},feedback:{clear(){}},streakReward:{clear(){}},
    el:id=>id==='game-image'?picture:{},
    setAnswersEnabled:value=>{
      events.push(value?'answers-ready':'answers-disabled');
      if(value) assert.equal(classes.has('is-ready'),true);
    },
    activateScreen(){},
    swipe:{prepareHidden(){},async reveal(){
      assert.equal(classes.has('is-ready'),true);
      events.push('revealed');
    }},
    auth:{async game(action){
      if(action==='card'){
        assert.equal(classes.has('is-ready'),false,'previous card must be hidden');
        assert.equal(picture.src,'','previous AVIF must be cleared');
        return {card_id:'current',image_url:imageData};
      }
      if(action==='reveal') return {seconds:7};
      throw new Error('Unexpected game action: '+action);
    }},
    Image:class {src='';async decode(){assert.equal(this.src,imageData);}},
    awaitPaint:async()=>{},startTimer(){},
    showError(error){throw error;}
  };
  const loadCard=runInNewContext(`${loadSource}\nloadCard`,context);
  await loadCard();
  assert.equal(picture.src,imageData);
  assert.equal(picture.alt,'Obraz do oceny');
  assert.equal(classes.has('is-ready'),true);
  assert.deepEqual(events,['answers-disabled','revealed','answers-ready']);
});

test('all invitations now point to canonical root; old preview remains a redirect',()=>{
  assert.equal(REGISTRATION_LINK_BASE,'https://followyes.github.io/ai-or-human/');
  const link=buildInvitationLink('AOH-ABCDEFGH-ABCDEFGH-ABCDEFGH-ABCDEFGH');
  assert.equal(new URL(link).pathname,'/ai-or-human/');
  assert.ok(new URL(link).hash.startsWith('#register='));
  assert.match(read('../js/admin-users.js'),/url\.pathname!=='\/ai-or-human\/'/);
});

test('Admin inventory gets private signed URLs in batches with admin JWT, no public API',async()=>{
  const calls=[];
  const items=[row];
  const fetchImpl=async(url,options)=>{
    calls.push({url:String(url),options});
    const requestUrl=String(url);
    if(requestUrl.includes('/rest/v1/game_images'))
      return ok(calls.filter(item=>item.url.includes('/rest/v1/game_images')).length===1?items:[]);
    if(requestUrl.includes('/storage/v1/object/sign/game-images')) {
      const request=JSON.parse(options.body);
      assert.deepEqual(request.paths,[row.storage_path,row.thumbnail_path]);
      assert.equal(request.expiresIn,3600);
      assert.equal(options.headers.Authorization,'Bearer fake-jwt-only-for-local-mock');
      return ok(request.paths.map(path=>({path,
        signedURL:`/object/sign/game-images/${path}?token=private-only`})));
    }
    throw new Error('Unexpected public or other request: '+requestUrl);
  };
  const inventory=await listGameImages({session,config,fetchImpl,pageSize:250,maxPages:2});
  assert.equal(inventory.length,1);
  assert.match(inventory[0].signed_url,/\/storage\/v1\/object\/sign\/game-images\/ai\/private-original\.avif\?token=/);
  assert.match(inventory[0].thumbnail_signed_url,/\/storage\/v1\/object\/sign\/game-images\/ai\/_previews\//);
  assert.doesNotMatch(JSON.stringify(inventory),/\/object\/public\//);
  assert.equal(calls.filter(call=>call.url.includes('/storage/v1/object/sign/')).length,1);
});

test('Admin signing rejects untrusted host, missing token and incomplete private URLs',async()=>{
  const bads=['https://evil.test/object/sign/game-images/ai/x.avif?token=bad',
    '/object/sign/game-images/ai/x.avif','/object/public/game-images/ai/x.avif?token=bad'];
  for(const signedURL of bads) {
    let seen=0;
    await assert.rejects(listGameImages({session,config,maxPages:2,
      fetchImpl:async(url)=>{
        if(String(url).includes('/rest/v1/game_images')) return ok(seen++===0?[row]:[]);
        return ok([row.storage_path,row.thumbnail_path].map(path=>({path,signedURL})));
      }}),error=>error instanceof AdminContentError && error.code==='PRIVATE_URL_INVALID');
  }
});

test('Admin inventory remains usable when only an optional private thumbnail is missing',async()=>{
  let page=0;
  const items=await listGameImages({session,config,maxPages:2,fetchImpl:async(url)=>{
    if(String(url).includes('/rest/v1/game_images')) return ok(page++===0?[row]:[]);
    return ok([
      {path:row.storage_path,signedURL:`/object/sign/game-images/${row.storage_path}?token=ok`},
      {path:row.thumbnail_path,error:'Object not found'}
    ]);
  }});
  assert.equal(items.length,1);
  assert.match(items[0].signed_url,/token=ok/);
  assert.equal(items[0].thumbnail_signed_url,null);
});

test('Admin deletion uses only server guard and no private-copy staging',async()=>{
  const admin=read('../admin/admin.js');
  const edge=read('../supabase/functions/auth05-game/index.ts');
  assert.doesNotMatch(read('../admin/index.html'),/inventory-private-stage/);
  assert.doesNotMatch(admin,/stagePrivateLibrary|unstage_asset|stage_asset/);
  assert.match(admin,/privateAssetAction\('guard_delete',image\.id,currentSession\)/);
  assert.match(edge,/auth05_asset_removal_details/);
  assert.doesNotMatch(edge,/\.copy\(|\.remove\(\[details\.private_path\]\)|createSignedUrl/);
  const result=await privateAssetAction('guard_delete',row.id,session,{
    fetchImpl:async(url,options)=>{
      assert.match(url,/\/functions\/v1\/auth05-game$/);
      assert.deepEqual(JSON.parse(options.body),{action:'guard_delete',image_id:row.id});
      return ok({status:'allowed'});
    }
  });
  assert.equal(result,'allowed');
});

test('one-bucket backend resolves private object without exposing a signed class path',()=>{
  const edge=read('../supabase/functions/auth05-game/index.ts');
  assert.match(edge,/auth05_resolve_image_path/);
  assert.match(edge,/MAX_IMAGE_BYTES/);
  assert.match(edge,/data:image\/avif;base64/);
  assert.doesNotMatch(edge,/signed\.signedUrl|destinationBucket/);
});

test('publishable key config only, never secrets',()=>{
  assert.equal(resolveSupabasePublicConfig(config).configured,true);
  assert.throws(()=>resolveSupabasePublicConfig({...config,publishableKey:'sb_secret_x'}),
    error=>error.code==='SUPABASE_SECRET_KEY_FORBIDDEN');
});
