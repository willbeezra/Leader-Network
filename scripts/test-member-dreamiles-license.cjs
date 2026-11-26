// Isolated frontend regression test: no credentials, production data or network.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const vm = require('node:vm')

const source = fs.readFileSync('public/static/member-app.js', 'utf8')
const memberRoutes = fs.readFileSync('src/routes/members.ts', 'utf8')
const authRoutes = fs.readFileSync('src/routes/auth.ts', 'utf8')
const start = source.indexOf('function dreamilesWizardTarget(')
const end = source.indexOf('\nasync function renderLicenseWithDreamiles(', start)
assert.ok(start >= 0 && end > start, 'DreamMiles payment-modal helpers must exist')

const context = { Number, String }
vm.createContext(context)
vm.runInContext(`${source.slice(start, end)}
this.dreamilesWizardTarget=dreamilesWizardTarget;
this.dreamilesWizardOffer=dreamilesWizardOffer;
this.dreamilesWizardPaymentButton=dreamilesWizardPaymentButton;`, context)

const store = {
  wallet: { balance: 1200.25 },
  offers: [
    {
      id: 'dm-offer:license:finstrategia',
      target_type: 'license',
      target_id: 'finstrategia',
      title: 'Licence Finstrategia',
      rate_per_usd: 10,
      cost: 990,
    },
    {
      id: 'dm-offer:package:pkg-start',
      target_type: 'package',
      target_id: 'pkg-start',
      title: 'START',
      rate_per_usd: 1.5,
      cost: 73.5,
    },
  ],
}

const licenseHtml = context.dreamilesWizardPaymentButton(store, { licenseOnly: true })
assert.match(licenseHtml, /id="dreamiles-payment-option"/)
assert.match(licenseHtml, /wizardSelectDreamiles\(\)/)
assert.match(licenseHtml, /990,00 DM/)
assert.match(licenseHtml, /1[\s\u202f]200,25 DM/)
assert.match(licenseHtml, /1 USD = 10 DM/)
assert.match(licenseHtml, /Immédiat/)

const packageHtml = context.dreamilesWizardPaymentButton(store, {
  pkgId: 'pkg-start',
  isUpgrade: false,
  addLicense: false,
})
assert.match(packageHtml, /73,50 DM/)
assert.match(packageHtml, /1 USD = 1,5 DM/)
assert.match(packageHtml, /wizardSelectDreamiles\(\)/)

const insufficientHtml = context.dreamilesWizardPaymentButton(
  { ...store, wallet: { balance: 10 } },
  { licenseOnly: true },
)
assert.match(insufficientHtml, /Solde insuffisant/)
assert.match(insufficientHtml, /980,00 DM/)
assert.doesNotMatch(insufficientHtml, /wizardSelectDreamiles\(\)/)

assert.equal(
  context.dreamilesWizardPaymentButton(
    { wallet: { balance: 9999 }, offers: [] },
    { licenseOnly: true },
  ),
  '',
  'disabled or absent offer must disappear from payment methods',
)
assert.equal(
  context.dreamilesWizardPaymentButton(store, {
    pkgId: 'pkg-start',
    isUpgrade: true,
    addLicense: false,
  }),
  '',
  'package offer cannot be misused for an upgrade',
)
assert.equal(
  context.dreamilesWizardPaymentButton(store, {
    pkgId: 'pkg-start',
    isUpgrade: false,
    addLicense: true,
  }),
  '',
  'package-only offer cannot pay a package-plus-license bundle',
)
assert.equal(
  context.dreamilesWizardPaymentButton(store, {
    pkgId: 'other-package',
    isUpgrade: false,
    addLicense: false,
  }),
  '',
  'an offer must match the exact sold product',
)

assert.match(source, /api\('POST','\/members\/dreamiles\/store\/purchase'/)
assert.match(source, /idempotency_key:key/)
assert.match(source, /sessionStorage\.getItem\(storageKey\)/)
assert.match(source, /new_balance/)
assert.match(source, /_dmStore=await api\("GET","\/members\/dreamiles\/store"\)/)
assert.match(
  source,
  /else if \(_wizardData\.licenseOnly\) \{\s*const licenseId = _wizardData\.licenseId \|\| orderId;\s*await api\("POST", "\/members\/license\/"\.concat\(licenseId, "\/proof"\)/,
  'manual V2 license proof must use the license endpoint, never the package endpoint',
)

assert.match(memberRoutes, /c\.set\('isImpersonating' as any, !!\(payload as any\)\.impersonated_by\)/)
assert.match(memberRoutes, /Action interdite en mode impersonation/)
assert.match(memberRoutes, /Changement de mot de passe interdit en mode impersonation/)
assert.match(memberRoutes, /members\.post\('\/me\/password-notice\/ack'/)
assert.doesNotMatch(authRoutes, /legacy_password_notice_displayed_at=datetime\('now'\)/)
assert.match(source, /api\('POST', '\/members\/me\/password-notice\/ack'\)/)
assert.doesNotMatch(source, /result\.show_password_notice/)

console.log('Member DreamMiles payment-modal and password-notice security regression: PASS')
