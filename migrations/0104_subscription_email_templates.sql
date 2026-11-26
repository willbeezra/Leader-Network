-- Migration 0104 : Templates email pour les abonnements rolling
-- Crée les 4 templates manquants : subscription_renewed, subscription_reminder,
-- subscription_cb_failed, subscription_suspended
-- Structure réelle : id, name, description, subject, body_html, cta_label, cta_url, is_active, variables, updated_at

-- ─── 1. subscription_renewed ────────────────────────────────────────────────
INSERT OR IGNORE INTO email_templates (id, name, description, subject, body_html, cta_label, cta_url, is_active, variables)
VALUES (
  'subscription_renewed',
  'Abonnement renouvelé',
  'Email envoyé au membre lorsque son abonnement est renouvelé avec succès',
  'Votre abonnement {{package_nom}} a été renouvelé ✓',
  '<!DOCTYPE html>
<html lang="fr">
<head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:#f4f6f8;font-family:Arial,sans-serif;">
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#f4f6f8;padding:40px 20px;">
    <tr><td align="center">
      <table width="600" cellpadding="0" cellspacing="0" style="background:#ffffff;border-radius:8px;overflow:hidden;box-shadow:0 2px 8px rgba(0,0,0,0.08);">
        <tr><td style="background:linear-gradient(135deg,#1a1a2e,#16213e);padding:32px;text-align:center;">
          <h1 style="color:#d4af37;margin:0;font-size:24px;letter-spacing:1px;">WILL BE LEADER</h1>
          <p style="color:#ffffff;margin:8px 0 0;font-size:14px;opacity:0.8;">Votre espace de croissance</p>
        </td></tr>
        <tr><td style="padding:40px 40px 32px;">
          <h2 style="color:#1a1a2e;font-size:20px;margin:0 0 16px;">Renouvellement confirmé ✓</h2>
          <p style="color:#555;line-height:1.6;margin:0 0 16px;">Bonjour <strong>{{prenom}}</strong>,</p>
          <p style="color:#555;line-height:1.6;margin:0 0 24px;">
            Votre abonnement <strong>{{package_nom}}</strong> a été renouvelé avec succès pour la période <strong>{{periode}}</strong>.
          </p>
          <table width="100%" style="background:#f0f7f0;border-radius:6px;margin:0 0 24px;">
            <tr><td style="padding:20px;">
              <p style="margin:0 0 8px;color:#2d7a2d;font-weight:bold;font-size:16px;">Détails du renouvellement</p>
              <p style="margin:0;color:#333;font-size:14px;">Montant débité : <strong>{{montant}} EUR</strong></p>
              <p style="margin:4px 0 0;color:#333;font-size:14px;">Méthode : <strong>{{methode}}</strong></p>
              <p style="margin:4px 0 0;color:#333;font-size:14px;">Prochaine échéance : <strong>{{prochaine_echeance}}</strong></p>
            </td></tr>
          </table>
          <p style="color:#555;line-height:1.6;margin:0 0 32px;">
            Votre accès à l''espace membre reste actif. Continuez à avancer vers vos objectifs !
          </p>
          <div style="text-align:center;margin:0 0 32px;">
            <a href="{{dashboard_url}}" style="background:linear-gradient(135deg,#d4af37,#b8962e);color:#1a1a2e;padding:14px 32px;border-radius:6px;text-decoration:none;font-weight:bold;font-size:15px;display:inline-block;">
              Accéder à mon espace
            </a>
          </div>
        </td></tr>
        <tr><td style="background:#f8f9fa;padding:20px 40px;text-align:center;border-top:1px solid #e9ecef;">
          <p style="margin:0;color:#999;font-size:12px;">© Will Be Leader — Île Maurice</p>
          <p style="margin:4px 0 0;color:#999;font-size:12px;">Vous recevez cet email car vous êtes membre actif.</p>
        </td></tr>
      </table>
    </td></tr>
  </table>
</body>
</html>',
  'Accéder à mon espace',
  'https://willbeleader.com',
  1,
  '["prenom","package_nom","montant","methode","periode","prochaine_echeance","dashboard_url"]'
);

