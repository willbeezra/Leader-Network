"""Nine-case database preflight against a private, migrated production snapshot.
Never point this test at production. All synthetic rows are rolled back.
"""
import json
import sqlite3
import sys
from datetime import datetime, timezone

DB = sys.argv[1] if len(sys.argv) > 1 else '.wrangler/wbc_preflight.sqlite3'
assert DB.startswith('.wrangler/') and DB.endswith('.sqlite3'), 'Local snapshot required'
c = sqlite3.connect(DB)
c.row_factory = sqlite3.Row
cases = [
    (1000, 'start', 200), (1500, 'start', 300),
    (2000, 'access', 400), (2500, 'essentiel', 500),
    (3000, 'essentiel', 600), (3500, 'prestige', 700),
    (4000, 'prestige', 800), (4500, 'infinity', 900),
    (5000, 'infinity', 1000),
]
root = c.execute("SELECT * FROM members WHERE unique_id='ROOT' LIMIT 1").fetchone()
assert root is not None

def member(id_, parent, side, licensed=1):
    c.execute('''INSERT INTO members
        (id,unique_id,email,password_hash,first_name,last_name,license_active,
         binary_parent_id,binary_position)
        VALUES (?,?,?,?,?,?,?,?,?)''',
        (id_, id_.upper(), id_+'@test.invalid', 'test-only', 'Test', id_, licensed, parent, side))

