(() => {
  'use strict';
  const reset=document.body.dataset.mode==='reset';
  let token=new URLSearchParams(location.hash.slice(1)).get('token') || '';
  if(location.hash) history.replaceState(null,'',location.pathname);
  const form=document.getElementById('recovery-form'),button=document.getElementById('submit-recovery');
  const message=document.getElementById('recovery-message'),newLink=document.getElementById('new-link');
  function show(text,error=false){message.textContent=text;message.className='message'+(error?' error':'');message.hidden=false;message.focus();}
  if(reset&&!/^[a-f0-9]{64}$/.test(token)){
    form.hidden=true;newLink.hidden=false;show('Ce lien est incomplet ou invalide. Demandez un nouveau lien.',true);return;
  }
  form.addEventListener('submit',async event=>{
    event.preventDefault();if(button.disabled)return;
    const payload=reset?{token,new_password:document.getElementById('new-password').value,confirm_password:document.getElementById('confirm-password').value}:{email:document.getElementById('recovery-email').value.trim()};
    if(reset&&payload.new_password!==payload.confirm_password){show('Les deux mots de passe ne correspondent pas.',true);return;}
    button.disabled=true;const original=button.textContent;button.textContent='Veuillez patienter…';message.hidden=true;
    try{
      const response=await fetch('/api/auth/'+(reset?'reset-password':'forgot-password'),{method:'POST',headers:{'Content-Type':'application/json'},credentials:'omit',body:JSON.stringify(payload)});
      const result=await response.json();
      if(!response.ok){if(reset)newLink.hidden=false;throw new Error(result.error||'Demande impossible pour le moment.');}
      show(result.message);form.hidden=true;
      if(reset){token='';try{localStorage.removeItem('leader_member_token');}catch{}}
    }catch(error){show(error.message||'Erreur réseau. Réessayez.',true);button.disabled=false;button.textContent=original;}
  });
})();