-- ─── 2. subscription_reminder ───────────────────────────────────────────────
INSERT OR IGNORE INTO email_templates (id, name, description, subject, body_html, cta_label, cta_url, is_active, variables)
VALUES (
  'subscription_reminder',
  'Rappel avant renouvellement abonnement',
  'Email de rappel envoyé J-N avant la prochaine date de prélèvement',
  'Rappel : votre abonnement {{package_nom}} sera prélevé dans {{jours_restants}} jours',
  '<!DOCTYPE html>
<html lang="fr">
<head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:#f4f6f8;font-family:Arial,sans-serif;">
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#f4f6f8;padding:40px 20px;">
    <tr><td align="center">
      <table width="600" cellpadding="0" cellspacing="0" style="background:#ffffff;border-radius:8px;overflow:hidden;box-shadow:0 2px 8px rgba(0,0,0,0.08);">
        <tr><td style="background:linear-gradient(135deg,#1a1a2e,#16213e);padding:32px;text-align:center;">
          <h1 style="color:#d4af37;margin:0;font-size:24px;letter-spacing:1px;">WILL BE LEADER</h1>
          <p style="color:#ffffff;margin:8px 0 0;font-size:14px;opacity:0.8;">Rappel abonnement</p>
        </td></tr>
        <tr><td style="padding:40px 40px 32px;">
          <h2 style="color:#1a1a2e;font-size:20px;margin:0 0 16px;">Votre abonnement sera renouvelé bientôt</h2>
          <p style="color:#555;line-height:1.6;margin:0 0 16px;">Bonjour <strong>{{prenom}}</strong>,</p>
          <p style="color:#555;line-height:1.6;margin:0 0 24px;">
            Votre abonnement <strong>{{package_nom}}</strong> sera automatiquement renouvelé dans <strong>{{jours_restants}} jours</strong>, le <strong>{{date_echeance}}</strong>.
          </p>
          <table width="100%" style="background:#fff8e1;border-radius:6px;margin:0 0 24px;border:1px solid #ffe082;">
            <tr><td style="padding:20px;">
              <p style="margin:0 0 8px;color:#f57c00;font-weight:bold;font-size:16px;">Informations de renouvellement</p>
              <p style="margin:0;color:#333;font-size:14px;">Abonnement : <strong>{{package_nom}}</strong></p>
              <p style="margin:4px 0 0;color:#333;font-size:14px;">Montant : <strong>{{montant}} EUR</strong></p>
              <p style="margin:4px 0 0;color:#333;font-size:14px;">Date de prélèvement : <strong>{{date_echeance}}</strong></p>
            </td></tr>
          </table>
          <p style="color:#555;line-height:1.6;margin:0 0 24px;">
            Assurez-vous que votre moyen de paiement est valide ou que votre wallet dispose des fonds suffisants pour éviter toute interruption de service.
          </p>
          <div style="text-align:center;margin:0 0 32px;">
            <a href="{{dashboard_url}}" style="background:linear-gradient(135deg,#d4af37,#b8962e);color:#1a1a2e;padding:14px 32px;border-radius:6px;text-decoration:none;font-weight:bold;font-size:15px;display:inline-block;">
              Gérer mon abonnement
            </a>
          </div>
        </td></tr>
        <tr><td style="background:#f8f9fa;padding:20px 40px;text-align:center;border-top:1px solid #e9ecef;">
          <p style="margin:0;color:#999;font-size:12px;">© Will Be Leader — Île Maurice</p>
          <p style="margin:4px 0 0;color:#999;font-size:12px;">Vous recevez cet email car vous avez un abonnement actif.</p>
        </td></tr>
      </table>
    </td></tr>
  </table>
</body>
</html>',
  'Gérer mon abonnement',
  'https://willbeleader.com',
  1,
  '["prenom","package_nom","montant","periode","date_echeance","jours_restants","dashboard_url"]'
);