try:
    c.execute('BEGIN')
    member('wbc-test-top',root['id'],'L')
    member('wbc-test-middle','wbc-test-top','R')
    baseline = {i: (c.execute('SELECT left_bv_total,right_bv_total FROM members WHERE id=?',(i,)).fetchone())
                for i in (root['id'],'wbc-test-top','wbc-test-middle')}
    # Validate the real copied matrix and every fixed commercial term individually.
    for price, tier, bv in cases:
        pkg = c.execute('SELECT * FROM packages WHERE id=?',(f'pkg-wbc-{price}',)).fetchone()
        assert pkg is not None and pkg['price_eur']==price and pkg['price_usd']==0
        assert pkg['currency']=='EUR' and pkg['bv_value']==bv
        assert pkg['payment_mode']=='one_time' and pkg['pricing_type']=='one_time'
        assert pkg['price_monthly']==0 and pkg['bv_per_payment']==0
        assert pkg['duration_value']==36 and pkg['duration_unit']=='months'
        assert pkg['includes_license']==0 and pkg['category_id']=='cat-will-be-coaching'
        assert 'CPF' not in pkg['name'].upper() and 'CPF' not in pkg['features'].upper()
        entitlements = json.loads(pkg['leader_entitlements'])
        assert entitlements['tier']==tier
        features = json.loads(pkg['features'])
        assert any('Campus' in f for f in features) or tier != 'start'
        std = f'pkg-leader-{tier}-v2'
        source_services = set(c.execute('''SELECT service_id FROM package_service_access
            WHERE package_id=? AND is_enabled=1''',(std,)).fetchall())
        target_services = set(c.execute('''SELECT service_id FROM package_service_access
            WHERE package_id=? AND is_enabled=1''',(pkg['id'],)).fetchall())
        extra = set()
        if tier == 'infinity':
            extra.add(c.execute("SELECT id FROM services WHERE slug='entreprendre'").fetchone()['id'])
        assert {r['service_id'] for r in target_services} == {r['service_id'] for r in source_services} | extra
        buyer = f'wbc-test-buyer-{price}'
        side = 'L' if price % 1000 == 0 else 'R'
        member(buyer,'wbc-test-middle',side,0)
        order = f'wbc-test-order-{price}'
        started = '2026-10-11T12:30:00.000Z'
        expires = '2029-10-11T12:30:00.000Z'
        c.execute('''INSERT INTO package_orders
            (id,member_id,package_id,price_usd,amount_usd,amount_eur,currency,bv_value,
             admin_fee_amount,status,activation_done,activated_at,package_expires_at,payment_method)
            VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)''',
            (order,buyer,pkg['id'],0,0,price,'EUR',bv,0,'validated',1,started,expires,'stripe'))
        assert c.execute("SELECT datetime(package_expires_at)>datetime(activated_at) FROM package_orders WHERE id=?",(order,)).fetchone()[0]==1
        rights = '''SELECT COUNT(*) FROM package_orders po JOIN package_service_access psa
            ON psa.package_id=po.package_id WHERE po.id=? AND po.status='validated'
            AND po.activation_done=1 AND datetime(po.activated_at)<=datetime('now')
            AND datetime(po.package_expires_at)>datetime('now') AND psa.is_enabled=1'''
        assert c.execute(rights,(order,)).fetchone()[0]==len(target_services)
        c.execute("UPDATE package_orders SET package_expires_at='2020-01-01T00:00:00.000Z' WHERE id=?",(order,))
        assert c.execute(rights,(order,)).fetchone()[0]==0, 'expired rights still accessible'
        c.execute('UPDATE package_orders SET package_expires_at=? WHERE id=?',(expires,order))
        event=f'purchase-{order}'
        period=datetime.now(timezone.utc).strftime('%Y-%m')
        c.execute('''INSERT OR IGNORE INTO bv_events
            (id,member_id,package_order_id,bv_amount,period) VALUES (?,?,?,?,?)''',
            (event,buyer,order,bv,period))
        assert c.execute('SELECT COUNT(*) FROM bv_events WHERE package_order_id=?',(order,)).fetchone()[0]==1
        before=c.execute('SELECT left_bv_total,right_bv_total FROM members WHERE id=?',(buyer,)).fetchone()
        for ancestor, direction in [('wbc-test-middle',side),('wbc-test-top','R'),(root['id'],'L')]:
            c.execute('''INSERT OR IGNORE INTO bv_attributions
                (event_id,ancestor_id,side,bv_amount,period) VALUES (?,?,?,?,?)''',
                (event,ancestor,direction,bv,period))
            c.execute('''INSERT OR IGNORE INTO bv_attributions
                (event_id,ancestor_id,side,bv_amount,period) VALUES (?,?,?,?,?)''',
                (event,ancestor,direction,bv,period))
        after=c.execute('SELECT left_bv_total,right_bv_total FROM members WHERE id=?',(buyer,)).fetchone()
        assert tuple(after)==tuple(before), 'buyer received personal BV'
        assert c.execute('SELECT COUNT(*) FROM bv_attributions WHERE event_id=?',(event,)).fetchone()[0]==3
        assert c.execute('SELECT COUNT(*) FROM bv_logs WHERE package_order_id=? AND member_id=?',(order,buyer)).fetchone()[0]==0
        assert c.execute('SELECT COUNT(*) FROM subscription_renewals WHERE package_order_id=?',(order,)).fetchone()[0]==0
        middle=c.execute('SELECT left_bv_total,right_bv_total FROM members WHERE id=?',('wbc-test-middle',)).fetchone()
        expected=sum(x[2] for x in cases if (x[0] % 1000 == 0) == (side == 'L') and x[0]<=price)
        assert middle['left_bv_total' if side=='L' else 'right_bv_total']==expected
        print(f'PASS {price} EUR → {tier.upper()}, {bv} BV, 36 months, rights, legs, no monthly, idempotent')
    assert c.execute('''SELECT is_enabled FROM package_service_access
        WHERE package_id='pkg-leader-infinity-v2'
          AND service_id=(SELECT id FROM services WHERE slug='entreprendre')''').fetchone()['is_enabled']==0
    for ancestor, side in [('wbc-test-top','R'),(root['id'],'L')]:
        total=sum(v[2] for v in cases)
        row=c.execute('SELECT left_bv_total,right_bv_total FROM members WHERE id=?',(ancestor,)).fetchone()
        key='left_bv_total' if side=='L' else 'right_bv_total'
        assert row[key]-baseline[ancestor][key]==total
    print('PASS nine unique events, three ancestor attributions each, standard Infinity unchanged')
finally:
    c.rollback()
    c.close()
