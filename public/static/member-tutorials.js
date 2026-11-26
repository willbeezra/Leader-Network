// ============================================================
// LEADER — Centre de tutoriels membre
// Guides locaux, sans écriture API ni automatisation financière.
// ============================================================
;(function () {
  'use strict'

  const STORAGE_KEY = 'leader_member_tutorials_completed_v1'

  const categories = [
    { id: 'all', label: 'Tous', icon: 'fa-th-large' },
    { id: 'start', label: 'Bien démarrer', icon: 'fa-rocket' },
    { id: 'money', label: 'Argent & achats', icon: 'fa-wallet' },
    { id: 'network', label: 'Réseau & revenus', icon: 'fa-people-group' },
    { id: 'services', label: 'Services & formation', icon: 'fa-graduation-cap' },
    { id: 'account', label: 'Compte & sécurité', icon: 'fa-shield-halved' },
  ]

  const tutorials = [
    {
      id: 'dashboard', category: 'start', icon: 'fa-gauge-high', color: '#60a5fa',
      title: 'Comprendre mon tableau de bord', duration: '4 min', page: 'dashboard', action: 'Ouvrir le tableau de bord',
      summary: 'Lire votre solde, vos BV, votre équipe, votre rang et vos dernières opérations.',
      prerequisites: ['Être connecté à votre espace membre.'],
      steps: [
        ['Consultez le bloc Solde', 'Il présente le montant de votre portefeuille principal. Le montant retirable peut être différent selon les règles affichées sur la page Retrait.'],
        ['Lisez les BV gauche et droite', 'Les volumes à vie servent au suivi du réseau. Les volumes mensuels servent aux calculs affichés pour la période courante.'],
        ['Vérifiez votre rang actuel', 'La carte de rang indique votre niveau et votre progression. Ouvrez les détails avant de tirer une conclusion sur une qualification.'],
        ['Consultez l’équipe directe', 'Ce nombre correspond aux membres directement parrainés visibles dans votre espace.'],
        ['Contrôlez les dernières opérations', 'Utilisez le lien vers Transactions pour consulter l’historique complet et le statut de chaque mouvement.'],
      ],
      tip: 'Utilisez le bouton de rafraîchissement en haut à droite pour recharger la page sans vous déconnecter.'
    },
    {
      id: 'registration', category: 'start', icon: 'fa-user-plus', color: '#34d399',
      title: 'Inscrire un nouveau membre', duration: '5 min', page: 'marketing', action: 'Trouver mon lien d’inscription',
      summary: 'Partager votre lien personnel et accompagner le nouveau membre pendant son inscription.',
      prerequisites: ['Votre licence doit permettre l’affichage du lien de parrainage.', 'Le nouveau membre doit disposer de sa propre adresse e-mail.'],
      steps: [
        ['Ouvrez Espace Marketing', 'Votre lien personnel de parrainage se trouve dans cette section lorsqu’il est disponible.'],
        ['Copiez le lien sans le modifier', 'Envoyez le lien complet au futur membre. Le code parrain contenu dans le lien ne doit pas être remplacé.'],
        ['Le nouveau membre ouvre le lien', 'Il renseigne son identité, ses coordonnées, son pays et un mot de passe personnel.'],
        ['Vérifiez le sponsor', 'Avant validation, le futur membre doit contrôler que le code parrain affiché correspond bien à la personne qui l’accompagne.'],
        ['Conservez le PIN initial', 'Après création, le membre note son PIN dans un endroit sûr. Il ne doit jamais le communiquer par message.'],
        ['Effectuez la première connexion', 'Le membre utilise sa propre adresse e-mail et son mot de passe, puis personnalise son accès si un mot de passe temporaire lui a été attribué.'],
      ],
      warning: 'N’inscrivez jamais plusieurs personnes avec la même adresse e-mail et ne demandez jamais leur mot de passe ou leur PIN.'
    },
    {
      id: 'profile-security', category: 'account', icon: 'fa-user-shield', color: '#a78bfa',
      title: 'Sécuriser mon compte et mon profil', duration: '4 min', page: 'profile', action: 'Ouvrir mon profil',
      summary: 'Vérifier vos coordonnées, changer votre mot de passe et protéger vos informations sensibles.',
      prerequisites: ['Être connecté avec votre propre compte et non en mode impersonation administrateur.'],
      steps: [
        ['Ouvrez Mon Profil', 'Vérifiez votre nom, votre téléphone, votre pays et vos coordonnées de réception.'],
        ['Corrigez uniquement vos informations', 'Enregistrez des données exactes correspondant à vos documents officiels.'],
        ['Changez votre mot de passe', 'Utilisez un mot de passe long, unique et différent de vos autres services.'],
        ['Protégez votre PIN', 'Le PIN sert à confirmer des opérations sensibles. Ne le transmettez ni au support ni à votre sponsor.'],
        ['Déconnectez les appareils partagés', 'Après utilisation d’un ordinateur public ou partagé, utilisez toujours Déconnexion.'],
      ],
      warning: 'LEADER ne vous demandera jamais votre mot de passe complet ou votre PIN par messagerie.'
    },
    {
      id: 'kyc', category: 'account', icon: 'fa-id-card', color: '#38bdf8',
      title: 'Compléter ma vérification KYC', duration: '5 min', page: 'kyc', action: 'Ouvrir Mon KYC',
      summary: 'Préparer et transmettre des documents lisibles pour activer les fonctionnalités réglementées.',
      prerequisites: ['Préparer les documents demandés au nom du titulaire du compte.', 'Utiliser des photos nettes, complètes et non retouchées.'],
      steps: [
        ['Ouvrez Mon KYC', 'La page indique votre niveau actuel et les documents nécessaires.'],
        ['Choisissez le bon type de document', 'Ne placez pas une preuve d’adresse dans le champ réservé à une pièce d’identité.'],
        ['Photographiez le document en entier', 'Les quatre coins, le nom et la date doivent être visibles. Évitez les reflets et le flou.'],
        ['Vérifiez avant l’envoi', 'Assurez-vous que les informations correspondent exactement à votre profil.'],
        ['Suivez le statut', 'En attente signifie que le contrôle humain n’est pas terminé. En cas de rejet, lisez la raison avant de renvoyer.'],
      ],
      tip: 'Les documents KYC sont privés. Ne les envoyez pas dans un ticket ou un groupe de discussion si la page KYC permet leur dépôt.'
    },
    {
      id: 'packages', category: 'money', icon: 'fa-box-open', color: '#f59e0b',
      title: 'Acheter ou choisir un package', duration: '6 min', page: 'packages', action: 'Voir les packages',
      summary: 'Comparer les offres, choisir une méthode de paiement et suivre l’activation.',
      prerequisites: ['Vérifier le prix, la devise, les BV et les services inclus.', 'Utiliser uniquement un moyen de paiement proposé par LEADER.'],
      steps: [
        ['Ouvrez Packages', 'Les offres sont regroupées par catégorie. Sélectionnez d’abord la famille qui vous intéresse.'],
        ['Lisez toute la fiche', 'Contrôlez le prix initial, les éventuels paiements mensuels, la durée, les BV et les services inclus.'],
        ['Choisissez Acheter ou Upgrader', 'Un upgrade n’est possible que dans les parcours autorisés. Ne créez pas un achat différent pour contourner un message.'],
        ['Sélectionnez le moyen de paiement', 'Wallet, carte, PayPal, crypto ou paiement manuel peuvent apparaître selon la configuration.'],
        ['Déposez la preuve si nécessaire', 'Pour un paiement manuel, utilisez la commande créée et ajoutez une preuve lisible avec sa référence.'],
        ['Suivez le statut', 'En attente ne signifie pas activé. Attendez la validation avant d’utiliser les avantages annoncés.'],
      ],
      warning: 'Ne payez jamais vers un compte communiqué uniquement dans un message privé. Utilisez les instructions affichées dans votre commande.'
    },
    {
      id: 'license', category: 'money', icon: 'fa-id-badge', color: '#fb923c',
      title: 'Acheter ou renouveler ma licence', duration: '5 min', page: 'license', action: 'Ouvrir Ma Licence',
      summary: 'Activer la licence, choisir le paiement et transmettre la preuve à la bonne commande.',
      prerequisites: ['Vérifier le prix et la durée affichés sur la page Licence.'],
      steps: [
        ['Ouvrez Ma Licence', 'Consultez le statut, la date d’expiration et le prix actuellement affiché.'],
        ['Choisissez Activer ou Renouveler', 'Le bouton disponible dépend de l’état de votre licence.'],
        ['Choisissez le paiement', 'Sélectionnez uniquement une méthode proposée dans la fenêtre sécurisée.'],
        ['Pour un paiement manuel', 'Effectuez le règlement puis déposez la preuve dans la commande de licence correspondante, avec la référence.'],
        ['Contrôlez l’activation', 'La licence est active uniquement lorsque son statut et sa date d’expiration ont été mis à jour.'],
      ],
      tip: 'Renouvelez avant l’échéance indiquée afin d’éviter une interruption des fonctionnalités liées à la licence.'
    },
    {
      id: 'wallet-topup', category: 'money', icon: 'fa-circle-plus', color: '#22c55e',
      title: 'Recharger ou déposer sur mon Wallet', duration: '5 min', page: 'wallet', action: 'Ouvrir le Portefeuille',
      summary: 'Créer une demande de recharge, payer correctement et suivre sa validation.',
      prerequisites: ['Utiliser un montant et une méthode de paiement autorisés sur la page.', 'Conserver la référence réelle du paiement.'],
      steps: [
        ['Ouvrez Portefeuille', 'Consultez les différents soldes et recherchez l’action de recharge disponible.'],
        ['Saisissez le montant', 'Vérifiez la devise et le minimum éventuellement affiché avant de continuer.'],
        ['Choisissez la méthode', 'Suivez exactement les coordonnées et instructions affichées pour cette demande.'],
        ['Effectuez le paiement une seule fois', 'Ne créez pas plusieurs demandes identiques si la première est encore en attente.'],
        ['Ajoutez la référence ou la preuve', 'La capture doit montrer le montant, la date et la référence sans masquer les informations essentielles.'],
        ['Suivez l’historique', 'La recharge apparaît dans le solde seulement après le statut de validation prévu par le système.'],
      ],
      warning: 'Une preuve ne crédite pas automatiquement le Wallet. N’utilisez le solde qu’après confirmation réelle dans votre espace.'
    },
    {
      id: 'withdrawal', category: 'money', icon: 'fa-paper-plane', color: '#f87171',
      title: 'Effectuer une demande de retrait', duration: '6 min', page: 'withdraw', action: 'Ouvrir Retrait',
      summary: 'Vérifier les conditions, saisir le montant et suivre le traitement sans erreur.',
      prerequisites: ['Avoir terminé le KYC exigé.', 'Respecter le minimum, les jours autorisés et l’absence d’un retrait déjà en cours.', 'Disposer du montant retirable affiché.'],
      steps: [
        ['Ouvrez Retrait', 'Dans le menu de gauche, cliquez sur Retrait. La page affiche alors les conditions actuellement applicables à votre compte.'],
        ['Contrôlez toutes les conditions', 'Vérifiez le KYC, le jour autorisé, l’absence de demande en cours et le solde retirable. Le solde total peut être supérieur : seul le montant retirable indiqué finance la demande.'],
        ['Saisissez le montant', 'Cliquez dans Montant à retirer, puis saisissez une valeur respectant le minimum, le maximum KYC et le solde retirable. Le récapitulatif se met à jour automatiquement.'],
        ['Choisissez le moyen de réception', 'Cliquez sur PayPal, Virement bancaire ou Crypto, puis contrôlez attentivement l’adresse ou le compte de destination affiché.'],
        ['Saisissez votre PIN', 'Cliquez dans le champ PIN de sécurité et entrez votre PIN personnel. Ne le communiquez jamais à une autre personne.'],
        ['Relisez puis ouvrez la confirmation', 'Vérifiez une dernière fois le montant, les frais et la destination. Cliquez ensuite sur Vérifier et soumettre ma demande pour afficher la confirmation finale, puis suivez son statut dans l’historique.'],
      ],
      warning: 'Ne communiquez jamais votre PIN à une personne proposant d’accélérer un retrait.'
    },
    {
      id: 'transactions', category: 'money', icon: 'fa-clock-rotate-left', color: '#94a3b8',
      title: 'Lire mes transactions et mes statuts', duration: '4 min', page: 'transactions', action: 'Ouvrir Transactions',
      summary: 'Retrouver achats, commissions, retraits et mouvements du Wallet sans les confondre.',
      prerequisites: ['Connaître approximativement la date ou le type de l’opération recherchée.'],
      steps: [
        ['Ouvrez Transactions', 'L’historique regroupe plusieurs familles d’opérations.'],
        ['Regardez le type et la description', 'Ils permettent de distinguer une commission, un achat, une recharge ou un retrait.'],
        ['Vérifiez le statut', 'En attente et validé ne représentent pas le même état comptable.'],
        ['Ouvrez le détail', 'Cliquez sur une ligne pour consulter les références disponibles et le solde après opération.'],
        ['Contactez le support avec la référence', 'En cas de problème, indiquez la date, le type et l’identifiant sans envoyer votre mot de passe ou PIN.'],
      ]
    },
    {
      id: 'team-tree', category: 'network', icon: 'fa-sitemap', color: '#c084fc',
      title: 'Comprendre mon équipe et l’arbre binaire', duration: '6 min', page: 'team', action: 'Ouvrir Mon Équipe',
      summary: 'Distinguer parrainage direct, downline et placement dans l’arbre binaire.',
      prerequisites: ['Comprendre qu’un sponsor et une position binaire répondent à deux informations différentes.'],
      steps: [
        ['Ouvrez Mon Équipe', 'L’onglet Filleuls directs présente les membres personnellement parrainés.'],
        ['Consultez l’arbre de parrainage', 'La downline suit la relation de recommandation entre les membres.'],
        ['Ouvrez Arbre Binaire', 'Cette vue présente le placement gauche/droite utilisé pour les volumes binaires.'],
        ['Utilisez la recherche', 'Recherchez un membre par identifiant, prénom ou nom sans modifier son placement.'],
        ['Comparez sans confondre', 'Une personne peut être votre filleul direct tout en ayant une position particulière dans la structure binaire.'],
      ],
      tip: 'Le tutoriel explique la lecture des structures ; il ne déplace aucun membre et ne recalcule aucun volume.'
    },
    {
      id: 'bv', category: 'network', icon: 'fa-chart-line', color: '#3b82f6',
      title: 'Comprendre mes BV', duration: '5 min', page: 'bv', action: 'Ouvrir le Journal BV',
      summary: 'Lire les BV personnels, propagés, gauche/droite et leur période.',
      prerequisites: ['Disposer d’une opération ou d’un achat ayant généré des BV.'],
      steps: [
        ['Ouvrez Journal BV', 'Chaque ligne indique la source, le montant BV, le type et la période.'],
        ['Distinguez personnel et propagé', 'Le BV personnel provient de votre activité ; le BV propagé est attribué dans la structure selon les règles existantes.'],
        ['Lisez les jambes gauche et droite', 'Les deux côtés sont suivis séparément. Le volume affiché n’est pas un solde en dollars.'],
        ['Vérifiez la période', 'Les volumes à vie et mensuels peuvent être différents et ne répondent pas au même usage.'],
        ['Utilisez la source', 'La source permet de comprendre quel membre ou événement est associé à l’écriture.'],
      ],
      warning: 'Un BV n’est pas une somme retirable et ne doit pas être interprété comme une commission garantie.'
    },
    {
      id: 'commissions', category: 'network', icon: 'fa-coins', color: '#eab308',
      title: 'Comprendre mes commissions', duration: '7 min', page: 'commissions', action: 'Ouvrir Commissions',
      summary: 'Identifier les différents bonus, leur statut et leur libération dans le Wallet.',
      prerequisites: ['Avoir une activité admissible selon les règles du plan en vigueur.'],
      steps: [
        ['Ouvrez Commissions', 'La page regroupe vos commissions calculées et leur état.'],
        ['Identifiez le type', 'Prime Leadership, Influence, Rayonnement ou autres lignes suivent des règles distinctes.'],
        ['Vérifiez la période et la source', 'Ces informations expliquent à quel événement ou membre la ligne est rattachée.'],
        ['Lisez le statut', 'Une commission calculée, en attente ou libérée n’est pas disponible au même moment.'],
        ['Consultez Comprendre mes commissions', 'La page dédiée explique les catégories sans modifier les montants.'],
        ['Vérifiez le Wallet', 'Une commission devient utilisable uniquement lorsqu’un mouvement correspondant est réellement crédité.'],
      ],
      warning: 'Les exemples et explications ne remplacent pas les statuts et montants effectivement enregistrés dans votre compte.'
    },
    {
      id: 'services', category: 'services', icon: 'fa-th-large', color: '#ef4444',
      title: 'Utiliser Mes Services', duration: '4 min', page: 'services', action: 'Ouvrir Services',
      summary: 'Comprendre les cartes Accessible, Non inclus et Bientôt, puis ouvrir la bonne plateforme.',
      prerequisites: ['Avoir un package ou un droit donnant accès au service recherché.'],
      steps: [
        ['Ouvrez Services', 'Les cartes sont classées par catégorie et peuvent être recherchées par leur nom.'],
        ['Lisez le statut de la carte', 'Accessible signifie que votre droit actif permet l’ouverture. Non inclus indique qu’un autre droit est nécessaire.'],
        ['Cliquez sur une carte accessible', 'Selon le service, LEADER ouvre un parcours interne, une fenêtre intégrée ou le site officiel prévu.'],
        ['Ne contournez pas une carte verrouillée', 'Consultez plutôt les packages et services inclus avant tout achat.'],
        ['Revenez aux Services', 'Utilisez le bouton de retour du parcours lorsque celui-ci est disponible.'],
      ],
      tip: 'Le statut de chaque service vient de vos accès actifs et peut évoluer avec votre package ou abonnement.'
    },
    {
      id: 'campus', category: 'services', icon: 'fa-graduation-cap', color: '#f97316',
      title: 'Accéder aux formations Campus', duration: '4 min', page: 'services', action: 'Ouvrir Services puis Campus',
      summary: 'Ouvrir Campus depuis Services, choisir une formation gratuite et suivre sa progression.',
      prerequisites: ['Être connecté au BackOffice membre.'],
      steps: [
        ['Ouvrez Services', 'Campus est accessible depuis sa carte dans la grille des services.'],
        ['Cliquez sur Campus', 'La carte ouvre la page Campus existante dans votre BackOffice.'],
        ['Choisissez une catégorie ou une formation', 'Utilisez les filtres et les fiches pour consulter le contenu disponible.'],
        ['Démarrez une formation', 'Les formations actuellement publiées sont gratuites. Ouvrez un cours puis sélectionnez une leçon.'],
        ['Suivez votre progression', 'Terminez les leçons dans l’ordre proposé et revenez au catalogue pour poursuivre une autre formation.'],
      ],
      tip: 'Si Campus n’apparaît pas dans Services, rafraîchissez la page puis vérifiez le statut du service.'
    },
    {
      id: 'marketing', category: 'services', icon: 'fa-bullhorn', color: '#ec4899',
      title: 'Utiliser les outils Marketing', duration: '4 min', page: 'marketing', action: 'Ouvrir Marketing',
      summary: 'Télécharger les documents, retrouver votre lien de parrainage et partager les ressources officielles.',
      prerequisites: ['Respecter les documents et visuels officiels disponibles dans votre espace.'],
      steps: [
        ['Ouvrez Marketing', 'La page affiche les ressources publiées par catégorie.'],
        ['Utilisez les filtres', 'Choisissez une catégorie ou les contenus mis en avant pour trouver rapidement un document.'],
        ['Ouvrez ou téléchargez la ressource', 'Utilisez les actions proposées sur la fiche sans modifier le fichier officiel.'],
        ['Copiez votre lien de parrainage', 'Lorsque le lien est disponible, copiez-le en entier avant de le partager.'],
        ['Vérifiez avant publication', 'N’ajoutez pas de promesse de revenu et ne modifiez pas les informations réglementaires du document.'],
      ]
    },
    {
      id: 'support', category: 'account', icon: 'fa-headset', color: '#14b8a6',
      title: 'Contacter efficacement le support', duration: '4 min', page: 'support', action: 'Ouvrir Support',
      summary: 'Créer un ticket complet avec les bonnes références sans partager vos secrets.',
      prerequisites: ['Rechercher d’abord la réponse dans ce centre de tutoriels et dans l’historique concerné.'],
      steps: [
        ['Ouvrez Support', 'Choisissez le sujet correspondant réellement au problème.'],
        ['Donnez un titre précis', 'Exemple : Recharge du 24 octobre toujours en attente, plutôt que Ça ne marche pas.'],
        ['Décrivez les étapes', 'Indiquez la page, l’action effectuée, la date, le statut et le message d’erreur.'],
        ['Ajoutez la référence utile', 'Commande, transaction ou retrait : transmettez son identifiant visible, jamais votre mot de passe ou PIN.'],
        ['Suivez le même ticket', 'Évitez de créer plusieurs tickets identiques ; répondez dans le dossier existant.'],
      ],
      warning: 'Masquez les numéros sensibles sur une capture et ne joignez un document d’identité que dans le parcours KYC prévu.'
    },
  ]

  const visualCaptions = {
    dashboard: 'Repérez les cartes principales du tableau de bord et le menu de navigation.',
    registration: 'Exemple anonymisé du formulaire de création d’un nouveau membre.',
    'profile-security': 'Les informations personnelles et les accès de sécurité sont regroupés dans Mon Profil.',
    kyc: 'La page KYC indique clairement le niveau de vérification et les documents attendus.',
    packages: 'Comparez les catégories de packages avant d’ouvrir une offre.',
    license: 'Vérifiez le statut, la date d’expiration et les actions disponibles pour votre licence.',
    'wallet-topup': 'Le Portefeuille distingue le solde principal, les crédits et les réserves.',
    withdrawal: 'La page Retrait affiche les conditions à satisfaire avant toute demande.',
    transactions: 'L’historique centralise les mouvements et leurs statuts.',
    'team-tree': 'Mon Équipe regroupe les filleuls directs et l’accès aux différentes vues du réseau.',
    bv: 'Le Journal BV permet de retrouver la source, la jambe et la période de chaque volume.',
    commissions: 'La page Commissions présente les lignes calculées et leur état.',
    services: 'La grille Services affiche les cartes disponibles et leur niveau d’accès.',
    campus: 'Campus s’ouvre dans le BackOffice depuis la carte correspondante de Services.',
    marketing: 'Espace Marketing centralise les ressources officielles et le lien de parrainage.',
    support: 'Le Support permet de créer et suivre un ticket sans partager de secret.',
  }
  tutorials.forEach(item => {
    item.images = [{
      src: `/static/tutorials/${item.id}.webp`,
      alt: `Capture annotée — ${item.title}`,
      caption: visualCaptions[item.id],
    }]
  })
  const withdrawalTutorial = tutorials.find(item => item.id === 'withdrawal')
  if (withdrawalTutorial) withdrawalTutorial.images = [
    { step: 1, src: '/static/tutorials/withdrawal-step-1.webp', alt: 'Étape 1 — ouvrir Retrait dans le menu', caption: 'Cliquez sur « Retrait » dans le menu de gauche.' },
    { step: 2, src: '/static/tutorials/withdrawal-step-2.webp', alt: 'Étape 2 — contrôler les conditions du retrait', caption: 'Contrôlez le KYC, le jour autorisé, le solde retirable et les demandes en cours.' },
    { step: 3, src: '/static/tutorials/withdrawal-step-3.webp', alt: 'Étape 3 — saisir le montant du retrait', caption: 'Saisissez le montant dans le champ encadré en rouge.' },
    { step: 4, src: '/static/tutorials/withdrawal-step-4.webp', alt: 'Étape 4 — choisir le moyen de réception', caption: 'Choisissez PayPal, virement bancaire ou crypto, puis vérifiez la destination.' },
    { step: 5, src: '/static/tutorials/withdrawal-step-5.webp', alt: 'Étape 5 — saisir le PIN de sécurité', caption: 'Saisissez votre PIN uniquement dans le champ officiel encadré.' },
    { step: 6, src: '/static/tutorials/withdrawal-step-6.webp', alt: 'Étape 6 — vérifier et ouvrir la confirmation', caption: 'Relisez le récapitulatif avant de cliquer sur le bouton de vérification.' },
  ]

  const pageTutorialMap = {
    dashboard: 'dashboard', team: 'team-tree', tree: 'team-tree', bv: 'bv', commissions: 'commissions',
    wallet: 'wallet-topup', withdraw: 'withdrawal', transactions: 'transactions', packages: 'packages',
    license: 'license', kyc: 'kyc', services: 'services', campus: 'campus', marketing: 'marketing',
    profile: 'profile-security', support: 'support',
  }

  let activeCategory = 'all'
  let searchTerm = ''

  function completedSet() {
    try { return new Set(JSON.parse(localStorage.getItem(STORAGE_KEY) || '[]')) } catch (_) { return new Set() }
  }

  function saveCompleted(set) {
    localStorage.setItem(STORAGE_KEY, JSON.stringify([...set]))
  }

  function injectStyles() {
    if (document.getElementById('member-tutorial-styles')) return
    const style = document.createElement('style')
    style.id = 'member-tutorial-styles'
    style.textContent = `
      #member-tutorial-launcher{position:fixed;right:150px;bottom:20px;z-index:2147483646;border:1px solid rgba(239,68,68,.45);background:linear-gradient(135deg,rgba(127,29,29,.96),rgba(69,10,10,.96));color:#fff;border-radius:24px;padding:8px 15px;box-shadow:0 4px 20px rgba(0,0,0,.42);font:600 13px system-ui;cursor:pointer;display:none;align-items:center;gap:7px}
      #member-tutorial-launcher:hover{transform:translateY(-1px);border-color:rgba(248,113,113,.8)}
      #member-tutorial-overlay{position:fixed;inset:0;z-index:2147483645;background:rgba(0,2,18,.82);backdrop-filter:blur(5px);display:none;align-items:center;justify-content:center;padding:18px;font-family:system-ui,-apple-system,sans-serif}
      #member-tutorial-overlay.open{display:flex}
      .mtut-shell{width:min(1080px,100%);height:min(760px,92vh);background:#070b27;border:1px solid rgba(96,112,180,.28);border-radius:24px;box-shadow:0 30px 90px rgba(0,0,0,.65);display:flex;flex-direction:column;overflow:hidden;color:#f8fafc}
      .mtut-header{padding:20px 22px 16px;border-bottom:1px solid rgba(96,112,180,.2);background:linear-gradient(135deg,#0a1238,#160b2b);display:flex;align-items:flex-start;justify-content:space-between;gap:16px}
      .mtut-header h2{font-size:22px;font-weight:800;margin:0}.mtut-header p{font-size:13px;color:#94a3b8;margin:4px 0 0}.mtut-close{width:38px;height:38px;border-radius:12px;border:1px solid rgba(255,255,255,.12);background:rgba(255,255,255,.05);color:#cbd5e1;cursor:pointer}
      .mtut-progress{height:4px;background:rgba(255,255,255,.06)}.mtut-progress>span{display:block;height:100%;background:linear-gradient(90deg,#ef4444,#f59e0b);transition:width .25s}
      .mtut-body{display:flex;flex:1;min-height:0}.mtut-sidebar{width:245px;border-right:1px solid rgba(96,112,180,.18);padding:16px;background:#060920;overflow-y:auto}.mtut-content{flex:1;min-width:0;padding:20px;overflow-y:auto}
      .mtut-search{width:100%;box-sizing:border-box;background:#111633;border:1px solid rgba(148,163,184,.22);border-radius:12px;color:#fff;padding:10px 12px 10px 35px;outline:none}.mtut-search:focus{border-color:#ef4444}.mtut-search-wrap{position:relative;margin-bottom:14px}.mtut-search-wrap i{position:absolute;left:12px;top:13px;color:#64748b;font-size:12px}
      .mtut-cat{width:100%;display:flex;align-items:center;gap:9px;padding:10px 11px;margin:3px 0;border:0;border-radius:11px;background:transparent;color:#94a3b8;text-align:left;cursor:pointer;font-size:13px}.mtut-cat.active,.mtut-cat:hover{background:rgba(239,68,68,.13);color:#fff}.mtut-cat span{margin-left:auto;font-size:10px;background:rgba(255,255,255,.08);border-radius:999px;padding:2px 7px}
      .mtut-current{border:1px solid rgba(59,130,246,.25);background:rgba(30,64,175,.12);border-radius:14px;padding:13px;margin-bottom:16px}.mtut-current button{margin-top:9px;background:#2563eb;color:#fff;border:0;border-radius:9px;padding:7px 10px;cursor:pointer;font-weight:700;font-size:12px}
      .mtut-summary{display:flex;justify-content:space-between;gap:12px;align-items:end;margin-bottom:18px}.mtut-summary h3{font-size:20px;margin:0}.mtut-summary p{color:#94a3b8;font-size:13px;margin:4px 0 0}.mtut-count{font-size:12px;color:#cbd5e1;white-space:nowrap}
      .mtut-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:13px}.mtut-card{border:1px solid rgba(96,112,180,.2);background:linear-gradient(145deg,#0b1031,#090d26);border-radius:16px;padding:16px;text-align:left;color:#fff;cursor:pointer;transition:.2s}.mtut-card:hover{transform:translateY(-2px);border-color:rgba(239,68,68,.45)}.mtut-card-top{display:flex;align-items:center;justify-content:space-between}.mtut-icon{width:38px;height:38px;border-radius:11px;display:flex;align-items:center;justify-content:center}.mtut-done{font-size:10px;color:#4ade80}.mtut-card h4{font-size:15px;margin:12px 0 5px}.mtut-card p{font-size:12px;color:#94a3b8;line-height:1.5;margin:0}.mtut-meta{display:flex;gap:10px;margin-top:12px;color:#64748b;font-size:10px}
      .mtut-back{border:0;background:transparent;color:#94a3b8;cursor:pointer;padding:0;margin-bottom:14px}.mtut-detail-head{display:flex;gap:14px;align-items:flex-start;margin-bottom:18px}.mtut-detail-head h3{font-size:22px;margin:0 0 5px}.mtut-detail-head p{color:#94a3b8;font-size:13px;line-height:1.55;margin:0}.mtut-prereq,.mtut-tip,.mtut-warning{border-radius:13px;padding:13px 14px;margin:14px 0;font-size:12px;line-height:1.55}.mtut-prereq{background:rgba(59,130,246,.09);border:1px solid rgba(59,130,246,.24)}.mtut-tip{background:rgba(34,197,94,.08);border:1px solid rgba(34,197,94,.22);color:#bbf7d0}.mtut-warning{background:rgba(245,158,11,.09);border:1px solid rgba(245,158,11,.25);color:#fde68a}.mtut-steps{display:flex;flex-direction:column;gap:10px}.mtut-step{display:grid;grid-template-columns:34px 1fr;gap:11px;background:#0b102d;border:1px solid rgba(96,112,180,.18);border-radius:14px;padding:13px}.mtut-step-num{width:30px;height:30px;border-radius:50%;display:flex;align-items:center;justify-content:center;background:rgba(239,68,68,.16);color:#fca5a5;font-weight:800;font-size:12px}.mtut-step h4{margin:1px 0 4px;font-size:13px}.mtut-step p{margin:0;color:#94a3b8;font-size:12px;line-height:1.55}.mtut-actions{display:flex;gap:10px;flex-wrap:wrap;margin-top:18px}.mtut-primary,.mtut-secondary{border:0;border-radius:11px;padding:10px 14px;font-weight:750;font-size:12px;cursor:pointer}.mtut-primary{background:#dc2626;color:#fff}.mtut-secondary{background:#17203f;color:#dbeafe;border:1px solid rgba(148,163,184,.2)}
      .mtut-gallery{margin:0 0 17px}.mtut-visual,.mtut-step-visual{display:block;width:100%;padding:0;border:1px solid rgba(96,112,180,.3);border-radius:15px;overflow:hidden;background:#05081d;color:#cbd5e1;text-align:left;cursor:zoom-in}.mtut-visual img,.mtut-step-visual img{display:block;width:100%;aspect-ratio:16/9;object-fit:cover;background:#020617}.mtut-visual figcaption,.mtut-step-visual figcaption{padding:9px 12px;font-size:11px;line-height:1.45;color:#94a3b8}.mtut-visual-hint{float:right;color:#fca5a5;font-weight:700}.mtut-step-visual{grid-column:1/-1;margin-top:2px}.mtut-step-visual figcaption strong{color:#fca5a5;margin-right:6px}
      #mtut-lightbox{position:fixed;inset:0;z-index:2147483647;display:none;align-items:center;justify-content:center;padding:24px;background:rgba(0,0,0,.94);font-family:system-ui,-apple-system,sans-serif}#mtut-lightbox.open{display:flex}.mtut-lightbox-figure{max-width:min(1280px,96vw);margin:0;text-align:center;color:#e2e8f0}.mtut-lightbox-figure img{display:block;max-width:100%;max-height:82vh;border-radius:13px;box-shadow:0 24px 80px rgba(0,0,0,.75)}.mtut-lightbox-figure figcaption{padding:12px;font-size:13px}.mtut-lightbox-close,.mtut-lightbox-nav{position:fixed;border:1px solid rgba(255,255,255,.2);background:rgba(15,23,42,.9);color:#fff;cursor:pointer}.mtut-lightbox-close{top:18px;right:18px;width:42px;height:42px;border-radius:50%}.mtut-lightbox-nav{top:50%;transform:translateY(-50%);width:44px;height:58px;border-radius:12px}.mtut-lightbox-prev{left:18px}.mtut-lightbox-next{right:18px}
      #member-context-help-btn{border:1px solid rgba(239,68,68,.3);background:rgba(127,29,29,.2);color:#fca5a5;border-radius:10px;width:34px;height:34px;cursor:pointer}
      @media(max-width:760px){#member-tutorial-launcher{right:14px;bottom:70px;padding:9px 13px}#member-tutorial-overlay{padding:0}.mtut-shell{height:100%;max-height:none;border-radius:0}.mtut-body{display:block;overflow-y:auto}.mtut-sidebar{width:auto;border-right:0;border-bottom:1px solid rgba(96,112,180,.18);overflow:visible}.mtut-cats{display:flex;overflow-x:auto;gap:5px;padding-bottom:3px}.mtut-cat{width:auto;white-space:nowrap}.mtut-cat span{display:none}.mtut-content{overflow:visible;padding:16px}.mtut-grid{grid-template-columns:1fr}.mtut-summary{align-items:flex-start;flex-direction:column}.mtut-header{padding:16px}.mtut-header h2{font-size:19px}.mtut-visual figcaption{font-size:10px}#mtut-lightbox{padding:8px}.mtut-lightbox-nav{top:auto;bottom:15px;transform:none}.mtut-lightbox-close{top:10px;right:10px}}
    `
    document.head.appendChild(style)
  }

  function tutorialById(id) { return tutorials.find(item => item.id === id) }

  function tutorialForCurrentPage() {
    const page = typeof currentPage === 'string' ? currentPage : 'dashboard'
    return tutorialById(pageTutorialMap[page] || 'dashboard')
  }

  function ensureUI() {
    injectStyles()
    if (!document.getElementById('member-tutorial-launcher')) {
      const button = document.createElement('button')
      button.id = 'member-tutorial-launcher'
      button.type = 'button'
      button.innerHTML = '<i class="fas fa-circle-play" aria-hidden="true"></i><span>Tutoriels</span>'
      button.setAttribute('aria-label', 'Ouvrir le centre de tutoriels')
      button.addEventListener('click', () => openTutorialCenter())
      document.body.appendChild(button)
    }
    if (!document.getElementById('member-tutorial-overlay')) {
      const overlay = document.createElement('div')
      overlay.id = 'member-tutorial-overlay'
      overlay.setAttribute('role', 'dialog')
      overlay.setAttribute('aria-modal', 'true')
      overlay.setAttribute('aria-label', 'Centre de tutoriels LEADER')
      overlay.innerHTML = '<section class="mtut-shell"><header class="mtut-header"><div><h2><i class="fas fa-graduation-cap" style="color:#ef4444;margin-right:9px"></i>Centre de tutoriels LEADER</h2><p>Des guides simples pour utiliser votre BackOffice en toute autonomie.</p></div><button type="button" class="mtut-close" aria-label="Fermer"><i class="fas fa-times"></i></button></header><div class="mtut-progress"><span></span></div><div class="mtut-body"><aside class="mtut-sidebar"><div class="mtut-search-wrap"><i class="fas fa-search"></i><input id="mtut-search" class="mtut-search" type="search" placeholder="Rechercher un tutoriel…" autocomplete="off"></div><div class="mtut-cats"></div></aside><main class="mtut-content"></main></div></section>'
      overlay.addEventListener('click', event => { if (event.target === overlay) closeTutorialCenter() })
      overlay.querySelector('.mtut-close').addEventListener('click', closeTutorialCenter)
      overlay.querySelector('#mtut-search').addEventListener('input', event => {
        searchTerm = event.target.value.trim().toLowerCase()
        renderTutorialList()
      })
      document.body.appendChild(overlay)
    }
    if (!document.getElementById('mtut-lightbox')) {
      const lightbox = document.createElement('div')
      lightbox.id = 'mtut-lightbox'
      lightbox.setAttribute('role', 'dialog')
      lightbox.setAttribute('aria-modal', 'true')
      lightbox.setAttribute('aria-label', 'Agrandissement de la capture du tutoriel')
      lightbox.innerHTML = '<button type="button" class="mtut-lightbox-close" aria-label="Fermer l’image"><i class="fas fa-times"></i></button><button type="button" class="mtut-lightbox-nav mtut-lightbox-prev" aria-label="Image précédente"><i class="fas fa-chevron-left"></i></button><figure class="mtut-lightbox-figure"><img alt=""><figcaption></figcaption></figure><button type="button" class="mtut-lightbox-nav mtut-lightbox-next" aria-label="Image suivante"><i class="fas fa-chevron-right"></i></button>'
      lightbox.querySelector('.mtut-lightbox-close').addEventListener('click', closeTutorialImage)
      lightbox.querySelector('.mtut-lightbox-prev').addEventListener('click', () => moveTutorialImage(-1))
      lightbox.querySelector('.mtut-lightbox-next').addEventListener('click', () => moveTutorialImage(1))
      lightbox.addEventListener('click', event => { if (event.target === lightbox) closeTutorialImage() })
      document.body.appendChild(lightbox)
    }
    ensureContextButton()
    updateLauncherVisibility()
  }

  function ensureContextButton() {
    if (document.getElementById('member-context-help-btn')) return
    const headerActions = document.querySelector('#app header > .flex.items-center')
    if (!headerActions) return
    const button = document.createElement('button')
    button.id = 'member-context-help-btn'
    button.type = 'button'
    button.title = 'Aide pour cette page'
    button.setAttribute('aria-label', 'Ouvrir le tutoriel de cette page')
    button.innerHTML = '<i class="fas fa-question"></i>'
    button.addEventListener('click', () => {
      const item = tutorialForCurrentPage()
      openTutorialCenter(item.id)
    })
    headerActions.insertBefore(button, headerActions.firstChild)
  }

  function updateLauncherVisibility() {
    const app = document.getElementById('app')
    const launcher = document.getElementById('member-tutorial-launcher')
    const contextButton = document.getElementById('member-context-help-btn')
    const visible = app && !app.classList.contains('hidden')
    if (launcher) {
      launcher.style.display = visible ? 'flex' : 'none'
      const languageSelector = document.getElementById('i18n-lang-selector')
      if (window.innerWidth > 760 && languageSelector) {
        launcher.style.right = `${20 + languageSelector.offsetWidth + 10}px`
      } else {
        launcher.style.right = ''
      }
    }
    if (contextButton) contextButton.style.display = visible ? '' : 'none'
  }

  function updateProgress() {
    const done = completedSet().size
    const pct = Math.round((Math.min(done, tutorials.length) / tutorials.length) * 100)
    const bar = document.querySelector('#member-tutorial-overlay .mtut-progress span')
    if (bar) bar.style.width = `${pct}%`
  }

  function renderCategories() {
    const host = document.querySelector('#member-tutorial-overlay .mtut-cats')
    if (!host) return
    host.innerHTML = ''
    categories.forEach(category => {
      const count = category.id === 'all' ? tutorials.length : tutorials.filter(item => item.category === category.id).length
      const button = document.createElement('button')
      button.type = 'button'
      button.className = `mtut-cat${activeCategory === category.id ? ' active' : ''}`
      button.innerHTML = `<i class="fas ${category.icon}"></i>${category.label}<span>${count}</span>`
      button.addEventListener('click', () => {
        activeCategory = category.id
        renderCategories()
        renderTutorialList()
      })
      host.appendChild(button)
    })
  }

  function filteredTutorials() {
    return tutorials.filter(item => {
      const categoryMatch = activeCategory === 'all' || item.category === activeCategory
      const haystack = `${item.title} ${item.summary} ${item.steps.map(step => step.join(' ')).join(' ')}`.toLowerCase()
      return categoryMatch && (!searchTerm || haystack.includes(searchTerm))
    })
  }

  function renderTutorialList() {
    const host = document.querySelector('#member-tutorial-overlay .mtut-content')
    if (!host) return
    const done = completedSet()
    const list = filteredTutorials()
    const current = tutorialForCurrentPage()
    host.innerHTML = `
      <section class="mtut-current">
        <strong><i class="fas fa-location-dot" style="color:#60a5fa;margin-right:7px"></i>Aide pour la page actuelle</strong>
        <div style="color:#94a3b8;font-size:12px;margin-top:4px">${current.title}</div>
        <button type="button" data-current-tutorial="${current.id}">Voir ce guide</button>
      </section>
      <div class="mtut-summary"><div><h3>Guides pratiques</h3><p>Choisissez un sujet et suivez les étapes dans l’ordre.</p></div><div class="mtut-count">${done.size}/${tutorials.length} terminés · ${list.length} affichés</div></div>
      <div class="mtut-grid"></div>`
    host.querySelector('[data-current-tutorial]').addEventListener('click', () => renderTutorialDetail(current.id))
    const grid = host.querySelector('.mtut-grid')
    if (!list.length) {
      grid.innerHTML = '<div style="grid-column:1/-1;text-align:center;color:#64748b;padding:48px 12px"><i class="fas fa-search" style="font-size:24px;margin-bottom:12px"></i><p>Aucun tutoriel ne correspond à votre recherche.</p></div>'
      updateProgress()
      return
    }
    list.forEach(item => {
      const card = document.createElement('button')
      card.type = 'button'
      card.className = 'mtut-card'
      card.innerHTML = `<div class="mtut-card-top"><span class="mtut-icon" style="background:${item.color}20;color:${item.color}"><i class="fas ${item.icon}"></i></span>${done.has(item.id) ? '<span class="mtut-done"><i class="fas fa-circle-check"></i> Terminé</span>' : ''}</div><h4>${item.title}</h4><p>${item.summary}</p><div class="mtut-meta"><span><i class="far fa-clock"></i> ${item.duration}</span><span>${item.steps.length} étapes</span></div>`
      card.addEventListener('click', () => renderTutorialDetail(item.id))
      grid.appendChild(card)
    })
    updateProgress()
  }

  function renderTutorialDetail(id) {
    const item = tutorialById(id)
    const host = document.querySelector('#member-tutorial-overlay .mtut-content')
    if (!item || !host) return
    const done = completedSet()
    host.innerHTML = `
      <button type="button" class="mtut-back"><i class="fas fa-arrow-left" style="margin-right:7px"></i>Tous les tutoriels</button>
      <div class="mtut-detail-head"><span class="mtut-icon" style="background:${item.color}20;color:${item.color};flex:none"><i class="fas ${item.icon}"></i></span><div><h3>${item.title}</h3><p>${item.summary}</p><div class="mtut-meta"><span><i class="far fa-clock"></i> ${item.duration}</span><span>${item.steps.length} étapes</span></div></div></div>
      ${item.images?.some(image => !image.step) ? `<section class="mtut-gallery" aria-label="Captures annotées">${item.images.map((image, index) => image.step ? '' : `<button type="button" class="mtut-visual" data-image-index="${index}"><figure style="margin:0"><img src="${image.src}" alt="${image.alt}" loading="lazy"><figcaption>${image.caption}<span class="mtut-visual-hint"><i class="fas fa-magnifying-glass-plus"></i> Agrandir</span></figcaption></figure></button>`).join('')}</section>` : ''}
      ${item.prerequisites?.length ? `<section class="mtut-prereq"><strong><i class="fas fa-clipboard-check" style="margin-right:7px;color:#60a5fa"></i>Avant de commencer</strong><ul style="margin:7px 0 0 17px;color:#cbd5e1">${item.prerequisites.map(value => `<li>${value}</li>`).join('')}</ul></section>` : ''}
      <div class="mtut-steps">${item.steps.map((step, index) => { const imageIndex = item.images?.findIndex(image => image.step === index + 1) ?? -1; const image = imageIndex >= 0 ? item.images[imageIndex] : null; return `<article class="mtut-step"><div class="mtut-step-num">${index + 1}</div><div><h4>${step[0]}</h4><p>${step[1]}</p></div>${image ? `<button type="button" class="mtut-step-visual" data-image-index="${imageIndex}"><figure style="margin:0"><img src="${image.src}" alt="${image.alt}" loading="lazy"><figcaption><strong>Capture de l’étape ${index + 1}</strong>${image.caption}<span class="mtut-visual-hint"><i class="fas fa-magnifying-glass-plus"></i> Agrandir</span></figcaption></figure></button>` : ''}</article>` }).join('')}</div>
      ${item.tip ? `<div class="mtut-tip"><strong><i class="fas fa-lightbulb" style="margin-right:7px"></i>Conseil :</strong> ${item.tip}</div>` : ''}
      ${item.warning ? `<div class="mtut-warning"><strong><i class="fas fa-triangle-exclamation" style="margin-right:7px"></i>Attention :</strong> ${item.warning}</div>` : ''}
      <div class="mtut-actions"><button type="button" class="mtut-primary" data-open-page><i class="fas fa-arrow-up-right-from-square" style="margin-right:7px"></i>${item.action}</button><button type="button" class="mtut-secondary" data-complete><i class="fas ${done.has(item.id) ? 'fa-rotate-left' : 'fa-circle-check'}" style="margin-right:7px"></i>${done.has(item.id) ? 'Marquer comme non terminé' : 'Marquer comme terminé'}</button></div>`
    host.querySelector('.mtut-back').addEventListener('click', renderTutorialList)
    host.querySelectorAll('[data-image-index]').forEach(button => button.addEventListener('click', () => openTutorialImage(item.id, Number(button.dataset.imageIndex))))
    host.querySelector('[data-open-page]').addEventListener('click', () => openTutorialDestination(item))
    host.querySelector('[data-complete]').addEventListener('click', () => {
      const completed = completedSet()
      completed.has(item.id) ? completed.delete(item.id) : completed.add(item.id)
      saveCompleted(completed)
      renderTutorialDetail(item.id)
      updateProgress()
    })
    updateProgress()
    host.scrollTop = 0
  }

  let activeImageTutorialId = null
  let activeImageIndex = 0

  function openTutorialImage(tutorialId, index) {
    const item = tutorialById(tutorialId)
    if (!item?.images?.length) return
    activeImageTutorialId = tutorialId
    activeImageIndex = Math.max(0, Math.min(index || 0, item.images.length - 1))
    renderTutorialImage()
    const lightbox = document.getElementById('mtut-lightbox')
    lightbox?.classList.add('open')
    lightbox?.querySelector('.mtut-lightbox-close')?.focus()
  }

  function renderTutorialImage() {
    const item = tutorialById(activeImageTutorialId)
    const lightbox = document.getElementById('mtut-lightbox')
    if (!item?.images?.length || !lightbox) return
    const image = item.images[activeImageIndex]
    const img = lightbox.querySelector('img')
    img.src = image.src
    img.alt = image.alt
    lightbox.querySelector('figcaption').textContent = `${image.step ? `Étape ${image.step} · ` : ''}${image.caption}${item.images.length > 1 ? ` — ${activeImageIndex + 1}/${item.images.length}` : ''}`
    const multiple = item.images.length > 1
    lightbox.querySelectorAll('.mtut-lightbox-nav').forEach(button => { button.style.display = multiple ? '' : 'none' })
  }

  function moveTutorialImage(delta) {
    const item = tutorialById(activeImageTutorialId)
    if (!item?.images?.length) return
    activeImageIndex = (activeImageIndex + delta + item.images.length) % item.images.length
    renderTutorialImage()
  }

  function closeTutorialImage() {
    document.getElementById('mtut-lightbox')?.classList.remove('open')
  }

  function openTutorialDestination(item) {
    closeTutorialCenter()
    if (item.page && typeof showPage === 'function') {
      showPage(item.page)
      if (typeof closeSidebar === 'function') closeSidebar()
    }
  }

  function openTutorialCenter(id) {
    ensureUI()
    const overlay = document.getElementById('member-tutorial-overlay')
    if (!overlay) return
    overlay.classList.add('open')
    document.body.style.overflow = 'hidden'
    const launcher = document.getElementById('member-tutorial-launcher')
    const languageSelector = document.getElementById('i18n-lang-selector')
    if (launcher) launcher.style.visibility = 'hidden'
    if (languageSelector) languageSelector.style.visibility = 'hidden'
    renderCategories()
    if (id && tutorialById(id)) renderTutorialDetail(id)
    else renderTutorialList()
    setTimeout(() => overlay.querySelector('.mtut-close')?.focus(), 30)
  }

  function closeTutorialCenter() {
    const overlay = document.getElementById('member-tutorial-overlay')
    overlay?.classList.remove('open')
    document.body.style.overflow = ''
    const launcher = document.getElementById('member-tutorial-launcher')
    const languageSelector = document.getElementById('i18n-lang-selector')
    if (launcher) launcher.style.visibility = ''
    if (languageSelector) languageSelector.style.visibility = ''
    updateLauncherVisibility()
  }

  window.openTutorialCenter = openTutorialCenter
  window.closeTutorialCenter = closeTutorialCenter
  window.openTutorialForCurrentPage = () => openTutorialCenter(tutorialForCurrentPage().id)

  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && document.getElementById('mtut-lightbox')?.classList.contains('open')) closeTutorialImage()
    else if (event.key === 'Escape' && document.getElementById('member-tutorial-overlay')?.classList.contains('open')) closeTutorialCenter()
    else if (event.key === 'ArrowLeft' && document.getElementById('mtut-lightbox')?.classList.contains('open')) moveTutorialImage(-1)
    else if (event.key === 'ArrowRight' && document.getElementById('mtut-lightbox')?.classList.contains('open')) moveTutorialImage(1)
  })

  function init() {
    ensureUI()
    const app = document.getElementById('app')
    if (app) new MutationObserver(updateLauncherVisibility).observe(app, { attributes: true, attributeFilter: ['class'] })
    setInterval(() => { ensureContextButton(); updateLauncherVisibility() }, 1500)
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init)
  else init()
})()