-- ─── 3. subscription_cb_failed ──────────────────────────────────────────────
INSERT OR IGNORE INTO email_templates (id, name, description, subject, body_html, cta_label, cta_url, is_active, variables)
VALUES (
  'subscription_cb_failed',
  'Échec de paiement abonnement',
  'Email envoyé au membre lorsqu''un prélèvement CB échoue (avec tentatives restantes)',
  'Problème de paiement pour votre abonnement {{package_nom}}',
  '<!DOCTYPE html>
<html lang="fr">
<head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:#f4f6f8;font-family:Arial,sans-serif;">
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#f4f6f8;padding:40px 20px;">
    <tr><td align="center">
      <table width="600" cellpadding="0" cellspacing="0" style="background:#ffffff;border-radius:8px;overflow:hidden;box-shadow:0 2px 8px rgba(0,0,0,0.08);">
        <tr><td style="background:linear-gradient(135deg,#c62828,#b71c1c);padding:32px;text-align:center;">
          <h1 style="color:#ffffff;margin:0;font-size:24px;letter-spacing:1px;">WILL BE LEADER</h1>
          <p style="color:#ffcdd2;margin:8px 0 0;font-size:14px;">Action requise — Paiement échoué</p>
        </td></tr>
        <tr><td style="padding:40px 40px 32px;">
          <h2 style="color:#c62828;font-size:20px;margin:0 0 16px;">⚠ Échec du prélèvement</h2>
          <p style="color:#555;line-height:1.6;margin:0 0 16px;">Bonjour <strong>{{prenom}}</strong>,</p>
          <p style="color:#555;line-height:1.6;margin:0 0 24px;">
            Nous n''avons pas pu prélever le montant de votre abonnement <strong>{{package_nom}}</strong> pour la période <strong>{{periode}}</strong>.
          </p>
          <table width="100%" style="background:#ffebee;border-radius:6px;margin:0 0 24px;border:1px solid #ef9a9a;">
            <tr><td style="padding:20px;">
              <p style="margin:0 0 8px;color:#c62828;font-weight:bold;font-size:16px;">Détails de l''échec</p>
              <p style="margin:0;color:#333;font-size:14px;">Montant : <strong>{{montant}} EUR</strong></p>
              <p style="margin:4px 0 0;color:#333;font-size:14px;">Tentative : <strong>{{tentative}}</strong></p>
              <p style="margin:4px 0 0;color:#333;font-size:14px;">Prochaine tentative : <strong>{{prochaine_tentative}}</strong></p>
            </td></tr>
          </table>
          <p style="color:#555;line-height:1.6;margin:0 0 16px;">
            Pour éviter la suspension de votre abonnement, veuillez vérifier et mettre à jour votre moyen de paiement.
          </p>
          <p style="color:#555;line-height:1.6;margin:0 0 32px;">
            Vous pouvez aussi régler manuellement depuis votre wallet si celui-ci dispose des fonds suffisants.
          </p>
          <div style="text-align:center;margin:0 0 32px;">
            <a href="{{dashboard_url}}" style="background:#c62828;color:#ffffff;padding:14px 32px;border-radius:6px;text-decoration:none;font-weight:bold;font-size:15px;display:inline-block;">
              Mettre à jour mon paiement
            </a>
          </div>
        </td></tr>
        <tr><td style="background:#f8f9fa;padding:20px 40px;text-align:center;border-top:1px solid #e9ecef;">
          <p style="margin:0;color:#999;font-size:12px;">© Will Be Leader — Île Maurice</p>
          <p style="margin:4px 0 0;color:#999;font-size:12px;">En cas de questions, contactez notre support.</p>
        </td></tr>
      </table>
    </td></tr>
  </table>
</body>
</html>',
  'Mettre à jour mon paiement',
  'https://willbeleader.com',
  1,
  '["prenom","package_nom","montant","periode","tentative","prochaine_tentative","dashboard_url"]'
);

