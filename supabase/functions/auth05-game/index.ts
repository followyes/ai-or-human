import { ensureUser, ensureAdmin, serviceClient } from '../_shared/db.ts';
import { methodAndOrigin, readJson, respond, handleError } from '../_shared/http.ts';
import { DomainError } from '../_shared/auth02-core.mjs';
import {
  PRIVATE_BUCKET, MAX_IMAGE_BYTES, uuid, startRequest,
  answerRequest, pageRequest, publicCard, cleanError
} from '../_shared/auth05-contract.mjs';

// AUTH05C: sole AUTH player game API; account licence checked in every SQL RPC.
// Each player call verifies a real Supabase Auth user and every SQL operation
// checks the current account status again while holding its game row lock.
// Service-role credentials never leave this Edge Function.
Deno.serve(async (req:Request): Promise<Response> => {
  const origin=req.headers.get('origin');
  const rejected=methodAndOrigin(req);
  if (rejected) return rejected;
  try {
    const body=await readJson(req);
    if (typeof body.action!=='string') throw new DomainError('UNKNOWN_ACTION');

    // Administrator-only deletion guard. There are NO duplicate objects,
    // staging operations, or user-facing public image endpoints.
    if (body.action==='guard_delete') {
      const actor=await ensureAdmin(req);
      const imageId=uuid(body.image_id);
      const db=serviceClient();
      await call(db,'auth05_asset_removal_details',{
        p_actor:actor,p_image_id:imageId
      });
      return respond(origin,200,{status:'allowed'});
    }
    if (body.action==='admin_results') {
      const actor=await ensureAdmin(req);
      const {limit,offset}=pageRequest(body);
      const filters=adminResultFilters(body.filters);
      const data=await call(serviceClient(),'auth05_admin_results',{
        p_actor:actor,p_limit:limit,p_offset:offset,p_filters:filters
      });
      return respond(origin,200,data);
    }
    if (body.action==='admin_delete_result') {
      const actor=await ensureAdmin(req);
      const deleted=await call(serviceClient(),'auth05_admin_delete_result',{
        p_actor:actor,p_game_id:uuid(body.game_id)
      });
      return respond(origin,200,{deleted});
    }
    if (body.action==='admin_clear_results') {
      const actor=await ensureAdmin(req);
      const deleted=await call(serviceClient(),'auth05_admin_clear_results',{
        p_actor:actor
      });
      return respond(origin,200,{deleted});
    }

    const {userId}=await ensureUser(req);
    const db=serviceClient();
    switch(body.action) {
      case 'start': {
        const setup=startRequest(body);
        const result=await call(db,'auth05_begin_game',{
          p_actor:userId,p_request_key:setup.requestKey,p_mode:setup.mode,
          p_classic_size:setup.cards,p_difficulty:setup.difficulty
        });
        return respond(origin,201,result);
      }
      case 'card': {
        const gameId=uuid(body.game_id);
        const card=await call(db,'auth05_get_card',{
          p_actor:userId,p_game_id:gameId
        });
        return respond(origin,200,await deliverCard(db,card));
      }
      case 'replace_card': {
        const card=await call(db,'auth05_replace_unrevealed_card',{
          p_actor:userId,p_game_id:uuid(body.game_id),p_card_id:uuid(body.card_id)
        });
        return respond(origin,200,await deliverCard(db,card));
      }
      case 'reveal': {
        const result=await call(db,'auth05_reveal_card',{
          p_actor:userId,p_game_id:uuid(body.game_id),p_card_id:uuid(body.card_id)
        });
        return respond(origin,200,result);
      }
      case 'answer': {
        const item=answerRequest(body);
        const result=await call(db,'auth05_answer_card',{
          p_actor:userId,p_game_id:item.gameId,p_card_id:item.cardId,p_choice:item.choice
        });
        return respond(origin,200,result);
      }
      case 'my_results': {
        const {limit,offset}=pageRequest(body);
        const result=await call(db,'auth05_my_results',{
          p_actor:userId,p_limit:limit,p_offset:offset
        });
        return respond(origin,200,result);
      }
      default: throw new DomainError('UNKNOWN_ACTION');
    }
  } catch(error) { return handleError(origin,error); }
});

// Only allow the explicit Admin Results filter contract. SQL validates again.
function adminResultFilters(value:unknown) {
  if (value===undefined) return {};
  if (!value || typeof value!=='object' || Array.isArray(value))
    throw new DomainError('INVALID_FILTERS');
  const raw=value as Record<string,unknown>;
  const allowed=['search','mode','difficulty','sort','from','until'];
  if (Object.keys(raw).some(key=>!allowed.includes(key)))
    throw new DomainError('INVALID_FILTERS');
  const safe:Record<string,string|null>={};
  for (const key of allowed) {
    const item=raw[key];
    if (item===undefined || item===null || item==='') continue;
    if (typeof item!=='string') throw new DomainError('INVALID_FILTERS');
    safe[key]=item;
  }
  if ((safe.search?.length ?? 0)>80 ||
      (safe.mode && !['classic','speed-run'].includes(safe.mode)) ||
      (safe.difficulty && !['easy','medium','hard'].includes(safe.difficulty)) ||
      (safe.difficulty && safe.mode!=='speed-run') ||
      (safe.sort && !['newest','oldest','best','most'].includes(safe.sort)) ||
      ['from','until'].some(k=>safe[k] && !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(safe[k]!)))
    throw new DomainError('INVALID_FILTERS');
  if (safe.from && safe.until && Date.parse(safe.from)>=Date.parse(safe.until))
    throw new DomainError('INVALID_FILTERS');
  return safe;
}

async function call(db:ReturnType<typeof serviceClient>,name:string,args:Record<string,unknown>) {
  const {data,error}=await db.rpc(name,args);
  if (error) throw cleanError(error);
  return data;
}

async function deliverCard(db:ReturnType<typeof serviceClient>,card:Record<string,unknown>) {
  // The game RPC provides an opaque internal key. Only the service-role
  // resolver reveals the class-bearing source path to this Edge function.
  // A signed Storage URL would leak
  // ai/ or human/ in the URL and reveal the answer before the player guesses.
  const resolvedPath=await call(db,'auth05_resolve_image_path',{
    p_private_path:String(card.private_path)
  });
  if(typeof resolvedPath!=='string' || !resolvedPath)
    throw new DomainError('PRIVATE_ASSET_UNAVAILABLE',503);
  const {data:blob,error:downloadError}=await db.storage.from(PRIVATE_BUCKET)
    .download(resolvedPath);
  if (downloadError || !blob || blob.size===0 || blob.size>MAX_IMAGE_BYTES)
    throw new DomainError('PRIVATE_ASSET_UNAVAILABLE',503);
  const bytes=new Uint8Array(await blob.arrayBuffer());
  const chunks:string[]=[];
  for(let offset=0;offset<bytes.length;offset+=16384) {
    chunks.push(String.fromCharCode(...bytes.subarray(offset,offset+16384)));
  }
  return publicCard(card,`data:image/avif;base64,${btoa(chunks.join(''))}`);
}
