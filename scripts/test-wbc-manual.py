"""End-to-end local-only WBC tests. Requires isolated Wrangler preview on port 3000
with fixture members wbc-case-<price>, wbc-test-admin and JWT_SECRET=wbc-test-secret.
No real payment is initiated; a synthetic screenshot is uploaded to local R2.
"""
import base64
import hashlib
import hmac
import json
import sqlite3
import time
import urllib.error
import urllib.request
from datetime import datetime
from pathlib import Path

BASE = 'http://127.0.0.1:3000/api'
CASES = [(1000, 'start', 200), (1500, 'start', 300), (2000, 'access', 400),
         (2500, 'essentiel', 500), (3000, 'essentiel', 600),
         (3500, 'prestige', 700), (4000, 'prestige', 800),
         (4500, 'infinity', 900), (5000, 'infinity', 1000)]
# Small local-only fake screenshot; the server validates MIME, size and ownership.
PNG = base64.b64decode('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/JHsAAAAASUVORK5CYII=')


def token(sub, role):
    enc = lambda data: base64.urlsafe_b64encode(json.dumps(data, separators=(',', ':')).encode()).decode().rstrip('=')
    header = enc({'alg': 'HS256', 'typ': 'JWT'})
    payload = enc({'sub': sub, 'role': role, 'email': f'{sub}@test.invalid',
                   'iat': int(time.time()), 'exp': int(time.time()) + 600})
    sig = base64.urlsafe_b64encode(hmac.new(b'wbc-test-secret', f'{header}.{payload}'.encode(), hashlib.sha256).digest()).decode().rstrip('=')
    return f'{header}.{payload}.{sig}'


def request(path, jwt, method='GET', data=None, multipart=False):
    headers = {'Authorization': 'Bearer ' + jwt}
    if multipart:
        boundary = 'wbc-test-boundary'
        payload = (f'--{boundary}\r\nContent-Disposition: form-data; name="file"; filename="capture.png"\r\n'
                   'Content-Type: image/png\r\n\r\n').encode() + PNG + f'\r\n--{boundary}--\r\n'.encode()
        headers['Content-Type'] = f'multipart/form-data; boundary={boundary}'
    elif data is not None:
        payload = json.dumps(data).encode()
        headers['Content-Type'] = 'application/json'
    else:
        payload = None
    req = urllib.request.Request(BASE + path, data=payload, method=method, headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=30) as response:
            return response.status, json.load(response)
    except urllib.error.HTTPError as error:
        return error.code, json.loads(error.read().decode())


def check(condition, message):
    if not condition:
        raise AssertionError(message)


admin = token('wbc-test-admin', 'admin')
for price, tier, bv in CASES:
    member = token(f'wbc-case-{price}', 'member')
    pkg_id = f'pkg-wbc-{price}'
    status, catalog = request('/members/packages', member)
    pkg = next(p for p in catalog['packages'] if p['id'] == pkg_id)
    check(status == 200 and pkg['currency'] == 'EUR' and pkg['price_eur'] == price and pkg['bv_value'] == bv,
          f'{price}: wrong price/currency/BV')
    check(pkg['payment_mode'] == 'one_time' and pkg['price_monthly'] == 0 and pkg['bv_per_payment'] == 0,
          f'{price}: unexpected renewal')
    status, order = request('/members/packages/order', member, 'POST', {'package_id': pkg_id,
                            'payment_method': 'manual', 'product_type': 'package', 'add_license': False})
    check(status == 200 and order['total_amount'] == price and order['admin_fee'] == 0 and order['currency'] == 'EUR',
          f'{price}: invalid checkout: {status} {order}')
    order_id = order['order_id']
    status, denied = request('/admin/activations/validate-order/' + order_id, admin, 'POST', {})
    check(status == 409, f'{price}: admin accepted without capture')
    status, denied = request('/psp/initiate', member, 'POST', {'order_id': order_id,
                               'payment_method_id': 'test-stripe', 'amount': price, 'currency': 'EUR'})
    check(status == 400, f'{price}: PSP path accepted')
    status, denied = request('/payment/wallet/pay-order', member, 'POST', {'order_id': order_id})
    check(status == 400, f'{price}: wallet USD accepted')
    status, denied = request('/members/packages/submit-proof', member, 'POST',
                             {'order_id': order_id, 'proof_url': 'https://example.invalid/fake.png'})
    check(status == 400, f'{price}: arbitrary proof URL accepted')
    status, sent = request(f'/members/packages/order/{order_id}/capture', member, 'POST', multipart=True)
    check(status == 200 and sent['status'] == 'proof_submitted', f'{price}: capture failure {status} {sent}')
    status, access = request('/members/services', member)
    check(status == 200 and access['leader_entitlements'] is None, f'{price}: access granted before review')
    status, proof = request('/admin/activations/order-proof/' + order_id, admin)
    check(status == 200 and proof['proof_url'].startswith('data:image/png;base64,'), f'{price}: admin cannot see capture')
    status, accepted = request('/admin/activations/validate-order/' + order_id, admin, 'POST', {})
    check(status == 200 and accepted['success'], f'{price}: manual acceptance failed {status} {accepted}')
    status, access = request('/members/services', member)
    check(status == 200 and access['leader_entitlements']['tier'] == tier, f'{price}: wrong tier')
    names = {s['slug'] for s in access['services'] if s['is_accessible']}
    check({'campus', 'ezra', 'stars', 'luxia', 'finstrategia'} <= names, f'{price}: missing basic rights')
    check(('entreprendre' in names) == (tier == 'infinity'), f'{price}: Entreprendre scope wrong')
    status, orders = request('/members/packages', member)
    record = next(o for o in orders['myOrders'] if o['id'] == order_id)
    check(record['activated_at'] and record['package_expires_at'], f'{price}: dates missing')
    start = datetime.fromisoformat(record['activated_at'].replace('Z', '+00:00'))
    end = datetime.fromisoformat(record['package_expires_at'].replace('Z', '+00:00'))
    check((end.year - start.year) == 3 and end.month == start.month and end.day == start.day and
          end.hour == start.hour and end.minute == start.minute and end.second == start.second,
          f'{price}: 36-month timestamp wrong')
    status, again = request('/admin/activations/validate-order/' + order_id, admin, 'POST', {})
    check(status == 200 and again['success'], f'{price}: retry failed')
    print(f'PASS {price} EUR / {tier} / {bv} BV — capture, human validation, rights, 36 months, retry')

