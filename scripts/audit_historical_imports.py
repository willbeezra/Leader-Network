#!/usr/bin/env python3
"""Read-only audit: diagnose imports without inferring a payment from a pack.

python3 scripts/audit_historical_imports.py PRIVATE_DATABASE.sqlite --output report.json
The exported database stays local. No network, generated SQL, or production writes.
"""
import argparse
from collections import Counter, defaultdict
import json
from pathlib import Path
import sqlite3
import uuid


def import_origin(license_id, username, member_id):
    if license_id == 'legacy-rebuild-license-' + member_id:
        return 'package_rebuild'
    # The original generator used the sequential plan index, never a payment ID.
    for index in range(100):
        if license_id == str(uuid.uuid5(uuid.NAMESPACE_DNS, f'license:{username}:{index}')):
            return 'package_import'
    return None


def audit(db):
    members={r['id']:dict(r) for r in db.execute('SELECT id,unique_id,license_active,license_expires_at,left_bv_total,right_bv_total FROM members')}
    findings=[]
    for row in db.execute('SELECT id,member_id,payment_method,price_usd,status,created_at,updated_at FROM finstrategia_licenses'):
        m=members[row['member_id']]
        origin=import_origin(row['id'],m['unique_id'],m['id'])
        if origin and row['payment_method']=='import':
            findings.append({'member':m['unique_id'],'license_id':row['id'],'origin':origin,
                'amount':row['price_usd'],'license_status':row['status'],'member_license_active':m['license_active'],
                'member_expiry':m['license_expires_at'],
                # Rebuild rows use the pack date as created_at and execution
                # time as updated_at; that difference is not a later edit.
                'subsequently_modified':row['updated_at']!=row['created_at'] if origin=='package_import' else None,
                'required_evidence':'Original license fee payment/renewal, not package purchase'})
    sums=defaultdict(float)
    for row in db.execute("SELECT member_id,SUM(bv_amount) AS bv FROM bv_logs WHERE bv_type='propagated' GROUP BY member_id"):
        sums[row['member_id']]=row['bv']
    bv=[]
    for mid,m in members.items():
        total=m['left_bv_total']+m['right_bv_total']
        if abs(total-sums[mid])>0.001:
            bv.append({'member':m['unique_id'],'stored_total':total,'recorded_propagated_total':sums[mid],
                       'action':'Needs historical sides and original event evidence; do not overwrite counters from current tree'})
    return {'read_only':True,'members':len(members),'import_origins':dict(Counter(x['origin'] for x in findings)),
            'license_findings':findings,'bv_review_candidates':bv,
            'warning':'A difference is not proof of the correct amount or placement. No automatic repair is performed.'}


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('database',type=Path)
    parser.add_argument('--output',type=Path,required=True)
    args=parser.parse_args()
    database=args.database.resolve(strict=True)
    if args.output.resolve()==database:parser.error('Output cannot overwrite the database')
    with sqlite3.connect(database.as_uri()+'?mode=ro',uri=True) as db:
        db.row_factory=sqlite3.Row
        db.execute('PRAGMA query_only=ON')
        report=audit(db)
    args.output.write_text(json.dumps(report,ensure_ascii=False,indent=2))
    print(json.dumps({k:report[k] for k in ['read_only','members','import_origins']},ensure_ascii=False))


if __name__=='__main__':main()
