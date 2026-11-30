/** AUTH05C: privileged, sequential private-asset staging and safe unstage. */
import {SUPABASE_PUBLIC_CONFIG} from './supabase-config.js';
import {resolveSupabasePublicConfig} from './content-source.js';

const ERRORS = {
  PRIVATE_ASSET_CAPACITY_EXCEEDED:'Brak miejsca na prywatną kopię. Zweryfikuj limit Storage.',
  IMAGE_IN_ACTIVE_GAME:'Obraz jest używany w rozpoczętej grze. Spróbuj później.',
  PRIVATE_ASSET_COPY_FAILED:'Nie udało się skopiować obrazu do gry.',
  PRIVATE_ASSET_REMOVE_FAILED:'Nie udało się usunąć prywatnej kopii obrazu.'
};

export async function privateAssetAction(action,imageId,session,{fetchImpl=globalThis.fetch}={}) {
  if(!['stage_asset','unstage_asset'].includes(action)) throw new Error('Nieprawidłowa operacja.');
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
  if(!response.ok || !data) throw new Error(ERRORS[data?.error]||'Nie udało się zmienić obrazu.');
  if(!['ready','removed','absent'].includes(data.status)) throw new Error('Serwer nie potwierdził operacji.');
  return data.status;
}