# Inspect the real D1 trigger ledger after HTTP activations, not only API responses.
import glob
paths = [p for p in glob.glob('.wrangler/wbc-manual-test/v3/d1/miniflare-D1DatabaseObject/*.sqlite')
         if not p.endswith('metadata.sqlite')]
check(len(paths) == 1, 'isolated local D1 database missing')
db = sqlite3.connect(paths[0])
db.row_factory = sqlite3.Row
root = db.execute("SELECT id FROM members WHERE unique_id='ROOT'").fetchone()['id']
for price, tier, bv in CASES:
    buyer = f'wbc-case-{price}'
    order = db.execute('SELECT * FROM package_orders WHERE member_id=? AND package_id=?',
                       (buyer, f'pkg-wbc-{price}')).fetchone()
    check(order['status'] == 'validated' and order['activation_done'] == 1 and
          order['amount_usd'] == 0 and order['amount_eur'] == price and
          order['admin_fee_amount'] == 0 and order['payment_method'] == 'manual',
          f'{price}: incorrect persisted order')
    events = db.execute('SELECT * FROM bv_events WHERE package_order_id=?', (order['id'],)).fetchall()
    check(len(events) == 1 and events[0]['id'] == 'purchase-' + order['id'] and
          events[0]['bv_amount'] == bv and events[0]['renewal_id'] is None,
          f'{price}: duplicated or wrong BV event')
    credited = db.execute('SELECT ancestor_id,side,bv_amount FROM bv_attributions WHERE event_id=?',
                          (events[0]['id'],)).fetchall()
    check(len(credited) == 2 and {r['ancestor_id'] for r in credited} == {root, 'wbc-test-parent'} and
          next(r['side'] for r in credited if r['ancestor_id'] == 'wbc-test-parent') ==
          ('L' if price % 1000 == 0 else 'R') and all(r['bv_amount'] == bv for r in credited),
          f'{price}: wrong upline or binary leg')
    own = db.execute('SELECT personal_bv_total,personal_bv_monthly,left_bv_total,right_bv_total FROM members WHERE id=?',
                     (buyer,)).fetchone()
    check(tuple(own) == (0, 0, 0, 0), f'{price}: BV credited to buyer')
    check(db.execute('SELECT COUNT(*) FROM subscription_renewals WHERE package_order_id=?',
                     (order['id'],)).fetchone()[0] == 0, f'{price}: monthly renewal created')
    coverage = db.execute('''SELECT * FROM wbc_leader_subscription_coverage
        WHERE source_order_id=?''', (order['id'],)).fetchone()
    check(coverage is not None and coverage['leader_package_id'] == f'pkg-leader-{tier}-v2' and
          coverage['member_id'] == buyer and coverage['funded_amount_eur_cents'] == price * 100 and
          coverage['covered_months'] == 36 and coverage['starts_at'] == order['activated_at'] and
          coverage['ends_at'] == order['package_expires_at'],
          f'{price}: missing or invalid prepaid LEADER coverage')
    commission = db.execute('''SELECT amount FROM commissions WHERE reference_order_id=?
        AND type='valorisation_recommandation' ''', (order['id'],)).fetchall()
    check(len(commission) == 1 and commission[0]['amount'] == price * 0.10,
          f'{price}: direct commission USD not based on owner-approved number')
    print(f'PASS persisted {price} EUR: one BV event, correct legs, buyer zero, prepaid LEADER coverage, USD commission')
db.close()
print('PASS nine local HTTP manual flows, prepaid LEADER coverages and D1 ledgers; no payment was made')