-- ─── 4. subscription_suspended ──────────────────────────────────────────────
INSERT OR IGNORE INTO email_templates (id, name, description, subject, body_html, cta_label, cta_url, is_active, variables)
VALUES (
  'subscription_suspended',
  'Abonnement suspendu',
  'Email envoyé au membre lorsque son abonnement est suspendu après épuisement des tentatives',
  'Votre abonnement {{package_nom}} a été suspendu',
  '<!DOCTYPE html>
<html lang="fr">
<head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:#f4f6f8;font-family:Arial,sans-serif;">
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#f4f6f8;padding:40px 20px;">
    <tr><td align="center">
      <table width="600" cellpadding="0" cellspacing="0" style="background:#ffffff;border-radius:8px;overflow:hidden;box-shadow:0 2px 8px rgba(0,0,0,0.08);">
        <tr><td style="background:linear-gradient(135deg,#37474f,#263238);padding:32px;text-align:center;">
          <h1 style="color:#d4af37;margin:0;font-size:24px;letter-spacing:1px;">WILL BE LEADER</h1>
          <p style="color:#90a4ae;margin:8px 0 0;font-size:14px;">Abonnement suspendu</p>
        </td></tr>
        <tr><td style="padding:40px 40px 32px;">
          <h2 style="color:#37474f;font-size:20px;margin:0 0 16px;">Votre abonnement est suspendu</h2>
          <p style="color:#555;line-height:1.6;margin:0 0 16px;">Bonjour <strong>{{prenom}}</strong>,</p>
          <p style="color:#555;line-height:1.6;margin:0 0 24px;">
            Suite à plusieurs tentatives de prélèvement infructueuses, votre abonnement <strong>{{package_nom}}</strong> a été suspendu le <strong>{{date_suspension}}</strong>.
          </p>
          <table width="100%" style="background:#eceff1;border-radius:6px;margin:0 0 24px;border:1px solid #cfd8dc;">
            <tr><td style="padding:20px;">
              <p style="margin:0 0 8px;color:#37474f;font-weight:bold;font-size:16px;">Statut de votre compte</p>
              <p style="margin:0;color:#333;font-size:14px;">Abonnement : <strong>{{package_nom}}</strong></p>
              <p style="margin:4px 0 0;color:#333;font-size:14px;">Montant impayé : <strong>{{montant}} EUR</strong></p>
              <p style="margin:4px 0 0;color:#c62828;font-size:14px;font-weight:bold;">Accès membre : Suspendu</p>
            </td></tr>
          </table>
          <p style="color:#555;line-height:1.6;margin:0 0 16px;">
            Pour réactiver votre accès, veuillez contacter notre équipe ou régler le montant dû depuis votre espace membre.
          </p>
          <div style="text-align:center;margin:0 0 32px;">
            <a href="{{dashboard_url}}" style="background:linear-gradient(135deg,#d4af37,#b8962e);color:#1a1a2e;padding:14px 32px;border-radius:6px;text-decoration:none;font-weight:bold;font-size:15px;display:inline-block;">
              Réactiver mon abonnement
            </a>
          </div>
        </td></tr>
        <tr><td style="background:#f8f9fa;padding:20px 40px;text-align:center;border-top:1px solid #e9ecef;">
          <p style="margin:0;color:#999;font-size:12px;">© Will Be Leader — Île Maurice</p>
          <p style="margin:4px 0 0;color:#999;font-size:12px;">Contactez notre support pour toute question.</p>
        </td></tr>
      </table>
    </td></tr>
  </table>
</body>
</html>',
  'Réactiver mon abonnement',
  'https://willbeleader.com',
  1,
  '["prenom","package_nom","montant","date_suspension","dashboard_url"]'
);
