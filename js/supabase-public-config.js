import { SUPABASE_PUBLIC_CONFIG } from './supabase-config.js';

export class SupabaseConfigError extends Error {
  constructor(code,message,cause=null) {
    super(message,cause?{cause}:undefined);
    this.name='SupabaseConfigError';this.code=code;
  }
}

/** Browser-only publishable config. Never allow service-role/secret keys. */
export function resolveSupabasePublicConfig(config=SUPABASE_PUBLIC_CONFIG) {
  const projectUrl=typeof config?.projectUrl==='string'?config.projectUrl.trim():'';
  const publishableKey=typeof config?.publishableKey==='string'?config.publishableKey.trim():'';
  if(!projectUrl && !publishableKey)
    return Object.freeze({configured:false,projectUrl:'',publishableKey:''});
  if(!projectUrl || !publishableKey)
    throw new SupabaseConfigError('SUPABASE_CONFIG_INCOMPLETE','Brak pełnej konfiguracji Supabase.');
  if(publishableKey.startsWith('sb_secret_'))
    throw new SupabaseConfigError('SUPABASE_SECRET_KEY_FORBIDDEN','Klucz secret nie może trafić do przeglądarki.');
  if(!publishableKey.startsWith('sb_publishable_'))
    throw new SupabaseConfigError('SUPABASE_PUBLISHABLE_KEY_INVALID','Wymagany klucz sb_publishable_.');
  let url;
  try {url=new URL(projectUrl);} catch(error) {
    throw new SupabaseConfigError('SUPABASE_URL_INVALID','Nieprawidłowy adres Supabase.',error);
  }
  if(url.protocol!=='https:' || url.username || url.password || url.pathname!=='/' || url.search || url.hash)
    throw new SupabaseConfigError('SUPABASE_URL_INVALID','Supabase wymaga czystego bazowego adresu HTTPS.');
  return Object.freeze({configured:true,projectUrl:url.href.replace(/\/+$/,''),publishableKey});
}
