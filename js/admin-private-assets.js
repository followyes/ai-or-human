/** AUTH05C-FINAL: server-side active-game guard before deleting the canonical image. */
import {SUPABASE_PUBLIC_CONFIG} from './supabase-config.js';
import {resolveSupabasePublicConfig} from './supabase-public-config.js';

const ERRORS = {
  IMAGE_IN_ACTIVE_GAME:'Obraz jest używany w rozpoczętej grze. Spróbuj później.'
};

export async function privateAssetAction(action,imageId,session,{fetchImpl=globalThis.fetch}={}) {
  if(action!=='guard_delete') throw new Error('Nieprawidłowa operacja.');
  if(!/^[0-9a-f-]{36}$/i.test(imageId)) throw new Error('Nieprawidłowy obraz.');
  if(!session?.access_token) throw new Error('Zaloguj się ponownie.');
  const config=resolveSupabasePublicConfig(SUPABASE_PUBLIC_CONFIG);
  if(!config.configured) throw new Error('Brak konfiguracji połączenia.');
  const controller=new AbortController(), timeout=setTimeout(()=>controller.abort(),45000);
  let response;
  try {
    response=await fetchImpl(`${config.projectUrl}/functions/v1/auth05-game`,{
      method:'POST',cache:'no-store',signal:controller.signal,
      headers:{'Content-Type':'application/json',apikey:config.publishableKey,
        Authorization:`Bearer ${session.access_token}`},
      body:JSON.stringify({action,image_id:imageId})
    });
  } catch {
    throw new Error('Brak połączenia z serwerem. Odśwież i ponów operację.');
  } finally {clearTimeout(timeout);}
  const data=await response.json().catch(()=>null);
  if(!response.ok || !data) throw new Error(ERRORS[data?.error]||'Nie udało się sprawdzić obrazu.');
  if(data.status!=='allowed') throw new Error('Serwer nie potwierdził sprawdzenia obrazu.');
  return data.status;
}
