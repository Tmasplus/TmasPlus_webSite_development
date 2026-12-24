import {coreHandler,coreAdmin,json} from '../_shared/core.ts';
// Acciones (solo admin): status | resend | update_email.
// Permite reenviar la confirmación de correo a un conductor o cliente sin confirmar y,
// si se equivocó al registrarlo, corregir el correo (Auth + perfil) y reenviar.
Deno.serve(coreHandler(async(input,viewer,url)=>{
  if(typeof input?.id!=='string' || !/^[0-9a-f-]{36}$/i.test(input.id)) return json({error:'Perfil invalido'},400);
  const action=input.action;
  if(!['status','resend','update_email'].includes(action)) return json({error:'Accion invalida'},400);
  const {data:user,error}=await viewer.from('web_users').select('id,email,auth_id,user_type').eq('id',input.id).single();
  if(error || !user) return json({error:'Perfil no encontrado'},404);
  if(!user.auth_id) return json({error:'El perfil no tiene cuenta Auth; use la invitacion de acceso.'},409);
  const admin=coreAdmin(url);
  const {data:found,error:getError}=await admin.auth.admin.getUserById(user.auth_id);
  if(getError || !found?.user) return json({error:'No se encontro la cuenta Auth'},404);
  const confirmed=!!found.user.email_confirmed_at;
  if(action==='status'){
    // Auth es la fuente de verdad del correo de acceso: si el perfil quedo desfasado (listados y
    // busquedas leen persona.email), se alinea al abrir el expediente.
    const authEmail=String(found.user.email||'');
    if(authEmail && String(user.email||'').toLowerCase()!==authEmail.toLowerCase()){
      const healed=await admin.from('persona').update({email:authEmail}).eq('id',user.id).select('id');
      if(healed.error || !healed.data?.length) console.error('No se pudo alinear persona.email con Auth');
    }
    return json({confirmed,email:found.user.email});
  }
  if(confirmed && action==='resend') return json({error:'El correo ya esta confirmado',confirmed:true},409);

  let email=found.user.email as string;
  if(action==='update_email'){
    const next=typeof input.email==='string'?input.email.trim().toLowerCase():'';
    if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(next)) return json({error:'Correo invalido'},400);
    if(next!==email){
      // Si ya estaba confirmado se conserva la confirmacion (correccion del admin, sin reenvio).
      const {error:updError}=await admin.auth.admin.updateUserById(user.auth_id,{email:next,email_confirm:confirmed});
      if(updError) return json({error:'No se pudo cambiar el correo (puede estar en uso): '+updError.message},409);
      email=next;
    }
    // El correo vive en persona.email. La vista web_users (trigger INSTEAD OF) no admite editar 'email',
    // asi que se escribe directo con el cliente admin. Se ejecuta siempre (no solo si Auth cambio) para
    // que un reintento repare un perfil que quedo desfasado de Auth.
    if(String(user.email||'').toLowerCase()!==email.toLowerCase()){
      const synced=await admin.from('persona').update({email}).eq('id',user.id).select('id');
      if(synced.error || !synced.data?.length){
        // Se revierte Auth al correo anterior para no dejar Auth y perfil con valores distintos.
        const prev=String(found.user.email||'');
        const rollback=prev && prev.toLowerCase()!==email.toLowerCase()
          ? await admin.auth.admin.updateUserById(user.auth_id,{email:prev,email_confirm:confirmed}) : null;
        if(rollback && !rollback.error) return json({error:'No se pudo guardar el correo en el perfil; no se aplico ningun cambio. Reintente.'},503);
        return json({error:'Correo cambiado en Auth pero no en el perfil. Reintente.',reconciliationRequired:true},503);
      }
    }
    if(confirmed) return json({confirmed:true,email,sent:false});
  }
  const base=Deno.env.get('CORE_WEB_URL');
  // Conductores terminan su registro en la web; los clientes solo ven la confirmacion.
  const landing=String(user.user_type||'').toLowerCase()==='customer'?'welcome':'register-driver';
  const {error:resendError}=await admin.auth.resend({
    type:'signup',email,
    options:base?.startsWith('https://')?{emailRedirectTo:`${base.replace(/\/$/,'')}/${landing}`}:undefined,
  });
  if(resendError) return json({error:'No se pudo reenviar: '+resendError.message},429);
  return json({confirmed:false,email,sent:true});
}));
