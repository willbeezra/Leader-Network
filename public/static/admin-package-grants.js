/* Administrative package access: preview first, one idempotent confirmation. */
(function () {
  'use strict';
  let state = null;
  let searchTimer;
  let searchVersion = 0;
  const html = value => String(value == null ? '' : value).replace(/[&<>"']/g, char => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));
  const field = id => document.getElementById('apg-' + id);
  const message = error => error && (error.error || error.message) || 'Une erreur est survenue. Réessayez.';
  const localNow = () => new Date(Date.now() + 4 * 60 * 60 * 1000).toISOString().slice(0, 16);
  const displayDate = value => value ? new Date(/[zZ]|[+-]\d\d:\d\d$/.test(value) ? value : value.replace(' ', 'T') + 'Z').toLocaleString('fr-FR', {timeZone:'Indian/Mauritius',day:'2-digit',month:'2-digit',year:'numeric',hour:'2-digit',minute:'2-digit'}) : 'Sans échéance';
  const memberLabel = member => `${member.unique_id || ''} — ${[member.first_name, member.last_name].filter(Boolean).join(' ')}`;
  function feedback(text, error) {
    const element = field('feedback');
    if (!element) return;
    element.textContent = text;
    element.className = 'text-sm mt-3 ' + (error ? 'text-red-400' : 'text-gray-400');
  }
  function invalidate() {
    if (!state || state.busy) return;
    state.preview = null;
    state.payload = null;
    state.key = crypto.randomUUID();
  }
  function readDraft() {
    if (!state) return;
    state.packageId = field('package').value;
    state.bv = field('bv').value;
    state.effectiveAt = field('date').value;
    state.reason = field('reason').value;
  }
  function catalogueNote() {
    const pkg = state.packages.find(item => item.id === field('package').value);
    field('catalogue-bv').textContent = pkg ? `BV habituels du catalogue : ${Number(pkg.bv_value || 0).toLocaleString('fr-FR')}. La valeur saisie s’applique uniquement à cette attribution.` : '';
  }
  function renderForm() {
    const selected = state.member;
    showModal(`<div class="p-6 space-y-4 max-h-[85vh] overflow-y-auto" id="apg-dialog">
      <div class="flex items-start justify-between gap-3"><div><h3 class="font-bold text-lg text-white">Attribuer à un membre</h3><p class="text-sm text-gray-400 mt-1">Accès gratuit au package, avec les BV de votre choix.</p></div><button type="button" onclick="closeModal()" class="text-gray-400" aria-label="Fermer">✕</button></div>
      <form id="apg-form">
        <label for="apg-search" class="form-label">Rechercher le membre par username</label>
        <input id="apg-search" class="form-input" autocomplete="off" placeholder="Ex. ninaje974" value="${html(selected ? selected.unique_id : '')}">
        <div id="apg-search-results" class="mt-2 space-y-1" aria-live="polite"></div>
        <div id="apg-selected" class="text-sm text-green-400 my-2">${selected ? html('Membre sélectionné : ' + memberLabel(selected)) : 'Sélectionnez un membre dans les résultats.'}</div>
        <label for="apg-package" class="form-label mt-4">Package à attribuer</label>
        <select id="apg-package" class="form-input" required><option value="">Choisir un package</option>${state.packages.map(pkg => `<option value="${html(pkg.id)}" ${pkg.id === state.packageId ? 'selected' : ''}>${html(pkg.name)}</option>`).join('')}</select>
        <div class="grid grid-cols-1 sm:grid-cols-2 gap-4 mt-4">
          <div><label for="apg-bv" class="form-label">BV à attribuer</label><input id="apg-bv" class="form-input" type="number" min="0" max="1000000" step="0.01" required value="${html(state.bv)}"><p id="apg-catalogue-bv" class="text-xs text-gray-400 mt-2"></p></div>
          <div><label for="apg-date" class="form-label">Date et heure d’activation</label><input id="apg-date" class="form-input" type="datetime-local" max="${localNow()}" required value="${html(state.effectiveAt)}"><p class="text-xs text-gray-400 mt-2">Heure de Maurice (UTC+4), date présente ou passée.</p></div>
        </div>
        <label for="apg-reason" class="form-label mt-4">Motif de l’attribution</label><textarea id="apg-reason" class="form-input" rows="2" minlength="5" maxlength="500" required placeholder="Motif conservé dans l’historique">${html(state.reason)}</textarea>
        <p class="text-sm text-gray-400 mt-3">Aucun paiement ni renouvellement automatique. À 0 BV, aucun BV ne remonte aux uplines. Les valeurs du catalogue restent inchangées.</p>
        <div id="apg-feedback" role="status" aria-live="polite"></div>
        <div class="flex gap-3 mt-5"><button type="button" onclick="closeModal()" class="flex-1 py-3 bg-dark-700 text-gray-300 rounded-xl">Annuler</button><button id="apg-preview-button" type="submit" class="flex-1 py-3 font-bold rounded-xl" style="background:#F59E0B;color:#111827">Vérifier l’attribution</button></div>
      </form>
    </div>`);
    field('form').addEventListener('submit', preview);
    field('search').addEventListener('input', function () {
      state.member = null;
      invalidate();
      field('selected').textContent = 'Sélectionnez un membre dans les résultats.';
      clearTimeout(searchTimer);
      const version = ++searchVersion;
      field('search-results').textContent = '';
      const term = this.value.trim();
      if (term.length >= 2) searchTimer = setTimeout(() => searchMembers(term, version), 250);
    });
    ['package', 'bv', 'date', 'reason'].forEach(id => field(id).addEventListener('input', () => { readDraft(); invalidate(); if (id === 'package') catalogueNote(); }));
    catalogueNote();
  }
  async function searchMembers(term, version) {
    try {
      const result = await apiAdmin('GET', '/members?search=' + encodeURIComponent(term) + '&per_page=10&page=1');
      if (!state || version !== searchVersion || !field('search-results')) return;
      state.searchResults = result.members || [];
      state.searchResults.sort((a, b) => Number(String(b.unique_id).toLowerCase() === term.toLowerCase()) - Number(String(a.unique_id).toLowerCase() === term.toLowerCase()));
      field('search-results').innerHTML = state.searchResults.length ? state.searchResults.map((member, index) => `<button type="button" data-apg-member="${index}" class="block w-full text-left p-3 bg-dark-700 rounded-lg text-sm hover:bg-dark-600">${html(memberLabel(member))}</button>`).join('') : '<p class="text-sm text-gray-400">Aucun membre trouvé.</p>';
      field('search-results').querySelectorAll('[data-apg-member]').forEach(button => button.addEventListener('click', () => {
        state.member = state.searchResults[Number(button.dataset.apgMember)];
        field('search').value = state.member.unique_id;
        field('selected').textContent = 'Membre sélectionné : ' + memberLabel(state.member);
        field('search-results').innerHTML = '';
        invalidate();
      }));
    } catch (error) { if (version === searchVersion) feedback(message(error), true); }
  }
  function validateDraft(draft) {
    if (!draft.member || !draft.member.id) throw new Error('Sélectionnez le membre dans les résultats.');
    if (!draft.packageId) throw new Error('Choisissez un package.');
    const bv = Number(draft.bv);
    if (String(draft.bv).trim() === '' || !Number.isFinite(bv) || bv < 0 || bv > 1000000 || Math.abs(bv * 100 - Math.round(bv * 100)) > 0.000001) throw new Error('Saisissez de 0 à 1 000 000 BV, avec deux décimales au maximum.');
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(draft.effectiveAt)) throw new Error('Indiquez une date et une heure d’activation.');
    if (draft.reason.trim().length < 5 || draft.reason.trim().length > 500) throw new Error('Indiquez un motif de 5 à 500 caractères.');
    return {member_id:draft.member.id,package_id:draft.packageId,bv_value:bv,effective_at:draft.effectiveAt,reason:draft.reason.trim(),idempotency_key:draft.key};
  }
  async function preview(event) {
    event.preventDefault();
    if (!state || state.busy) return;
    const draft = state;
    try {
      readDraft();
      state.payload = validateDraft(state);
      state.busy = true;
      field('form').querySelectorAll('input,select,textarea,button').forEach(control => { control.disabled = true; });
      feedback('Vérification de l’accès et des dates…');
      const response = await apiAdmin('POST', '/packages/grants/preview', state.payload);
      if (state !== draft) return;
      state.preview = response.preview || response.grant || response;
      const previewToken = response.preview_token || state.preview.preview_token;
      if (!previewToken) throw new Error('La vérification n’a pas renvoyé de confirmation valide. Réessayez.');
      state.payload = Object.freeze({...state.payload, preview_token:previewToken});
      renderPreview();
    } catch (error) {
      if (state !== draft) return;
      feedback(message(error), true);
      if (field('form')) field('form').querySelectorAll('input,select,textarea,button').forEach(control => { control.disabled = false; });
    } finally { if (state === draft) state.busy = false; }
  }
  function renderPreview() {
    const grant = state.preview;
    const member = grant.member || state.member;
    const pkg = grant.package || state.packages.find(item => item.id === state.packageId) || {};
    const bv = state.payload.bv_value;
    const warnings = Array.isArray(grant.warnings) ? grant.warnings : [];
    showModal(`<div class="p-6 space-y-4 max-h-[85vh] overflow-y-auto" id="apg-dialog">
      <h3 class="font-bold text-lg text-white">Confirmer l’attribution</h3>
      <dl class="space-y-3 text-sm"><div><dt class="text-gray-400">Membre</dt><dd class="text-white font-semibold">${html(memberLabel(member))}</dd></div><div><dt class="text-gray-400">Package</dt><dd class="text-white font-semibold">${html(pkg.name)}</dd></div><div><dt class="text-gray-400">BV choisis</dt><dd class="text-white font-semibold">${html(bv.toLocaleString('fr-FR'))} BV</dd></div><div><dt class="text-gray-400">Activation — heure de Maurice</dt><dd class="text-white">${html(state.payload.effective_at.replace('T', ' à '))}</dd></div><div><dt class="text-gray-400">Expiration du package — heure de Maurice</dt><dd class="text-white">${html(displayDate(grant.expires_at || grant.package_expires_at))}</dd></div>${grant.license_expires_at ? `<div><dt class="text-gray-400">Licence incluse jusqu’au</dt><dd class="text-white">${html(displayDate(grant.license_expires_at))}</dd></div>` : ''}<div><dt class="text-gray-400">Motif</dt><dd class="text-white whitespace-pre-wrap">${html(state.payload.reason)}</dd></div></dl>
      <div class="rounded-xl border border-gold-500/30 p-3 text-sm text-gray-300"><p>Attribution gratuite : aucun débit, aucune commission directe ni DreamMiles générés.</p><p class="mt-2">${bv === 0 ? '0 BV pour le membre et ses uplines.' : 'Les BV choisis remontent selon les règles du réseau et peuvent contribuer aux qualifications et commissions futures.'}</p><p class="mt-2">Aucun renouvellement automatique. Le catalogue reste inchangé.</p></div>
      ${warnings.map(warning => `<p class="text-sm text-yellow-400">${html(warning)}</p>`).join('')}
      <div id="apg-feedback" role="status" aria-live="polite"></div>
      <div class="flex gap-3"><button id="apg-back" type="button" class="flex-1 py-3 bg-dark-700 text-gray-300 rounded-xl">Modifier</button><button id="apg-confirm" type="button" class="flex-1 py-3 font-bold rounded-xl" style="background:#F59E0B;color:#111827">Confirmer l’attribution</button></div>
    </div>`);
    field('back').addEventListener('click', () => { if (!state.busy) renderForm(); });
    field('confirm').addEventListener('click', confirmGrant);
  }
  async function confirmGrant() {
    if (!state || !state.preview || state.busy) return;
    const submission = state;
    state.busy = true;
    field('confirm').disabled = true;
    field('back').disabled = true;
    feedback('Attribution en cours…');
    try {
      const result = await apiAdmin('POST', '/packages/grants', state.payload);
      if (state !== submission) return;
      const grant = result.grant || result;
      showModal(`<div class="p-6 space-y-4"><h3 class="font-bold text-lg text-green-400">Package attribué</h3><p class="text-sm text-gray-300">${html(memberLabel(state.member))}</p><p class="text-sm text-gray-300">${html((state.packages.find(pkg => pkg.id === state.packageId) || {}).name)} — ${html(state.payload.bv_value)} BV</p>${grant.bv_status === 'pending' || grant.status === 'pending_bv' || grant.status === 'pending' ? '<p class="text-sm text-yellow-400">L’accès est actif. La propagation des BV reste en attente de traitement ou de placement.</p>' : ''}<p class="text-sm text-gray-400">L’action est enregistrée dans l’historique des attributions.</p><button type="button" onclick="showAdminPackageGrantHistory()" class="w-full py-3 bg-dark-700 text-white rounded-xl">Voir l’historique</button><button type="button" onclick="closeModal()" class="w-full py-3 font-bold rounded-xl" style="background:#F59E0B;color:#111827">Fermer</button></div>`);
      state = null;
      showToast('Package attribué au membre.', 'success');
    } catch (error) {
      if (state !== submission) return;
      const rejected = error && (error._httpStatus === 400 || error._httpStatus === 409);
      feedback(message(error) + (rejected ? ' Modifiez les informations et vérifiez à nouveau le récapitulatif.' : ' Vous pouvez réessayer cette même confirmation sans créer une seconde attribution.'), true);
      if (rejected) {
        if (field('back')) field('back').disabled = false;
      } else if (field('confirm')) {
        field('confirm').disabled = false;
        field('confirm').textContent = 'Réessayer la confirmation';
      }
      // Keep the same immutable payload and idempotency key after an uncertain response.
    } finally { if (state === submission) state.busy = false; }
  }
  async function open(packageId) {
    clearTimeout(searchTimer);
    ++searchVersion;
    state = null;
    showModal('<div class="p-8 text-gray-400">Chargement des packages…</div>');
    try {
      const result = await apiAdmin('GET', '/packages/enriched');
      state = {packages:(result.packages || []).filter(pkg => pkg.is_active && !pkg.deleted_at && pkg.type !== 'licence' && pkg.slug !== 'licence'),packageId:packageId || '',bv:'0',effectiveAt:localNow(),reason:'',member:null,key:crypto.randomUUID(),busy:false};
      if (!state.packages.some(pkg => pkg.id === state.packageId)) state.packageId = '';
      renderForm();
    } catch (error) { showModal(`<div class="p-6"><p class="text-red-400">${html(message(error))}</p><button type="button" onclick="closeModal()" class="mt-4 text-white">Fermer</button></div>`); }
  }
  async function history() {
    clearTimeout(searchTimer);
    ++searchVersion;
    state = null;
    showModal('<div class="p-8 text-gray-400">Chargement de l’historique…</div>');
    try {
      const result = await apiAdmin('GET', '/packages/grants');
      const grants = result.grants || [];
      showModal(`<div class="p-6 space-y-4 max-h-[85vh] overflow-y-auto"><div class="flex justify-between gap-3"><h3 class="font-bold text-lg">Historique des attributions</h3><button onclick="closeModal()" aria-label="Fermer">✕</button></div><p class="text-sm text-gray-400">Dernières attributions administratives. Dates en heure de Maurice.</p>${grants.length ? grants.map(grant => `<article class="rounded-xl border border-dark-500 p-4 space-y-1 text-sm"><p class="font-semibold text-white">${html(grant.member_unique_id || grant.unique_id || grant.member_id)} · ${html(grant.package_name || grant.package_id)}</p><p class="text-gold-400">${html(Number(grant.bv_value || 0).toLocaleString('fr-FR'))} BV · ${html(displayDate(grant.effective_at || grant.activated_at))}</p><p class="text-gray-400">${html(grant.access_status === 'expired' ? 'Expiré' : grant.status === 'cancelled' ? 'Annulé' : 'Actif')} · ${html(grant.reason || '')}</p><p class="text-xs text-gray-400">Expiration : ${html(displayDate(grant.expires_at))}${grant.admin_name ? ' · Attribué par ' + html(grant.admin_name) : ''}</p>${grant.created_at ? `<p class="text-xs text-gray-500">Enregistré le ${html(displayDate(grant.created_at))}</p>` : ''}</article>`).join('') : '<p class="text-sm text-gray-400">Aucune attribution administrative enregistrée.</p>'}<button type="button" onclick="closeModal()" class="w-full py-3 bg-dark-700 text-gray-300 rounded-xl">Fermer</button></div>`);
    } catch (error) { showModal(`<div class="p-6 text-red-400">${html(message(error))}<button onclick="closeModal()" class="block mt-4 text-white">Fermer</button></div>`); }
  }
  function lockedCatalogue(packageId) {
    const pkg = _pkgCache.get(packageId) || {};
    let features = '';
    try { features = _pkgFeaturesToText(pkg.features || ''); } catch (_) { features = String(pkg.features || ''); }
    showModal(`<div class="p-6 space-y-4 max-h-[85vh] overflow-y-auto"><div class="flex justify-between gap-3"><h3 class="font-bold text-lg">${html(pkg.name || 'Will Be Coaching')}</h3><button onclick="closeModal()" aria-label="Fermer">✕</button></div><p class="rounded-xl border border-gold-500/30 p-3 text-sm text-gold-400">Catalogue Will Be Coaching en lecture seule. Ses prix, BV et droits sont fixés pour tous les membres.</p><label class="form-label">Prix du catalogue (EUR)</label><input class="form-input" readonly aria-readonly="true" value="${html(pkg.price_eur == null ? '—' : pkg.price_eur)}"><label class="form-label">BV du catalogue</label><input class="form-input" readonly aria-readonly="true" value="${html(pkg.bv_value == null ? 0 : pkg.bv_value)}"><label class="form-label">Description</label><textarea class="form-input" readonly aria-readonly="true" rows="3">${html(pkg.description || '')}</textarea><label class="form-label">Avantages</label><textarea class="form-input" readonly aria-readonly="true" rows="7">${html(features)}</textarea><p class="text-sm text-gray-400">Pour offrir l’accès à un membre avec des BV personnalisés, utilisez l’attribution individuelle.</p><button type="button" id="apg-locked-grant" class="w-full py-3 font-bold rounded-xl" style="background:#F59E0B;color:#111827">Attribuer à un membre</button><button type="button" onclick="closeModal()" class="w-full py-3 bg-dark-700 text-gray-300 rounded-xl">Fermer</button></div>`);
    field('locked-grant').addEventListener('click', () => open(packageId));
  }
  window.showAdminPackageGrant = open;
  window.showAdminPackageGrantHistory = history;
  window.showLockedWbcCatalogue = lockedCatalogue;
  window.adminPackageGrantUI = {validateDraft, localNow, displayDate};
})();
