const assert = require('node:assert/strict');
const fs = require('node:fs');
const Module = require('node:module');
const esbuild = require('esbuild');
const initSqlJs = require('sql.js');

async function main() {
  const SQL = await initSqlJs();

  // Migration 0134 changes only the lifetime/monthly BV thresholds. All direct,
  // package, commission, cap and bonus-related rank fields must remain identical.
  const thresholdDb = new SQL.Database();
  thresholdDb.run(`CREATE TABLE rank_config(
    rank_name TEXT PRIMARY KEY,min_bv_leg REAL,min_monthly_bv_leg REAL,
    min_directs INTEGER,min_monthly_directs INTEGER,min_monthly_package_value REAL,
    monthly_floor_ranks INTEGER,monthly_prime REAL,monthly_cap REAL,required_package_type TEXT
  )`);
  const oldThresholds = [
    ['Administrator',400,300],['Manager',2000,1500],['Captain',6000,4000],
    ['Leader',12500,8000],['Mentor',35000,25000],['Superviseur',80000,50000],
    ['Executive',170000,100000],['President',350000,200000],
    ['Director',700000,500000],['Boss',1400000,1000000],['Visionary',2800000,2000000],
  ];
  for (const [name,oldBv] of oldThresholds) thresholdDb.run(
    `INSERT INTO rank_config VALUES (?,?,?,?,?,?,?,?,?,?)`,
    [name,oldBv,oldBv,7,9,1499,2,777,999,'unchanged-package']
  );
  const beforeNonBv = thresholdDb.exec(`SELECT rank_name,min_directs,min_monthly_directs,
    min_monthly_package_value,monthly_floor_ranks,monthly_prime,monthly_cap,required_package_type
    FROM rank_config ORDER BY rank_name`)[0].values;
  thresholdDb.run(fs.readFileSync('migrations/0134_rank_bv_thresholds.sql','utf8'));
  for (const [name,,target] of oldThresholds) {
    const row = thresholdDb.exec(`SELECT min_bv_leg,min_monthly_bv_leg FROM rank_config WHERE rank_name='${name}'`)[0].values[0];
    assert.deepEqual(row,[target,target],`${name} BV thresholds`);
  }
  assert.deepEqual(thresholdDb.exec(`SELECT rank_name,min_directs,min_monthly_directs,
    min_monthly_package_value,monthly_floor_ranks,monthly_prime,monthly_cap,required_package_type
    FROM rank_config ORDER BY rank_name`)[0].values,beforeNonBv,'non-BV rank configuration changed');
  assert.deepEqual(thresholdDb.exec(`SELECT rank_count,invalid_current_values FROM rank_bv_threshold_guard_0134`)[0].values,[[11,0]]);
  assert.equal(thresholdDb.exec(`SELECT COUNT(*) FROM rank_bv_threshold_changes_0134`)[0].values[0][0],11);
  assert.throws(()=>thresholdDb.run(`UPDATE rank_bv_threshold_changes_0134 SET new_lifetime_bv=1`),/immutable/);
  thresholdDb.close();

  const raw = new SQL.Database();
  raw.run(`CREATE TABLE rank_config(rank_name TEXT,rank_order INTEGER,min_monthly_bv_leg REAL,monthly_floor_ranks INTEGER,monthly_prime REAL,monthly_cap REAL);
    CREATE TABLE members(id TEXT PRIMARY KEY,binary_parent_id TEXT,binary_position TEXT);
    CREATE TABLE bv_attributions(event_id TEXT,ancestor_id TEXT,side TEXT,bv_amount REAL,period TEXT,reversed_at TEXT);
    CREATE TABLE bv_logs(id TEXT,member_id TEXT,source_member_id TEXT,bv_amount REAL,bv_type TEXT,period TEXT);
    CREATE TABLE commissions(id TEXT PRIMARY KEY,member_id TEXT,period TEXT,type TEXT,status TEXT,rank_at_time TEXT,description TEXT,amount REAL);
    CREATE TABLE system_config(key TEXT PRIMARY KEY,value TEXT,updated_at TEXT);
    CREATE TABLE compensation_config(key TEXT,value TEXT);
    CREATE TABLE monthly_validations(member_id TEXT,period TEXT,UNIQUE(member_id,period));
    CREATE TABLE leadership_monthly_awards(member_id TEXT,period TEXT,rank_name TEXT,commission_id TEXT,PRIMARY KEY(member_id,period));
    INSERT INTO compensation_config VALUES ('leadership_monthly_enabled','true');`);
  const ranks = [['Administrator',400],['Manager',2000],['Captain',6000],['Leader',12500],['Mentor',35000]];
  for (const [i,[name,bv]] of ranks.entries()) raw.run('INSERT INTO rank_config VALUES (?,?,?,?,?,?)',[name,i+1,bv,2,100*(i+1),100*(i+1)]);
  raw.run("INSERT INTO members VALUES ('root',NULL,NULL),('a','root','L'),('b','root','R')");
  const makeDb = database => ({
    prepare(query) {
      let args=[];
      return {
        get query(){return query},get args(){return args},
        bind(...values){args=values;return this},
        async first(){const stmt=database.prepare(query);try {stmt.bind(args);return stmt.step()?stmt.getAsObject():null} finally{stmt.free()}},
        async all(){const stmt=database.prepare(query),results=[];try{stmt.bind(args);while(stmt.step())results.push(stmt.getAsObject());return {results}}finally{stmt.free()}},
        async run(){database.run(query,args);return {meta:{changes:database.getRowsModified()}}}
      };
    },
    async batch(statements) {
      database.run('BEGIN');
      try {for (const statement of statements) database.run(statement.query,statement.args);database.run('COMMIT')}
      catch(error){database.run('ROLLBACK');throw error}
    }
  });
  raw.run(fs.readFileSync('migrations/0118_leadership_immediate_awards.sql','utf8'));
  raw.run('PRAGMA foreign_keys=ON');
  assert.equal(raw.exec('PRAGMA foreign_keys')[0].values[0][0],1,'financial tests enforce D1 foreign keys');
  assert.throws(()=>raw.run("INSERT INTO leadership_immediate_awards(member_id,period,rank_name,commission_id,target_amount,delta_amount) VALUES ('root','2026-10','Administrator','missing-commission',50,50)"),/FOREIGN KEY constraint failed/,
    'the previous claim-before-commission order must fail under real FK enforcement');
  raw.run("INSERT INTO leadership_immediate_awards(member_id,period,rank_name,target_amount,delta_amount) VALUES ('root','2026-10','Manager',150,150)");
  raw.run("INSERT OR IGNORE INTO leadership_immediate_awards(member_id,period,rank_name,target_amount,delta_amount) VALUES ('root','2026-10','Manager',150,150)");
  assert.equal(raw.exec("SELECT COUNT(*) FROM leadership_immediate_awards WHERE member_id='root'")[0].values[0][0],1,'immediate award has one durable claim per member, month and rank');
  assert.equal(raw.exec("SELECT status FROM leadership_immediate_awards WHERE member_id='root'")[0].values[0][0],'processing','interrupted claim fails closed');
  raw.run("DELETE FROM leadership_immediate_awards WHERE member_id='root'");
  const db = makeDb(raw);
  const code = esbuild.buildSync({entryPoints:['src/lib/mlm.ts'],bundle:true,platform:'node',format:'cjs',write:false}).outputFiles[0].text;
  const mod = new Module('mlm-test',module);mod.filename='mlm-test.cjs';mod.paths=module.paths;mod._compile(code,mod.filename);
  const {getPeriodLegBV,checkMonthlyQualification,processMonthlyCommissions,upgradePrimeLeadership,firstDueDayIndexForAward,planLeadershipTopUp,planRayonnementTopUp,selectLeadershipReleaseEntries,calculateRecommendationAmount,processRecommendationValo} = mod.exports;
  assert.equal(calculateRecommendationAmount(800,10,149.90),80,'VR below the cap stays unchanged');
  assert.equal(calculateRecommendationAmount(1499,10,149.90),149.90,'VR exactly at the cap stays unchanged');
  assert.equal(calculateRecommendationAmount(2000,10,149.90),149.90,'VR above the cap is limited per order');
  assert.equal(calculateRecommendationAmount(5000,10,149.90),149.90,'500 USD theoretical VR is limited to 149.90 USD');
  assert.equal(calculateRecommendationAmount(2000,5,149.90),100,'package-specific percentage is retained');
  assert.equal(calculateRecommendationAmount(5000,10,0),500,'zero disables the cap');
  assert.equal(calculateRecommendationAmount(2000,10,149.90)+calculateRecommendationAmount(2000,10,149.90),299.80,'two orders have independent caps');
  assert.throws(()=>calculateRecommendationAmount(5000,10,-1),/invalides/);
  const vrMigrationDb = new SQL.Database();
  vrMigrationDb.run('CREATE TABLE compensation_config (id TEXT PRIMARY KEY, key TEXT UNIQUE, value TEXT, description TEXT)');
  const vrMigration = fs.readFileSync('migrations/0119_recommendation_per_commission_cap.sql','utf8');
  vrMigrationDb.run(vrMigration);
  assert.equal(vrMigrationDb.exec("SELECT value FROM compensation_config WHERE key='recommendation_cap_usd'")[0].values[0][0],'149.90');
  vrMigrationDb.run("UPDATE compensation_config SET value='100.00' WHERE key='recommendation_cap_usd'");
  vrMigrationDb.run(vrMigration);
  assert.equal(vrMigrationDb.exec("SELECT value FROM compensation_config WHERE key='recommendation_cap_usd'")[0].values[0][0],'100.00','migration must not overwrite an admin setting');
  vrMigrationDb.close();
  // Exercise the real referral path against an isolated in-memory D1-compatible DB.
  const vrRaw = new SQL.Database();
  vrRaw.run(`CREATE TABLE members(id TEXT PRIMARY KEY,sponsor_id TEXT,license_active INTEGER,member_status TEXT);
    CREATE TABLE compensation_config(key TEXT PRIMARY KEY,value TEXT);
    CREATE TABLE bonus_config(key TEXT PRIMARY KEY,value TEXT);
    CREATE TABLE commissions(id TEXT PRIMARY KEY,member_id TEXT,type TEXT,amount REAL,description TEXT,period TEXT,source_member_id TEXT,reference_order_id TEXT,status TEXT);
    CREATE TABLE wallets(id TEXT PRIMARY KEY,member_id TEXT UNIQUE,balance REAL,total_earned REAL,total_withdrawn REAL,pending_balance REAL,updated_at TEXT);
    CREATE TABLE wallet_transactions(id TEXT,member_id TEXT,wallet_type TEXT,transaction_type TEXT,amount REAL,balance_before REAL,balance_after REAL,description TEXT,reference_id TEXT,created_at TEXT);
    CREATE TABLE pending_wallet_entries(id TEXT,member_id TEXT,commission_id TEXT,commission_type TEXT,period TEXT,total_amount REAL,amount_per_day REAL,days_in_month INTEGER,eligible_date TEXT,start_date TEXT,rank_achieved_at TEXT,status TEXT);
    CREATE TABLE notifications(id TEXT,member_id TEXT,type TEXT,title TEXT,message TEXT,created_at TEXT);
    INSERT INTO members VALUES ('sponsor',NULL,1,'Partenaire'),('direct','sponsor',0,'Client');
    INSERT INTO bonus_config VALUES ('recommendation_enabled','true');
    INSERT INTO compensation_config VALUES ('recommendation_eligible_statuses','Partenaire,AMI'),('recommendation_cap_usd','149.90');`);
  const vrDb = makeDb(vrRaw);
  await processRecommendationValo(vrDb,'direct',5000,10,'order-5000','2026-10');
  await processRecommendationValo(vrDb,'direct',5000,10,'order-5000','2026-10');
  await processRecommendationValo(vrDb,'direct',800,10,'order-800','2026-10');
  await processRecommendationValo(vrDb,'direct',99,10,'renewal-month-2','2026-11','renewal');
  assert.deepEqual(vrRaw.exec('SELECT amount FROM commissions ORDER BY reference_order_id')[0].values,[[149.90],[80]],'per-order cap, replay protection and renewal exclusion');
  assert.deepEqual(vrRaw.exec('SELECT total_amount FROM pending_wallet_entries ORDER BY total_amount')[0].values,[[80],[149.90]],'pending schedules match capped commissions');
  assert.equal(vrRaw.exec('SELECT pending_balance FROM wallets')[0].values[0][0],229.90,'wallet uses the capped amount');
  vrRaw.run("UPDATE compensation_config SET value='0' WHERE key='recommendation_cap_usd'");
  await processRecommendationValo(vrDb,'direct',5000,10,'order-unlimited','2026-10');
  assert.equal(vrRaw.exec("SELECT amount FROM commissions WHERE reference_order_id='order-unlimited'")[0].values[0][0],500,'zero cap restores original calculation');
  vrRaw.run("UPDATE compensation_config SET value='bad' WHERE key='recommendation_cap_usd'");
  await assert.rejects(()=>processRecommendationValo(vrDb,'direct',5000,10,'order-bad','2026-10'),/Plafond VR invalide/);
  assert.equal(vrRaw.exec("SELECT COUNT(*) FROM commissions WHERE reference_order_id='order-bad'")[0].values[0][0],0,'invalid configuration never pays uncapped');
  vrRaw.close();
  assert.equal(planRayonnementTopUp(600,10,15,100),45,'Rayonnement on a Manager to Captain upgrade is the 45 dollar difference');
  assert.equal(planRayonnementTopUp(600,10,15,20),20,'Rayonnement top-up respects the remaining cap');
  assert.equal(planRayonnementTopUp(600,10,60,100),0,'Rayonnement retry cannot double credit');
  assert.throws(()=>planRayonnementTopUp(-1,10,0,100),/invalide/);
  const releaseEntries = [
    {member_id:'one',period:'2026-09',commission_type:'prime_leadership',amount_per_day:20,id:'old-month'},
    {member_id:'one',period:'2026-10',commission_type:'prime_leadership',amount_per_day:5,id:'superseded'},
    {member_id:'one',period:'2026-10',commission_type:'prime_leadership',amount_per_day:10,id:'active'},
    {member_id:'one',period:'2026-10',commission_type:'prime_leadership',amount_per_day:2,id:'top-up',additive_leadership:true},
    {member_id:'one',period:'2026-10',commission_type:'bonus_rayonnement',amount_per_day:1,id:'ray'},
  ];
  assert.deepEqual(selectLeadershipReleaseEntries(releaseEntries).map(entry=>entry.id),['old-month','active','top-up','ray'],
    'old month and additive top-up cannot be discarded by legacy max-schedule filter');
  assert.deepEqual(planLeadershipTopUp(600,150,0),{delta:450,requiresReview:false},'Manager then Captain adds only the difference');
  assert.deepEqual(planLeadershipTopUp(600,150,50),{delta:450,requiresReview:false},'released amounts must not be deleted or credited again');
  assert.deepEqual(planLeadershipTopUp(600,600,0),{delta:0,requiresReview:false},'replaying an award is idempotent');
  assert.deepEqual(planLeadershipTopUp(150,600,50),{delta:0,requiresReview:true},'lower target needs human review, not a negative pending credit');
  assert.throws(()=>planLeadershipTopUp(600,150,151),/libérés supérieurs/);
  assert.equal(firstDueDayIndexForAward(0,14,true),0,'new award catches up all M+1 days on eligibility');
  assert.equal(firstDueDayIndexForAward(0,14,false),14,'historic schedule unchanged');
  const member={id:'root',current_rank:'Mentor',license_active:1,member_status:'AMI',left_bv_monthly:999999,right_bv_monthly:999999};
  const add=(side,bv,period='2026-10')=>raw.run('INSERT INTO bv_attributions VALUES (?,?,?,?,?,NULL)',[Math.random().toString(), 'root', side,bv,period]);
  add('L',6000);add('R',6000);
  raw.run("INSERT INTO bv_logs VALUES ('bve-same','root','a',6000,'propagated','2026-10')");
  assert.deepEqual(await getPeriodLegBV(db,'root','2026-10'),{left:6000,right:6000},'new logs must not double count');
  raw.run("INSERT INTO bv_logs VALUES ('old-1','root','b',1500,'propagated','2026-10')");
  assert.deepEqual(await getPeriodLegBV(db,'root','2026-10'),{left:6000,right:7500},'legacy right leg');
  raw.run("INSERT INTO commissions VALUES ('mentor-paid','root','2026-09','prime_leadership','pending','Mentor','Prime de Leadership Mentor',500)");
  assert.equal(await checkMonthlyQualification(db,'root',member,'2026-10'),'Captain','Mentor to Captain is exactly two levels');
  raw.run("UPDATE rank_config SET min_monthly_bv_leg=7000 WHERE rank_name='Captain'");
  assert.equal(await checkMonthlyQualification(db,'root',member,'2026-10'),null,'Mentor to Manager is three levels');
  raw.run("UPDATE rank_config SET min_monthly_bv_leg=6000 WHERE rank_name='Captain'");
  add('L',29000);add('R',29000);
  assert.equal(await checkMonthlyQualification(db,'root',member,'2026-10'),'Mentor');
  add('L',35000,'2026-11');add('R',35000,'2026-11');
  assert.equal(await checkMonthlyQualification(db,'root',member,'2026-11'),'Mentor','same rank may recur in next month');
  assert.equal(await checkMonthlyQualification(db,'root',{...member,rank_achieved_at:'2026-11-01 09:00:00'},'2026-10'),null,'future title cannot qualify past month');
  assert.deepEqual(await getPeriodLegBV(db,'root','2026-12'),{left:0,right:0},'monthly reset is period-based');
  raw.run("INSERT INTO commissions VALUES ('admin-paid','a','2026-09','prime_leadership','pending','Administrator','Prime de Leadership Administrator',100)");
  raw.run("INSERT INTO members VALUES ('orphan',NULL,NULL)");
  raw.run("INSERT INTO bv_logs VALUES ('bad','root','orphan',200,'propagated','2026-10')");
  await assert.rejects(()=>getPeriodLegBV(db,'root','2026-10'),/sans jambe vérifiable/);
  raw.run("DELETE FROM bv_logs WHERE id='bad'");
  raw.run("INSERT INTO leadership_monthly_awards(member_id,period,rank_name) VALUES ('root','2026-10','Captain')");
  raw.run("INSERT OR IGNORE INTO leadership_monthly_awards(member_id,period,rank_name) VALUES ('root','2026-10','Mentor')");
  assert.equal(raw.exec("SELECT COUNT(*) FROM leadership_monthly_awards WHERE member_id='root'")[0].values[0][0],1,'unique member/month');
  raw.run("DELETE FROM leadership_monthly_awards WHERE member_id='root'");
  await assert.rejects(()=>upgradePrimeLeadership(db,'root','Mentor','2026-09'),/mois courant/);
  await upgradePrimeLeadership(db,'root','Mentor','2026-10');
  assert.equal(raw.exec('SELECT COUNT(*) FROM commissions')[0].values[0][0],2,'title alone cannot credit');
  await assert.rejects(()=>processMonthlyCommissions(db,'2026-09'),/bloquée/,'older periods cannot be paid');
  await assert.rejects(()=>processMonthlyCommissions(db,'2026-10'),/bloquée/,'current or unapproved periods cannot be paid');

  // Award-path integration with a future simulated clock. No external database
  // or actual wallet is touched: this SQLite instance only lives in memory.
  raw.run(`ALTER TABLE members ADD COLUMN license_active INTEGER DEFAULT 0;
    ALTER TABLE members ADD COLUMN member_status TEXT DEFAULT 'Membre';
    ALTER TABLE members ADD COLUMN current_rank TEXT DEFAULT 'none';
    ALTER TABLE members ADD COLUMN unique_id TEXT;
    ALTER TABLE monthly_validations ADD COLUMN leadership_prime REAL DEFAULT 0;
    CREATE TABLE bonus_config(key TEXT,value TEXT);
    CREATE TABLE credit_croissance(member_id TEXT,period TEXT,status TEXT,amount REAL,used_amount REAL);
    CREATE TABLE wallets(id TEXT,member_id TEXT UNIQUE,balance REAL,total_earned REAL,total_withdrawn REAL,pending_balance REAL,updated_at TEXT);
    CREATE TABLE wallet_transactions(id TEXT,member_id TEXT,wallet_type TEXT,transaction_type TEXT,amount REAL,balance_before REAL,balance_after REAL,description TEXT,reference_id TEXT,created_at TEXT);
    CREATE TABLE pending_wallet_entries(id TEXT,member_id TEXT,commission_id TEXT,commission_type TEXT,period TEXT,total_amount REAL,amount_per_day REAL,days_in_month INTEGER,eligible_date TEXT,start_date TEXT,rank_achieved_at TEXT,status TEXT);
    CREATE TABLE notifications(id TEXT,member_id TEXT,type TEXT,title TEXT,message TEXT,created_at TEXT);
    INSERT INTO bonus_config VALUES ('credit_croissance_enabled','false'),('reserve_strategique_enabled','false'),('influence_enabled','false'),('rayonnement_enabled','false');
    INSERT INTO system_config(key,value) VALUES ('bv_monthly_approved_period','2026-10');
    INSERT INTO members(id,license_active,member_status,current_rank,unique_id) VALUES ('m',1,'AMI','Captain','M-001');
    INSERT INTO members(id,license_active,member_status,current_rank,unique_id) VALUES ('ad',1,'AMI','Administrator','A-001');
    INSERT INTO members(id,license_active,member_status,current_rank,unique_id) VALUES ('up',1,'AMI','Leader','UP-001');
    INSERT INTO commissions VALUES ('ad-old','ad','2026-09','prime_leadership','pending','Administrator','Prime de Leadership Administrator',100);
    INSERT INTO bv_attributions VALUES ('ml','m','L',6000,'2026-10',NULL),('mr','m','R',6000,'2026-10',NULL),
      ('adl','ad','L',400,'2026-10',NULL),('adr','ad','R',400,'2026-10',NULL),
      ('upl1','up','L',6000,'2026-10',NULL),('upr1','up','R',6000,'2026-10',NULL),
      ('upl2','up','L',6500,'2026-10',NULL),('upr2','up','R',6500,'2026-10',NULL);`);
  const OriginalDate = global.Date;
  class FutureDate extends OriginalDate {
    constructor(...args) {super(...(args.length ? args : ['2026-11-02T12:00:00Z']))}
    static now() { return new OriginalDate('2026-11-02T12:00:00Z').getTime() }
  }
  global.Date=FutureDate;
  try {
    const result=await processMonthlyCommissions(db,'2026-10');
    assert.equal(result.processed,2,'Captain and Leader awards; Administrator must be blocked');
    assert.equal(raw.exec("SELECT COUNT(*) FROM commissions WHERE member_id='m' AND type='prime_leadership'")[0].values[0][0],1);
    assert.equal(raw.exec("SELECT pending_balance FROM wallets WHERE member_id='m'")[0].values[0][0],300);
    assert.equal(raw.exec("SELECT COUNT(*) FROM pending_wallet_entries WHERE member_id='m'")[0].values[0][0],1);
    assert.equal(raw.exec("SELECT rank_at_time FROM commissions WHERE member_id='up' AND type='prime_leadership'")[0].values[0][0],'Leader','Captain then Leader BV in same month pays Leader only');
    assert.equal(raw.exec("SELECT pending_balance FROM wallets WHERE member_id='up'")[0].values[0][0],400,'Leader only, not Captain plus Leader');
    assert.equal(raw.exec("SELECT COUNT(*) FROM pending_wallet_entries WHERE member_id='up'")[0].values[0][0],1);
    await processMonthlyCommissions(db,'2026-10');
    assert.equal(raw.exec("SELECT pending_balance FROM wallets WHERE member_id='m'")[0].values[0][0],300,'idempotent wallet');
    assert.equal(raw.exec("SELECT pending_balance FROM wallets WHERE member_id='up'")[0].values[0][0],400,'Leader wallet idempotent');
    assert.equal(raw.exec("SELECT COUNT(*) FROM pending_wallet_entries WHERE member_id='m'")[0].values[0][0],1,'idempotent schedule');
    assert.equal(raw.exec("SELECT COUNT(*) FROM commissions WHERE member_id='ad' AND type='prime_leadership'")[0].values[0][0],1,'Administrator once, pending counts');
    raw.run("INSERT INTO compensation_config VALUES ('leadership_administrator_once','false')");
    await assert.rejects(()=>processMonthlyCommissions(db,'2026-10'),/nouvelle prime après phase bonus interdite/,'late policy changes must not silently omit sponsor bonuses');
    assert.equal(raw.exec("SELECT COUNT(*) FROM commissions WHERE member_id='ad' AND type='prime_leadership'")[0].values[0][0],1,'late policy change cannot award');
    raw.run("UPDATE compensation_config SET value='true' WHERE key='leadership_administrator_once'");
    await processMonthlyCommissions(db,'2026-10');
    assert.equal(raw.exec("SELECT COUNT(*) FROM commissions WHERE member_id='ad' AND period='2026-10' AND type='prime_leadership'")[0].values[0][0],0,'no new award after phase');
    // A sponsor is inserted before their direct: the old single-pass order
    // would check Rayonnement before the direct's Leadership award existed.
    raw.run(`ALTER TABLE members ADD COLUMN sponsor_id TEXT;
      ALTER TABLE members ADD COLUMN first_name TEXT;
      ALTER TABLE members ADD COLUMN last_name TEXT;
      ALTER TABLE members ADD COLUMN created_at TEXT;
      ALTER TABLE members ADD COLUMN left_bv_monthly REAL DEFAULT 0;
      ALTER TABLE members ADD COLUMN right_bv_monthly REAL DEFAULT 0;
      ALTER TABLE rank_config ADD COLUMN min_bv_leg REAL DEFAULT 0;
      ALTER TABLE monthly_validations ADD COLUMN influence_bonus REAL DEFAULT 0;
      ALTER TABLE commissions ADD COLUMN source_member_id TEXT;
      CREATE TABLE packages(id TEXT,category_id TEXT,price_usd REAL);
      CREATE TABLE package_orders(id TEXT,member_id TEXT,package_id TEXT,status TEXT,created_at TEXT,product_type TEXT,upgrade_from_package_id TEXT,validated_at TEXT,package_expires_at TEXT);
      CREATE TABLE influence_config(level INTEGER,percentage REAL);
      INSERT INTO influence_config VALUES(1,5);
      UPDATE rank_config SET min_bv_leg=min_monthly_bv_leg;
      UPDATE rank_config SET monthly_cap=1000 WHERE rank_name IN ('Leader','Captain');
      UPDATE bonus_config SET value='true' WHERE key IN ('influence_enabled','rayonnement_enabled');
      INSERT INTO bonus_config VALUES ('influence_min_monthly_bv_ratio','true'),('influence_require_parrainage_achat','true'),
        ('rayonnement_min_rank','Captain'),('rayonnement_min_package_price','1499'),
        ('rayonnement_eligible_categories','cat-synex'),('rayonnement_min_monthly_bv','6000');
      INSERT INTO packages VALUES ('synex','cat-synex',2000),('leader','cat-leader',499);
      INSERT INTO members(id,license_active,member_status,current_rank,unique_id,created_at,first_name,last_name)
        VALUES ('z',1,'AMI','Leader','SPONSOR','2026-10-01','Z','Sponsor');
      INSERT INTO members(id,license_active,member_status,current_rank,unique_id,sponsor_id,created_at,first_name,last_name)
        VALUES ('aa',1,'AMI','Captain','DIRECT','z','2026-11-05','A','Direct');
      INSERT INTO package_orders VALUES ('order-z','z','leader','validated','2026-10-02',NULL,NULL,'2026-10-02',NULL);
      INSERT INTO package_orders VALUES ('order-aa','aa','synex','validated','2026-11-05',NULL,NULL,'2026-11-05',NULL);
      INSERT INTO members(id,sponsor_id,member_status,created_at) VALUES ('client-z','z','Client','2026-11-04');
      INSERT INTO package_orders VALUES ('client-z-order','client-z','synex','validated','2026-11-04',NULL,NULL,'2026-11-04',NULL);
      INSERT INTO members(id,license_active,member_status,current_rank,unique_id,created_at,first_name,last_name)
        VALUES ('z2',1,'AMI','Captain','SPONSOR2','2026-10-01','Z2','Sponsor');
      INSERT INTO members(id,license_active,member_status,current_rank,unique_id,sponsor_id,created_at,first_name,last_name)
        VALUES ('bb',1,'AMI','Captain','DIRECT2','z2','2026-11-05','B','Direct');
      INSERT INTO package_orders VALUES ('order-z2','z2','leader','validated','2026-10-02',NULL,NULL,'2026-10-02',NULL);
      INSERT INTO package_orders VALUES ('order-bb','bb','synex','validated','2026-11-05',NULL,NULL,'2026-11-05',NULL);
      INSERT INTO members(id,sponsor_id,member_status,created_at) VALUES ('client-z2','z2','Client','2026-11-03');
      INSERT INTO package_orders VALUES ('client-z2-order','client-z2','synex','validated','2026-11-03',NULL,NULL,'2026-11-03',NULL);
      INSERT INTO bv_attributions VALUES ('zl','z','L',12500,'2026-11',NULL),('zr','z','R',12500,'2026-11',NULL),
        ('aal','aa','L',6000,'2026-11',NULL),('aar','aa','R',6000,'2026-11',NULL),
        ('z2l','z2','L',6000,'2026-11',NULL),
        ('bbl','bb','L',6000,'2026-11',NULL),('bbr','bb','R',6000,'2026-11',NULL);`);
    // Three monetary direct awards (pending, approved, paid) yield exactly
    // 15 + 60 + 150 = 225; a mere titled direct yields nothing.
    raw.run(`INSERT INTO members(id,license_active,member_status,current_rank,unique_id,created_at)
      VALUES ('example',1,'AMI','Captain','EXAMPLE','2026-10-01'),
             ('no-client',1,'AMI','Captain','NOCLIENT','2026-10-01'),
             ('no-leader',1,'AMI','Captain','NOLEADER','2026-10-01');
      INSERT INTO package_orders VALUES ('example-leader','example','leader','validated','2026-10-01',NULL,NULL,'2026-10-01',NULL),
        ('no-client-leader','no-client','leader','validated','2026-10-01',NULL,NULL,'2026-10-01',NULL);
      INSERT INTO members(id,sponsor_id,member_status,created_at) VALUES ('example-client','example','Client','2026-11-01'),
        ('no-leader-client','no-leader','Client','2026-11-01');
      INSERT INTO package_orders VALUES ('example-client-order','example-client','synex','validated','2026-11-01',NULL,NULL,'2026-11-01',NULL),
        ('no-leader-client-order','no-leader-client','synex','validated','2026-11-01',NULL,NULL,'2026-11-01',NULL);
      INSERT INTO members(id,sponsor_id,current_rank,first_name,last_name,created_at)
        VALUES ('d150','example','Manager','A','Manager','2026-11-01'),
          ('d600','example','Captain','B','Captain','2026-11-01'),
          ('d1500','example','Leader','C','Leader','2026-11-01'),
          ('titled','example','Leader','No','Commission','2026-11-01'),
          ('d-no-client','no-client','Manager','No','Client','2026-11-01'),
          ('d-no-leader','no-leader','Manager','No','Leader','2026-11-01');
      INSERT INTO commissions VALUES ('c150','d150','2026-11','prime_leadership','pending','Manager','Prime',150,NULL),
        ('c600','d600','2026-11','prime_leadership','approved','Captain','Prime',600,NULL),
        ('c1500','d1500','2026-11','prime_leadership','paid','Leader','Prime',1500,NULL),
        ('c-no-client','d-no-client','2026-11','prime_leadership','pending','Manager','Prime',150,NULL),
        ('c-no-leader','d-no-leader','2026-11','prime_leadership','pending','Manager','Prime',150,NULL);
      INSERT INTO leadership_monthly_awards VALUES ('d150','2026-11','Manager','c150'),
        ('d1500','2026-11','Leader','c1500'),
        ('d-no-client','2026-11','Manager','c-no-client'),
        ('d-no-leader','2026-11','Manager','c-no-leader');
      INSERT INTO pending_wallet_entries(id,member_id,commission_id) VALUES
        ('p150','d150','c150'),('p600','d600','c600'),('p1500','d1500','c1500'),
        ('p-no-client','d-no-client','c-no-client'),('p-no-leader','d-no-leader','c-no-leader');`);
    raw.run(`INSERT INTO members(id,license_active,member_status,current_rank,unique_id,created_at)
      VALUES ('expired-leader',1,'AMI','Captain','EXPIRED-LEADER','2026-10-01'),
        ('unvalidated-client',1,'AMI','Captain','UNVALIDATED-CLIENT','2026-10-01');
      INSERT INTO package_orders VALUES
        ('expired-package','expired-leader','leader','validated','2026-10-01',NULL,NULL,'2026-10-01','2026-11-15'),
        ('unvalidated-package','unvalidated-client','leader','validated','2026-10-01',NULL,NULL,'2026-10-01',NULL);
      INSERT INTO members(id,sponsor_id,member_status,created_at) VALUES
        ('expired-client','expired-leader','Client','2026-11-03'),
        ('unvalidated-client-direct','unvalidated-client','Client','2026-11-03'),
        ('expired-direct','expired-leader','AMI','2026-11-03'),
        ('unvalidated-direct','unvalidated-client','AMI','2026-11-03');
      INSERT INTO package_orders VALUES
        ('expired-client-order','expired-client','synex','validated','2026-11-03',NULL,NULL,'2026-11-03',NULL),
        ('unvalidated-client-order','unvalidated-client-direct','synex','pending','2026-11-03',NULL,NULL,NULL,NULL);
      INSERT INTO commissions VALUES
        ('expired-source','expired-direct','2026-11','prime_leadership','pending','Manager','Prime',150,NULL),
        ('unvalidated-source','unvalidated-direct','2026-11','prime_leadership','pending','Manager','Prime',150,NULL);
      INSERT INTO pending_wallet_entries(id,member_id,commission_id) VALUES
        ('expired-schedule','expired-direct','expired-source'),
        ('unvalidated-schedule','unvalidated-direct','unvalidated-source');`);
    raw.run("UPDATE system_config SET value='2026-11' WHERE key='bv_monthly_approved_period'");
    class DecemberDate extends OriginalDate {
      constructor(...args) {super(...(args.length ? args : ['2026-12-02T12:00:00Z']))}
      static now() { return new OriginalDate('2026-12-02T12:00:00Z').getTime() }
    }
    global.Date=DecemberDate;
    const november = await processMonthlyCommissions(db,'2026-11');
    assert.equal(november.processed,3);
    assert.equal(raw.exec("SELECT SUM(amount) FROM commissions WHERE member_id='example' AND type='bonus_rayonnement'")[0].values[0][0],225,'150 + 600 + 1500 direct awards yield 225');
    assert.equal(raw.exec("SELECT COUNT(*) FROM commissions WHERE member_id='example' AND type='bonus_rayonnement'")[0].values[0][0],3,'titled direct without monetary award is ignored');
    assert.equal(raw.exec("SELECT pending_balance FROM wallets WHERE member_id='example'")[0].values[0][0],225,'example credited only to pending wallet');
    assert.equal(raw.exec("SELECT COUNT(*) FROM pending_wallet_entries WHERE member_id='example' AND commission_type='bonus_rayonnement'")[0].values[0][0],3,'each Rayonnement has a pending schedule');
    assert.equal(raw.exec("SELECT COUNT(*) FROM commissions WHERE member_id IN ('no-client','no-leader') AND type='bonus_rayonnement'")[0].values[0][0],0,'both package and client required');
    assert.equal(raw.exec("SELECT COUNT(*) FROM commissions WHERE member_id IN ('expired-leader','unvalidated-client') AND type='bonus_rayonnement'")[0]?.values[0][0]||0,0,
      'expired LEADER package or a Client without validated order is ineligible');
    assert.equal(raw.exec("SELECT COUNT(*) FROM commissions WHERE member_id='z' AND type='bonus_rayonnement'")[0].values[0][0],1,'Rayonnement sees direct after all Leadership awards');
    assert.equal(raw.exec("SELECT COUNT(*) FROM commissions WHERE member_id='z' AND type='bonus_influence'")[0].values[0][0],1,'Influence uses direct monetary award');
    assert.equal(raw.exec("SELECT amount FROM commissions WHERE member_id='z' AND type='bonus_influence'")[0].values[0][0],15,'5% of direct Captain monetary commission');
    assert.equal(raw.exec("SELECT amount FROM commissions WHERE member_id='z' AND type='bonus_rayonnement'")[0].values[0][0],30,'10% of direct Captain monetary commission');
    assert.equal(raw.exec("SELECT pending_balance FROM wallets WHERE member_id='z'")[0].values[0][0],445,'one own Leadership plus both linked bonuses');
    assert.equal(raw.exec("SELECT COUNT(*) FROM pending_wallet_entries WHERE member_id='z' AND commission_type='bonus_rayonnement'")[0].values[0][0],1,'Rayonnement is scheduled in pending wallet');
    assert.equal(raw.exec("SELECT COUNT(*) FROM commissions WHERE member_id='z2' AND type='prime_leadership'")[0].values[0][0],0,'sponsor without monthly Leadership award');
    assert.equal(raw.exec("SELECT amount FROM commissions WHERE member_id='z2' AND type='bonus_rayonnement'")[0].values[0][0],30,'direct monetary award triggers Rayonnement even without sponsor Leadership');
    assert.equal(raw.exec("SELECT COUNT(*) FROM commissions WHERE member_id='z2' AND type='bonus_influence'")[0]?.values[0][0]||0,0,
      'a Captain below the configured Influence rank does not receive Influence');
    await processMonthlyCommissions(db,'2026-11');
    assert.equal(raw.exec("SELECT COUNT(*) FROM commissions WHERE member_id='z' AND type='bonus_rayonnement'")[0].values[0][0],1,'Rayonnement idempotent');
    assert.equal(raw.exec("SELECT COUNT(*) FROM commissions WHERE member_id='z' AND type='bonus_influence'")[0].values[0][0],1,'Influence idempotent');
    raw.run("UPDATE system_config SET value='processing' WHERE key='leadership_bonus_phase_2026-11'");
    await assert.rejects(()=>processMonthlyCommissions(db,'2026-11'),/interrompus/,'partial bonus pass requires review');
    raw.run("UPDATE system_config SET value='done' WHERE key='leadership_bonus_phase_2026-11'");
    raw.run("INSERT INTO members(id,license_active,member_status,current_rank,unique_id,sponsor_id,created_at) VALUES ('late',1,'AMI','Captain','LATE','z','2026-11-01')");
    raw.run("INSERT INTO bv_attributions VALUES ('latel','late','L',6000,'2026-11',NULL),('later','late','R',6000,'2026-11',NULL)");
    await assert.rejects(()=>processMonthlyCommissions(db,'2026-11'),/nouvelle prime après phase bonus interdite/,'cannot silently omit bonuses on late awards');
    assert.equal(raw.exec("SELECT COUNT(*) FROM commissions WHERE member_id='late'")[0].values[0][0],0,'no late award or wallet written');
    await assert.rejects(()=>mod.exports.recalculBonusRetroactif(db,'z','2026-11'),/Recalcul rétroactif interdit/,'new bonuses are immutable');
    // CC/RS stay tied to the same single monetary Leadership award; the
    // three-phase change must not create a second CC/RS entry on retry.
    raw.run(`ALTER TABLE members ADD COLUMN reserve_strategique REAL DEFAULT 0;
      ALTER TABLE credit_croissance ADD COLUMN id TEXT;
      ALTER TABLE credit_croissance ADD COLUMN source_commission_id TEXT;
      ALTER TABLE credit_croissance ADD COLUMN available_at TEXT;
      ALTER TABLE credit_croissance ADD COLUMN expires_at TEXT;
      ALTER TABLE credit_croissance ADD COLUMN updated_at TEXT;
      CREATE TABLE cc_transactions(id TEXT,member_id TEXT,type TEXT,amount REAL,balance_after REAL,label TEXT,reference_id TEXT,reference_type TEXT,period TEXT);
      CREATE TABLE reserve_strategique(id TEXT,member_id TEXT,amount REAL,period TEXT,locked_until TEXT,abondement_rate REAL,status TEXT);
      UPDATE bonus_config SET value='true' WHERE key IN ('credit_croissance_enabled','reserve_strategique_enabled');
      INSERT INTO members(id,license_active,member_status,current_rank,unique_id,created_at)
        VALUES ('mentor',1,'AMI','Mentor','MENTOR','2026-10-01');
      INSERT INTO bv_attributions VALUES ('menl','mentor','L',35000,'2026-12',NULL),
        ('menr','mentor','R',35000,'2026-12',NULL);`);
    raw.run("UPDATE system_config SET value='2026-12' WHERE key='bv_monthly_approved_period'");
    class JanuaryDate extends OriginalDate {
      constructor(...args) {super(...(args.length ? args : ['2027-01-02T12:00:00Z']))}
      static now() { return new OriginalDate('2027-01-02T12:00:00Z').getTime() }
    }
    global.Date=JanuaryDate;
    await processMonthlyCommissions(db,'2026-12');
    assert.equal(raw.exec("SELECT amount FROM commissions WHERE member_id='mentor' AND type='prime_leadership'")[0].values[0][0],450);
    assert.equal(raw.exec("SELECT amount FROM commissions WHERE member_id='mentor' AND type='credit_croissance'")[0].values[0][0],100);
    assert.equal(raw.exec("SELECT amount FROM reserve_strategique WHERE member_id='mentor'")[0].values[0][0],100);
    await processMonthlyCommissions(db,'2026-12');
    assert.equal(raw.exec("SELECT COUNT(*) FROM reserve_strategique WHERE member_id='mentor'")[0].values[0][0],1,'reserve idempotent');
    assert.equal(raw.exec("SELECT COUNT(*) FROM credit_croissance WHERE member_id='mentor'")[0].values[0][0],1,'growth credit idempotent');
    global.Date=FutureDate;
    raw.run("UPDATE system_config SET value='2026-10' WHERE key='bv_monthly_approved_period'");
    raw.run("INSERT INTO leadership_monthly_awards(member_id,period,rank_name) VALUES ('root','2026-10','Captain')");
    await assert.rejects(()=>processMonthlyCommissions(db,'2026-10'),/incomplète/,'interrupted claim blocks silent reprocessing');
    raw.run("UPDATE compensation_config SET value='false' WHERE key='leadership_monthly_enabled'");
    await assert.rejects(()=>processMonthlyCommissions(db,'2026-10'),/en pause/,'admin pause must block all new payouts');

    // Instant assignment on the month's BV, old full-rank replacement and
    // its pending-wallet delta. Every write stays in this in-memory database.
    raw.run(`ALTER TABLE pending_wallet_entries ADD COLUMN days_paid INTEGER DEFAULT 0;
      INSERT INTO members(id,sponsor_id,member_status,created_at) VALUES ('client-z-feb','z','Client','2027-02-03');
      INSERT INTO package_orders VALUES ('client-z-feb-order','client-z-feb','synex','validated','2027-02-03',NULL,NULL,'2027-02-03',NULL);
      INSERT INTO bv_attributions VALUES ('aa-feb-l','aa','L',2000,'2027-02',NULL),
        ('aa-feb-r','aa','R',2000,'2027-02',NULL),
        ('z-feb-l','z','L',12500,'2027-02',NULL),('z-feb-r','z','R',12500,'2027-02',NULL);
      INSERT INTO influence_config VALUES (2,4),(3,3),(4,2),(5,1);
      UPDATE members SET sponsor_id='a2' WHERE id='z';
      INSERT INTO members(id,sponsor_id,license_active,member_status,current_rank,created_at)
        VALUES ('a2','a3',1,'AMI','Leader','2026-01-01'),
          ('a3','a4',1,'AMI','Leader','2026-01-01'),
          ('a4','a5',1,'AMI','Leader','2026-01-01'),
          ('a5',NULL,1,'AMI','Leader','2026-01-01');
      INSERT INTO bv_attributions VALUES
        ('a2l','a2','L',12500,'2027-02',NULL),('a2r','a2','R',12500,'2027-02',NULL),
        ('a3l','a3','L',12500,'2027-02',NULL),('a3r','a3','R',12500,'2027-02',NULL),
        ('a4l','a4','L',12500,'2027-02',NULL),('a4r','a4','R',12500,'2027-02',NULL),
        ('a5l','a5','L',12500,'2027-02',NULL),('a5r','a5','R',12500,'2027-02',NULL);
      INSERT INTO members(id,sponsor_id,member_status,created_at) VALUES
        ('a2-client','a2','Client','2027-02-04'),('a3-client','a3','Client','2027-02-04'),
        ('a4-client','a4','Client','2027-02-04'),('a5-client','a5','Client','2027-02-04');
      INSERT INTO package_orders VALUES
        ('a2-order','a2-client','synex','validated','2027-02-04',NULL,NULL,'2027-02-04',NULL),
        ('a3-order','a3-client','synex','validated','2027-02-04',NULL,NULL,'2027-02-04',NULL),
        ('a4-order','a4-client','synex','validated','2027-02-04',NULL,NULL,'2027-02-04',NULL),
        ('a5-order','a5-client','synex','validated','2027-02-04',NULL,NULL,'2027-02-04',NULL);
      INSERT INTO system_config(key,value) VALUES ('leadership_prospective_started_at','2027-02-01 00:00:00');
      UPDATE members SET created_at='2027-02-02 00:00:00'
        WHERE id IN ('aa','z','mentor','a2','a3','a4','a5');`);
    class FebruaryDate extends OriginalDate {
      constructor(...args) {super(...(args.length ? args : ['2027-02-10T12:00:00Z']))}
      static now() {return new OriginalDate('2027-02-10T12:00:00Z').getTime()}
    }
    global.Date=FebruaryDate;
    const pendingBeforeFeb = raw.exec("SELECT pending_balance FROM wallets WHERE member_id='aa'")[0].values[0][0];
    raw.run("UPDATE system_config SET value='2027-02-11 00:00:00' WHERE key='leadership_prospective_started_at'");
    await upgradePrimeLeadership(db,'aa','Manager','2027-02');
    assert.equal(raw.exec("SELECT COUNT(*) FROM leadership_immediate_awards WHERE member_id='aa' AND period='2027-02'")[0]?.values[0][0]||0,0,
      'a future launch timestamp cannot award even a new member');
    raw.run("UPDATE system_config SET value='2027-02-01 00:00:00' WHERE key='leadership_prospective_started_at'");
    raw.run(`CREATE TRIGGER stop_award BEFORE INSERT ON pending_wallet_entries
      WHEN NEW.member_id='aa' AND NEW.period='2027-02' BEGIN SELECT RAISE(ABORT,'simulated interruption'); END`);
    await assert.rejects(()=>upgradePrimeLeadership(db,'aa','Manager','2027-02'),/simulated interruption/);
    assert.equal(raw.exec("SELECT COUNT(*) FROM leadership_immediate_awards WHERE member_id='aa' AND period='2027-02'")[0].values[0][0],0,
      'batch failure rolls back claim before credit');
    assert.equal(raw.exec("SELECT pending_balance FROM wallets WHERE member_id='aa'")[0].values[0][0],pendingBeforeFeb,
      'batch failure rolls back pending wallet');
    assert.equal(raw.exec("SELECT COUNT(*) FROM commissions WHERE member_id='aa' AND period='2027-02' AND type='prime_leadership'")[0].values[0][0],0);
    raw.run('DROP TRIGGER stop_award');
    raw.run(`CREATE TRIGGER stop_rayonnement BEFORE INSERT ON pending_wallet_entries
      WHEN NEW.commission_type='bonus_rayonnement' AND NEW.period='2027-02'
      BEGIN SELECT RAISE(ABORT,'simulated Rayonnement interruption'); END`);
    await assert.rejects(()=>upgradePrimeLeadership(db,'aa','Manager','2027-02'),/simulated Rayonnement interruption/);
    assert.equal(raw.exec("SELECT pending_balance FROM wallets WHERE member_id='aa'")[0].values[0][0],pendingBeforeFeb+200,
      'bonus failure cannot roll back or duplicate committed Leadership');
    assert.equal(raw.exec("SELECT COUNT(*) FROM commissions WHERE member_id='z' AND type='bonus_rayonnement' AND period='2027-02'")[0]?.values[0][0]||0,0,
      'Rayonnement commission must roll back with its failed schedule');
    raw.run('DROP TRIGGER stop_rayonnement');
    await mod.exports.recalculBonusRetroactif(db,'z','2027-02');
    await upgradePrimeLeadership(db,'aa','Manager','2027-02');
    assert.equal(raw.exec("SELECT pending_balance FROM wallets WHERE member_id='aa'")[0].values[0][0],pendingBeforeFeb+200,'Manager created immediately in pending wallet');
    assert.equal(raw.exec("SELECT SUM(amount) FROM commissions WHERE member_id='z' AND type='bonus_rayonnement' AND period='2027-02'")[0].values[0][0],20,'Rayonnement uses actual pending direct award');
    assert.deepEqual(raw.exec(`SELECT member_id,amount FROM commissions
      WHERE source_member_id='aa' AND type='bonus_influence' AND period='2027-02'
      ORDER BY member_id`)[0].values,[['a2',8],['a3',6],['a4',4],['a5',2],['z',10]],
      'the five Influence levels use the actual 200 dollar commission');
    await upgradePrimeLeadership(db,'aa','Manager','2027-02');
    assert.equal(raw.exec("SELECT pending_balance FROM wallets WHERE member_id='aa'")[0].values[0][0],pendingBeforeFeb+200,'retry cannot double credit');
    raw.run("INSERT INTO bv_attributions VALUES ('aa-feb-l2','aa','L',4000,'2027-02',NULL),('aa-feb-r2','aa','R',4000,'2027-02',NULL)");
    const influenceBeforeUpgrade=raw.exec("SELECT COUNT(*) FROM commissions WHERE source_member_id='aa' AND type='bonus_influence' AND period='2027-02'")[0]?.values[0][0]||0;
    raw.run(`CREATE TRIGGER stop_influence BEFORE INSERT ON pending_wallet_entries
      WHEN NEW.commission_type='bonus_influence' AND NEW.period='2027-02'
      BEGIN SELECT RAISE(ABORT,'simulated bonus interruption'); END`);
    await assert.rejects(()=>upgradePrimeLeadership(db,'aa','Captain','2027-02'),/simulated bonus interruption/);
    assert.equal(raw.exec("SELECT COUNT(*) FROM commissions WHERE source_member_id='aa' AND type='bonus_influence' AND period='2027-02'")[0]?.values[0][0]||0,influenceBeforeUpgrade,
      'influence interruption rolls back the top-up unit and preserves the first bonus');
    assert.equal(raw.exec("SELECT pending_balance FROM wallets WHERE member_id='aa'")[0].values[0][0],pendingBeforeFeb+300,
      'the already committed Leadership core is not replayed after a bonus interruption');
    raw.run('DROP TRIGGER stop_influence');
    await mod.exports.recalculBonusRetroactif(db,'z','2027-02');
    assert.equal(raw.exec("SELECT SUM(amount) FROM commissions WHERE member_id='z' AND source_member_id='aa' AND type='bonus_influence' AND period='2027-02'")[0].values[0][0],15,
      'reconciliation awards the missing 5 percent on the real Captain commission');
    assert.equal(raw.exec("SELECT COUNT(*) FROM pending_wallet_entries p JOIN commissions c ON p.commission_id=c.id WHERE c.source_member_id='aa' AND c.type='bonus_influence' AND c.period='2027-02'")[0].values[0][0],10,
      'each of five Influence levels retains its own initial and top-up pending schedules');
    await upgradePrimeLeadership(db,'aa','Captain','2027-02');
    assert.equal(raw.exec("SELECT pending_balance FROM wallets WHERE member_id='aa'")[0].values[0][0],pendingBeforeFeb+300,'Captain adds only 100, not another 300');
    assert.equal(raw.exec("SELECT SUM(amount) FROM commissions WHERE member_id='aa' AND type='prime_leadership' AND status='pending' AND period='2027-02'")[0].values[0][0],300,'old full-rank commission replaces lower commission');
    assert.equal(raw.exec("SELECT total_amount FROM pending_wallet_entries WHERE member_id='aa' AND period='2027-02' AND status='pending_release'")[0].values[0][0],300,'exactly one active full-rank release schedule');
    assert.equal(raw.exec("SELECT total_amount FROM pending_wallet_entries WHERE member_id='aa' AND period='2027-02' AND status='completed'")[0].values[0][0],0,'superseded unpaid schedule releases nothing');
    assert.equal(raw.exec("SELECT SUM(amount) FROM commissions WHERE member_id='z' AND type='bonus_rayonnement' AND period='2027-02'")[0].values[0][0],30,'Rayonnement adjusts to Captain source');
    await mod.exports.recalculBonusRetroactif(db,'z','2027-02');
    assert.equal(raw.exec("SELECT SUM(amount) FROM commissions WHERE member_id='z' AND type='bonus_rayonnement' AND period='2027-02'")[0].values[0][0],30,'late sponsor reconciliation cannot purge or double pending Rayonnement');
    assert.equal(raw.exec("SELECT SUM(amount) FROM commissions WHERE member_id='z' AND type='bonus_influence' AND period='2027-02'")[0].values[0][0],15,'late sponsor reconciliation cannot double Influence');
    assert.deepEqual(raw.exec(`SELECT member_id,ROUND(SUM(amount),2) FROM commissions
      WHERE source_member_id='aa' AND type='bonus_influence' AND period='2027-02'
      GROUP BY member_id ORDER BY member_id`)[0].values,
      [['a2',12],['a3',9],['a4',6],['a5',3],['z',15]],
      'the five Influence levels together use only 15 percent of the Captain commission');
    assert.equal(raw.exec("SELECT COUNT(*) FROM leadership_immediate_awards WHERE member_id='aa' AND status='completed'")[0].values[0][0],2,'both awards completed');
    raw.run("INSERT INTO bv_attributions VALUES ('mentor-feb-l','mentor','L',35000,'2027-02',NULL),('mentor-feb-r','mentor','R',35000,'2027-02',NULL)");
    await upgradePrimeLeadership(db,'mentor','Mentor','2027-02');
    assert.equal(raw.exec("SELECT amount FROM commissions WHERE member_id='mentor' AND type='prime_leadership' AND period='2027-02'")[0].values[0][0],450,'instant Mentor retains strategic reserve deduction');
    assert.equal(raw.exec("SELECT amount FROM credit_croissance WHERE member_id='mentor' AND period='2027-02'")[0].values[0][0],100,'instant Mentor retains growth credit');
    assert.equal(raw.exec("SELECT amount FROM reserve_strategique WHERE member_id='mentor' AND period='2027-02'")[0].values[0][0],100,'instant Mentor retains locked reserve and matching contribution');
    await upgradePrimeLeadership(db,'mentor','Mentor','2027-02');
    assert.equal(raw.exec("SELECT COUNT(*) FROM reserve_strategique WHERE member_id='mentor' AND period='2027-02'")[0].values[0][0],1,'retry does not replace the reserve');
    raw.run("UPDATE leadership_immediate_awards SET status='processing' WHERE member_id='aa' AND period='2027-02' AND rank_name='Captain'");
    await assert.rejects(()=>upgradePrimeLeadership(db,'aa','Captain','2027-02'),/interrompue/,'interrupted claim is never retried into wallet');
    assert.equal(raw.exec("SELECT pending_balance FROM wallets WHERE member_id='aa'")[0].values[0][0],pendingBeforeFeb+300);
    raw.run("UPDATE leadership_immediate_awards SET status='completed' WHERE member_id='aa' AND period='2027-02' AND rank_name='Captain'");
    raw.run("UPDATE compensation_config SET value='true' WHERE key='leadership_monthly_enabled'");
    await assert.rejects(()=>processMonthlyCommissions(db,'2027-02'),/immédiates/,'legacy closing cannot duplicate immediate awards');
    raw.run("UPDATE compensation_config SET value='false' WHERE key='leadership_monthly_enabled'");
  } finally {global.Date=OriginalDate}

  // Exercise the actual daily processor, not only its pure selector. The old
  // filter discarded the lower daily amount from a different award month.
  const releaseRaw = new SQL.Database();
  releaseRaw.run(`CREATE TABLE system_config(key TEXT PRIMARY KEY,value TEXT,updated_at TEXT);
    CREATE TABLE members(id TEXT PRIMARY KEY,wallet_balance REAL,updated_at TEXT);
    CREATE TABLE wallets(member_id TEXT PRIMARY KEY,balance REAL,pending_balance REAL,total_earned REAL,updated_at TEXT);
    CREATE TABLE wallet_transactions(id TEXT PRIMARY KEY,member_id TEXT,wallet_type TEXT,transaction_type TEXT,
      amount REAL,balance_before REAL,balance_after REAL,description TEXT,reference_id TEXT,created_at TEXT);
    CREATE TABLE pending_wallet_entries(id TEXT PRIMARY KEY,member_id TEXT,commission_id TEXT,
      commission_type TEXT,period TEXT,total_amount REAL,amount_per_day REAL,days_in_month INTEGER,
      days_paid INTEGER,eligible_date TEXT,start_date TEXT,status TEXT,last_paid_at TEXT);
    CREATE TABLE notifications(id TEXT,member_id TEXT,type TEXT,title TEXT,message TEXT,created_at TEXT);
    CREATE TABLE leadership_immediate_awards(member_id TEXT,period TEXT,commission_id TEXT,status TEXT);
    INSERT INTO members(id,wallet_balance) VALUES ('overlap',0);
    INSERT INTO wallets(member_id,balance,pending_balance,total_earned) VALUES ('overlap',0,26,26);
    INSERT INTO pending_wallet_entries VALUES
      ('older','overlap',NULL,'prime_leadership','2026-08',600,20,30,29,'2026-09-01','2026-09-01','active',NULL),
      ('current','overlap',NULL,'prime_leadership','2026-09',155,5,31,13,'2026-10-01','2026-10-01','active',NULL),
      ('lower-same-month','overlap',NULL,'prime_leadership','2026-09',62,2,31,13,'2026-10-01','2026-10-01','active',NULL),
      ('other-bonus','overlap',NULL,'bonus_rayonnement','2026-09',31,1,31,13,'2026-10-01','2026-10-01','active',NULL);`);
  class ReleaseDate extends OriginalDate {
    constructor(...args) {super(...(args.length ? args : ['2026-10-14T08:00:00Z']))}
    static now() {return new OriginalDate('2026-10-14T08:00:00Z').getTime()}
  }
  global.Date=ReleaseDate;
  try {
    assert.equal(await mod.exports.processDailyPayments(makeDb(releaseRaw)),3,
      'both award months and the unrelated bonus release, but not the lower same-month schedule');
    assert.equal(releaseRaw.exec('SELECT balance FROM wallets WHERE member_id=\'overlap\'')[0].values[0][0],26);
    assert.equal(releaseRaw.exec('SELECT pending_balance FROM wallets WHERE member_id=\'overlap\'')[0].values[0][0],0);
    assert.deepEqual(releaseRaw.exec('SELECT id,days_paid FROM pending_wallet_entries ORDER BY id')[0].values,
      [['current',14],['lower-same-month',13],['older',30],['other-bonus',14]],
      'the historic replacement still excludes the lower schedule inside the same month');
    assert.equal(await mod.exports.processDailyPayments(makeDb(releaseRaw)),0,'the daily lock prevents a second transfer');
    assert.equal(releaseRaw.exec('SELECT COUNT(*) FROM wallet_transactions')[0].values[0][0],6);
    releaseRaw.run(`INSERT INTO members(id,wallet_balance) VALUES ('partial',0);
      INSERT INTO wallets(member_id,balance,pending_balance,total_earned) VALUES ('partial',0,31,31);
      INSERT INTO pending_wallet_entries VALUES
        ('partial-schedule','partial','partial-commission','prime_leadership','2026-09',31,1,31,0,
        '2026-10-01','2026-10-01','pending_release',NULL);
      INSERT INTO leadership_immediate_awards VALUES ('partial','2026-09','partial-commission','processing');
      DELETE FROM system_config WHERE key='daily_payment_lock_2026-10-14';`);
    assert.equal(await mod.exports.processDailyPayments(makeDb(releaseRaw)),0,'partial immediate claim cannot become withdrawable');
    assert.equal(releaseRaw.exec("SELECT balance FROM wallets WHERE member_id='partial'")[0].values[0][0],0);
    releaseRaw.run(`DELETE FROM pending_wallet_entries; DELETE FROM leadership_immediate_awards;
      CREATE TABLE leadership_monthly_awards(member_id TEXT,period TEXT,commission_id TEXT);
      INSERT INTO members(id,wallet_balance) VALUES ('released',0);
      INSERT INTO wallets(member_id,balance,pending_balance,total_earned) VALUES ('released',0,30,30);
      INSERT INTO pending_wallet_entries VALUES
        ('new-schedule','released','new-commission','prime_leadership','2026-10',30,1,30,0,
        '2026-11-14','2026-11-01','active',NULL);
      INSERT INTO leadership_immediate_awards VALUES ('released','2026-10','new-commission','completed');`);
    class BeforeEligibleDate extends OriginalDate {
      constructor(...args) {super(...(args.length?args:['2026-11-13T08:00:00Z']))}
      static now() {return new OriginalDate('2026-11-13T08:00:00Z').getTime()}
    }
    class EligibleDate extends OriginalDate {
      constructor(...args) {super(...(args.length?args:['2026-11-14T08:00:00Z']))}
      static now() {return new OriginalDate('2026-11-14T08:00:00Z').getTime()}
    }
    global.Date=BeforeEligibleDate;
    assert.equal(await mod.exports.processDailyPayments(makeDb(releaseRaw)),0,'M+1 and J+14 keep immediate prime pending until eligible');
    global.Date=EligibleDate;
    assert.equal(await mod.exports.processDailyPayments(makeDb(releaseRaw)),14,'completed immediate prime catches up first 14 M+1 days when eligible');
    assert.deepEqual(releaseRaw.exec("SELECT balance,pending_balance FROM wallets WHERE member_id='released'")[0].values[0],[14,16]);
    assert.equal(await mod.exports.processDailyPayments(makeDb(releaseRaw)),0,'M+1 release retry cannot pay a second time');
  } finally {global.Date=OriginalDate;releaseRaw.close()}

  // A lifetime title counts a direct only through a validated package ID
  // explicitly checked for that rank. Prices, names and inactive catalog
  // entries cannot silently substitute for a selected ID.
  const titleRaw = new SQL.Database();
  titleRaw.run(`CREATE TABLE rank_config(rank_name TEXT UNIQUE,rank_order INTEGER,min_bv_leg REAL,min_directs INTEGER);
    CREATE TABLE members(id TEXT PRIMARY KEY,sponsor_id TEXT,member_status TEXT,license_active INTEGER,
      left_bv_total REAL,right_bv_total REAL,left_bv_monthly REAL,right_bv_monthly REAL);
    CREATE TABLE member_overrides(member_id TEXT,rank_override TEXT,bv_left_monthly_bonus REAL,
      bv_right_monthly_bonus REAL,bv_left_total_bonus REAL,bv_right_total_bonus REAL);
    CREATE TABLE compensation_config(key TEXT,value TEXT);
    CREATE TABLE packages(id TEXT PRIMARY KEY,name TEXT,price_usd REAL);
    CREATE TABLE package_orders(id TEXT,member_id TEXT,package_id TEXT,status TEXT);
    INSERT INTO rank_config VALUES ('Administrator',1,400,1),('Manager',2,2000,1),('Captain',3,6000,2);
    INSERT INTO members VALUES ('s',NULL,'AMI',1,6000,6000,0,0),
      ('d1','s','AMI',1,0,0,0,0),('d2','s','AMI',1,0,0,0,0);
    INSERT INTO packages VALUES ('chosen','Selected EUR',0),('expensive','Unselected high price',99999),
      ('second','Second selected',10);
    INSERT INTO package_orders VALUES ('o1','d1','chosen','pending'),
      ('o2','d2','expensive','validated');`);
  titleRaw.run(fs.readFileSync('migrations/0117_rank_eligible_packages.sql','utf8'));
  const titleDb = makeDb(titleRaw);
  const {calculateMemberRank,getQualifiedDirectIdsByRank} = mod.exports;
  assert.equal(await calculateMemberRank(titleDb,'s'),'none','no selection must not default to any package');
  titleRaw.run("INSERT INTO rank_eligible_packages VALUES ('Administrator','chosen'),('Manager','chosen'),('Captain','chosen')");
  assert.equal(await calculateMemberRank(titleDb,'s'),'none','pending selected order and validated unselected expensive order cannot qualify');
  titleRaw.run("UPDATE package_orders SET status='validated' WHERE id='o1'");
  assert.equal(await calculateMemberRank(titleDb,'s'),'Manager','same explicitly checked package may qualify multiple ranks');
  titleRaw.run("INSERT INTO package_orders VALUES ('o3','d1','chosen','validated')");
  assert.equal(await calculateMemberRank(titleDb,'s'),'Manager','two qualifying orders from one direct count only once');
  titleRaw.run("INSERT INTO rank_eligible_packages VALUES ('Captain','expensive')");
  assert.equal(await calculateMemberRank(titleDb,'s'),'Captain','two selected IDs from two directs meet Captain');
  titleRaw.run("DELETE FROM rank_eligible_packages WHERE rank_name='Captain' AND package_id='expensive'");
  assert.equal(await calculateMemberRank(titleDb,'s'),'Manager','unchecking the expensive package removes its qualification');
  titleRaw.run("INSERT INTO package_orders VALUES ('o4','d2','second','validated')");
  titleRaw.run("INSERT INTO rank_eligible_packages VALUES ('Captain','second')");
  assert.equal(await calculateMemberRank(titleDb,'s'),'Captain','second checked package joins first to reach two qualified directs');
  assert.equal((await getQualifiedDirectIdsByRank(titleDb,'s')).get('Captain').size,2);
  for (const [index, name] of mod.exports.RANK_ORDER.slice(4).entries()) {
    titleRaw.run('INSERT INTO rank_config VALUES (?,?,?,?)',[name,index+4,10000,1]);
    titleRaw.run('INSERT INTO rank_eligible_packages VALUES (?,?)',[name,'chosen']);
  }
  titleRaw.run("UPDATE members SET left_bv_total=3000000,right_bv_total=3000000 WHERE id='s'");
  assert.equal(await calculateMemberRank(titleDb,'s'),'Visionary','all 11 titles use the per-rank selected IDs');
  titleRaw.run("UPDATE members SET right_bv_total=399 WHERE id='s'");
  assert.equal(await calculateMemberRank(titleDb,'s'),'none','weak lifetime leg remains mandatory');
  titleRaw.close();

  if (process.env.LEADERSHIP_SNAPSHOT) {
    // Full private D1 clone: READ-ONLY preflight (never export this DB back).
    const snapshot = new SQL.Database(new Uint8Array(fs.readFileSync(process.env.LEADERSHIP_SNAPSHOT)));
    const copyDb = makeDb(snapshot);
    const before = snapshot.exec(`SELECT
      (SELECT COUNT(*) FROM members), (SELECT COUNT(*) FROM commissions),
      (SELECT COALESCE(SUM(balance),0) FROM wallets),
      (SELECT COALESCE(SUM(pending_balance),0) FROM wallets)`)[0].values[0];
    const octoberAudit = snapshot.exec(`SELECT c.type,COUNT(*),SUM(c.amount),
      SUM(p.total_amount),SUM(CASE WHEN p.id IS NULL OR ABS(c.amount-p.total_amount)>.001
        THEN 1 ELSE 0 END) FROM commissions c
      LEFT JOIN pending_wallet_entries p ON p.commission_id=c.id
      WHERE c.period='2026-10' AND c.type IN
        ('prime_leadership','fast_start','valorisation_recommandation','bonus_influence','bonus_rayonnement')
        AND c.amount>0 AND c.status IN ('pending','approved','paid')
      GROUP BY c.type ORDER BY c.type`)[0]?.values || [];
    assert.ok(octoberAudit.length>0,'private copy contains monetary October commissions');
    for (const [type,count,amount,scheduled,missing] of octoberAudit) {
      assert.equal(missing,0,`${type}: every active commission has an equal pending schedule`);
      assert.ok(Math.abs(amount-scheduled)<.01,`${type}: awarded and scheduled totals agree`);
      console.log('Private current-period monetary audit:',type,count,Number(amount.toFixed(2)));
    }
    const walletDrift=snapshot.exec(`WITH due AS (
      SELECT member_id,SUM(total_amount-amount_per_day*COALESCE(days_paid,0)) AS amount
      FROM pending_wallet_entries WHERE status IN ('pending_release','active') GROUP BY member_id)
      SELECT COUNT(*) FROM wallets w LEFT JOIN due ON due.member_id=w.member_id
      WHERE ABS(COALESCE(w.pending_balance,0)-COALESCE(due.amount,0))>.01`)[0].values[0][0];
    assert.equal(walletDrift,0,'all pending schedules reconcile to each member wallet on private snapshot');
    const candidates = snapshot.exec(`SELECT ancestor_id,
      SUM(CASE WHEN side='L' THEN bv_amount ELSE 0 END),
      SUM(CASE WHEN side='R' THEN bv_amount ELSE 0 END)
      FROM bv_attributions WHERE period='2026-10' AND reversed_at IS NULL
      GROUP BY ancestor_id`)[0].values;
    for (const [id,left,right] of candidates) {
      const legs = await getPeriodLegBV(copyDb,id,'2026-10');
      assert.deepEqual(legs,{left,right},'full snapshot monthly legs: no double counting');
    }
    const existingSelections = snapshot.exec("SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='rank_eligible_packages'")[0].values[0][0]
      ? snapshot.exec('SELECT COUNT(*) FROM rank_eligible_packages')[0].values[0][0] : 0;
    snapshot.run(fs.readFileSync('migrations/0117_rank_eligible_packages.sql','utf8'));
    assert.equal(snapshot.exec('SELECT COUNT(*) FROM rank_eligible_packages')[0].values[0][0],existingSelections,
      'rank-package migration must preserve existing choices');
    snapshot.run(fs.readFileSync('migrations/0118_leadership_immediate_awards.sql','utf8'));
    assert.deepEqual(snapshot.exec(`SELECT
      (SELECT COUNT(*) FROM members), (SELECT COUNT(*) FROM commissions),
      (SELECT COALESCE(SUM(balance),0) FROM wallets),
      (SELECT COALESCE(SUM(pending_balance),0) FROM wallets)`)[0].values[0],before);
    console.log('Full-snapshot read-only BV and additive migration preflight: PASS',candidates.length,'members');
    const liveDirect = snapshot.exec("SELECT id FROM members WHERE unique_id='LDR477073' AND current_rank='Captain'");
    if (liveDirect.length) {
      // Never save or export this mutated sql.js database. The production
      // sample checks the actual member, sponsor and all existing wallet sums.
      const memberId = liveDirect[0].values[0][0];
      const sponsorId = snapshot.exec("SELECT sponsor_id FROM members WHERE id='"+memberId+"'")[0].values[0][0];
      const beforeDirect = snapshot.exec("SELECT COALESCE((SELECT pending_balance FROM wallets WHERE member_id='"+memberId+"'),0)")[0].values[0][0];
      const beforeSponsorRay = snapshot.exec("SELECT COALESCE(SUM(amount),0) FROM commissions WHERE member_id='"+sponsorId+"' AND period='2026-10' AND type='bonus_rayonnement'")[0].values[0][0];
      const beforeSponsorWallet = snapshot.exec("SELECT COALESCE((SELECT pending_balance FROM wallets WHERE member_id='"+sponsorId+"'),0)")[0].values[0][0];
      class OctoberDate extends OriginalDate {
        constructor(...args) {super(...(args.length ? args : ['2026-10-14T12:00:00Z']))}
        static now() {return new OriginalDate('2026-10-14T12:00:00Z').getTime()}
      }
      global.Date=OctoberDate;
      try {
        snapshot.run("INSERT INTO system_config(key,value) VALUES ('leadership_prospective_started_at','2026-10-14 11:50:00')");
        const historical=snapshot.exec("SELECT id FROM members WHERE unique_id='LDR811431'")[0].values[0][0];
        const oldWallet=snapshot.exec(`SELECT pending_balance FROM wallets WHERE member_id='${historical}'`)[0].values[0][0];
        await upgradePrimeLeadership(copyDb,memberId,'Captain','2026-10');
        await mod.exports.recoverVerifiedImmediateAwards(copyDb,historical,'2026-10');
        for (const id of snapshot.exec("SELECT member_id FROM leadership_immediate_awards WHERE status='processing'")[0].values.map(row=>row[0])) {
          await mod.exports.recoverVerifiedImmediateAwards(copyDb,id,'2026-10');
        }
        assert.equal(snapshot.exec("SELECT COUNT(*) FROM leadership_immediate_awards WHERE status='processing'")[0].values[0][0],2,
          'pre-launch financial claims remain untouched');
        snapshot.run(`UPDATE rank_queue SET status='completed' WHERE member_id!='${historical}' AND status IN ('pending','processing')`);
        snapshot.run(`UPDATE rank_queue SET created_at=datetime('now','-30 minutes')
          WHERE member_id='${historical}' AND status='processing'`);
        await mod.exports.processRankQueue(copyDb);
        assert.equal(snapshot.exec(`SELECT pending_balance FROM wallets WHERE member_id='${historical}'`)[0].values[0][0],oldWallet,
          'restarting a historical rank job cannot credit the old member');
        assert.equal(snapshot.exec(`SELECT COUNT(*) FROM commissions WHERE member_id='${historical}' AND period='2026-10' AND type='prime_leadership'`)[0]?.values[0][0]||0,0,
          'no automatic historical backfill');
        assert.equal(snapshot.exec(`SELECT COUNT(*) FROM commissions WHERE member_id='${memberId}' AND period='2026-10' AND type='prime_leadership'`)[0]?.values[0][0]||0,0,
          'pre-launch titled member receives no new Leadership commission');
        await mod.exports.recalculBonusRetroactif(copyDb,sponsorId,'2026-10');
        assert.equal(snapshot.exec(`SELECT COALESCE(SUM(amount),0) FROM commissions WHERE member_id='${sponsorId}' AND type='bonus_rayonnement' AND period='2026-10'`)[0].values[0][0],beforeSponsorRay,
          'pre-launch sponsor cannot receive a new Rayonnement bonus');
        console.log('Private clone old cohort exclusion: PASS');

        // A second, in-memory simulation makes these two real-shaped records
        // newly enrolled; the physical source snapshot is never modified.
        snapshot.run(`UPDATE members SET created_at='2026-10-14 11:55:00' WHERE id='${memberId}'`);
        await upgradePrimeLeadership(copyDb,memberId,'Captain','2026-10');
        const award=snapshot.exec(`SELECT amount FROM commissions WHERE member_id='${memberId}' AND period='2026-10' AND type='prime_leadership' AND status='pending'`)[0].values[0][0];
        assert.equal(snapshot.exec(`SELECT pending_balance FROM wallets WHERE member_id='${memberId}'`)[0].values[0][0],beforeDirect+award);
        assert.equal(snapshot.exec(`SELECT COALESCE(SUM(amount),0) FROM commissions WHERE member_id='${sponsorId}' AND period='2026-10' AND type='bonus_rayonnement'`)[0].values[0][0],beforeSponsorRay,
          'old sponsor receives no new bonus from a new direct');
        snapshot.run(`UPDATE members SET created_at='2026-10-14 11:56:00' WHERE id='${sponsorId}'`);
        await mod.exports.recalculBonusRetroactif(copyDb,sponsorId,'2026-10');
        const ray=snapshot.exec(`SELECT COALESCE(SUM(amount),0) FROM commissions WHERE member_id='${sponsorId}' AND period='2026-10' AND type='bonus_rayonnement'`)[0].values[0][0];
        assert.equal(ray-beforeSponsorRay,award*.10,'new eligible sponsor receives only the earned Rayonnement');
        assert.equal(snapshot.exec(`SELECT pending_balance FROM wallets WHERE member_id='${sponsorId}'`)[0].values[0][0],beforeSponsorWallet+(ray-beforeSponsorRay));
        await mod.exports.recalculBonusRetroactif(copyDb,sponsorId,'2026-10');
        assert.equal(snapshot.exec(`SELECT COALESCE(SUM(amount),0) FROM commissions WHERE member_id='${sponsorId}' AND period='2026-10' AND type='bonus_rayonnement'`)[0].values[0][0],ray,
          'new-cohort replay cannot double sponsor bonus');
        console.log('Private clone new-cohort award, exclusion, bonus and retry: PASS');
      } finally {global.Date=OriginalDate}
    }
    snapshot.close();
  }
  if (process.env.LEADERSHIP_TARGET_SNAPSHOT) {
    // Fresh production export loaded into memory only; enforce real D1 FKs.
    // No SQL in this block is sent to production or written back to disk.
    const target = new SQL.Database(new Uint8Array(fs.readFileSync(process.env.LEADERSHIP_TARGET_SNAPSHOT)));
    target.run('PRAGMA foreign_keys=ON');
    assert.equal(target.exec('PRAGMA foreign_keys')[0].values[0][0],1);
    const targetDb=makeDb(target);
    const id=target.exec("SELECT id FROM members WHERE unique_id='LDR697216'")[0]?.values[0][0];
    assert.ok(id,'fresh clone must contain target member');
    const scalar=q=>target.exec(q)[0].values[0][0];
    const beforeWallet=scalar(`SELECT pending_balance FROM wallets WHERE member_id='${id}'`);
    const beforeOther=scalar("SELECT COUNT(*) FROM commissions WHERE type IN ('valorisation_recommandation','fast_start')");
    const awardCount=()=>scalar(`SELECT COUNT(*) FROM commissions WHERE member_id='${id}' AND type='prime_leadership' AND period='2026-10'`);
    const claimCount=()=>scalar(`SELECT COUNT(*) FROM leadership_immediate_awards WHERE member_id='${id}' AND period='2026-10'`);
    assert.equal(awardCount(),0);
    assert.equal(claimCount(),0);
    class TargetDate extends OriginalDate {
      constructor(...args) {super(...(args.length ? args : ['2026-10-15T06:00:00Z']))}
      static now() {return new OriginalDate('2026-10-15T06:00:00Z').getTime()}
    }
    global.Date=TargetDate;
    try {
      const member=await targetDb.prepare('SELECT * FROM members WHERE id=?').bind(id).first();
      assert.equal(await checkMonthlyQualification(targetDb,id,member,'2026-10'),'Administrator');
      const safeId=id.replace(/'/g,"''");
      target.run(`CREATE TRIGGER target_award_failure BEFORE INSERT ON pending_wallet_entries
        WHEN NEW.member_id='${safeId}' AND NEW.commission_type='prime_leadership'
        BEGIN SELECT RAISE(ABORT,'simulated targeted interruption'); END`);
      await assert.rejects(()=>upgradePrimeLeadership(targetDb,id,'Administrator','2026-10'),/simulated targeted interruption/);
      assert.equal(awardCount(),0,'failed award rolls back the commission');
      assert.equal(claimCount(),0,'failed award rolls back the claim');
      assert.equal(scalar(`SELECT pending_balance FROM wallets WHERE member_id='${id}'`),beforeWallet);
      target.run('DROP TRIGGER target_award_failure');
      target.run(`UPDATE rank_queue SET status='completed' WHERE member_id!='${safeId}'
        AND status IN ('pending','processing')`);
      assert.equal((await mod.exports.processRankQueue(targetDb)).processed,1,
        'the real pending rank job creates the repaired award');
      assert.equal(awardCount(),1);
      assert.equal(claimCount(),1);
      assert.deepEqual(target.exec(`SELECT a.status,a.target_amount,c.amount,p.total_amount
        FROM leadership_immediate_awards a JOIN commissions c ON c.id=a.commission_id
        JOIN pending_wallet_entries p ON p.commission_id=c.id
        WHERE a.member_id='${id}' AND a.period='2026-10'`)[0].values,[['completed',50,50,50]],
        'claim references existing commission and exact pending schedule');
      assert.equal(scalar(`SELECT pending_balance FROM wallets WHERE member_id='${id}'`),beforeWallet+50);
      assert.equal(scalar(`SELECT COUNT(*) FROM wallet_transactions WHERE member_id='${id}' AND transaction_type='prime_leadership' AND amount=50`),1);
      await upgradePrimeLeadership(targetDb,id,'Administrator','2026-10');
      assert.equal(awardCount(),1,'retry never duplicates an Administrator commission');
      assert.equal(claimCount(),1,'retry never duplicates a claim');
      assert.equal(scalar(`SELECT pending_balance FROM wallets WHERE member_id='${id}'`),beforeWallet+50);
      assert.equal((await mod.exports.processRankQueue(targetDb)).processed,0,
        'a processed queue does not create another award');
      assert.equal(awardCount(),1,'queue replay cannot duplicate the 50 dollar award');
      assert.equal(scalar(`SELECT pending_balance FROM wallets WHERE member_id='${id}'`),beforeWallet+50);
      assert.equal(scalar("SELECT COUNT(*) FROM commissions WHERE type IN ('valorisation_recommandation','fast_start')"),beforeOther,
        'referral and Fast Start historical commissions stay intact');
      console.log('Fresh target clone with foreign keys, failure rollback, single award and queue retry: PASS');
    } finally {global.Date=OriginalDate;target.close()}
  }
  if (process.env.LEADERSHIP_QUEUE_SNAPSHOT) {
    // Targeted repair and queue fairness on an isolated copy of today's D1.
    const queue = new SQL.Database(new Uint8Array(fs.readFileSync(process.env.LEADERSHIP_QUEUE_SNAPSHOT)));
    queue.run('PRAGMA foreign_keys=ON');
    const queueDb=makeDb(queue);
    const scalar=q=>queue.exec(q)[0].values[0][0];
    const memberId=scalar("SELECT id FROM members WHERE unique_id='LDR650750'");
    const oldStale=scalar("SELECT COUNT(*) FROM rank_queue WHERE status='processing' AND attempts<5");
    const beforeOther=scalar("SELECT COUNT(*) FROM commissions WHERE type IN ('fast_start','valorisation_recommandation')");
    const beforeWallet=scalar(`SELECT pending_balance FROM wallets WHERE member_id='${memberId}'`);
    assert.equal(scalar(`SELECT current_rank FROM members WHERE id='${memberId}'`),'none');
    assert.deepEqual(await mod.exports.processRankQueue(queueDb,memberId),{processed:1,failed:0},
      'targeted run reports completed and failed members separately');
    assert.equal(scalar(`SELECT current_rank FROM members WHERE id='${memberId}'`),'Administrator');
    assert.equal(scalar(`SELECT COUNT(*) FROM leadership_immediate_awards WHERE member_id='${memberId}' AND status='completed'`),1);
    assert.equal(scalar(`SELECT COUNT(*) FROM commissions WHERE member_id='${memberId}' AND type='prime_leadership' AND amount=50`),1);
    assert.equal(scalar(`SELECT COUNT(*) FROM pending_wallet_entries WHERE member_id='${memberId}' AND commission_type='prime_leadership' AND total_amount=50`),1);
    assert.equal(scalar(`SELECT pending_balance FROM wallets WHERE member_id='${memberId}'`),beforeWallet+50);
    assert.equal(scalar("SELECT COUNT(*) FROM rank_queue WHERE status='processing' AND attempts<5"),oldStale,
      'targeted run does not resume other stale members');
    assert.equal((await mod.exports.processRankQueue(queueDb,memberId)).processed,0,'targeted replay is a no-op');
    assert.equal(scalar(`SELECT pending_balance FROM wallets WHERE member_id='${memberId}'`),beforeWallet+50);
    assert.equal(scalar("SELECT COUNT(*) FROM commissions WHERE type IN ('fast_start','valorisation_recommandation')"),beforeOther);
    const pendingBefore=scalar("SELECT COUNT(*) FROM rank_queue WHERE status='pending' AND attempts<5");
    const exhaustedProcessing=scalar("SELECT COUNT(*) FROM rank_queue WHERE status='processing' AND attempts>=5");
    assert.ok(exhaustedProcessing>0,'the production copy includes unrecoverable leased jobs');
    assert.ok((await mod.exports.processRankQueue(queueDb)).processed>=1,'fresh pending members proceed ahead of stale claims');
    assert.ok(scalar("SELECT COUNT(*) FROM rank_queue WHERE status='pending' AND attempts<5")<pendingBefore);
    assert.equal(scalar("SELECT COUNT(*) FROM rank_queue WHERE status='processing' AND attempts>=5"),0,
      'exhausted stale leases become pending for human review without being retried');
    queue.close();
    console.log('Fresh queue clone: targeted T07 award, idempotence and pending-first scheduling: PASS');
  }
  if (process.env.LEADERSHIP_FOCUS_SNAPSHOT) {
    // Current production data is read into memory; never export this mutated clone.
    const focus = new SQL.Database(new Uint8Array(fs.readFileSync(process.env.LEADERSHIP_FOCUS_SNAPSHOT)));
    focus.run('PRAGMA foreign_keys=ON');
    const focusDb=makeDb(focus);
    const scalar=q=>focus.exec(q)[0].values[0][0];
    const target=scalar("SELECT id FROM members WHERE unique_id='LDR984970'");
    const sponsor=scalar("SELECT id FROM members WHERE unique_id='LDR717468'");
    const targetWallet=scalar(`SELECT pending_balance FROM wallets WHERE member_id='${target}'`);
    const sponsorWallet=scalar(`SELECT pending_balance FROM wallets WHERE member_id='${sponsor}'`);
    const baseCommissions=scalar('SELECT COUNT(*) FROM commissions');
    const baseVR=scalar("SELECT COUNT(*) FROM commissions WHERE type IN ('valorisation_recommandation','fast_start')");
    const member=await focusDb.prepare('SELECT * FROM members WHERE id=?').bind(target).first();
    assert.equal(await checkMonthlyQualification(focusDb,target,member,'2026-10'),'Administrator');
    const priorAwards=scalar(`SELECT COUNT(*) FROM commissions WHERE member_id='${target}' AND type='prime_leadership'`);
    const priorRay=scalar(`SELECT COALESCE(SUM(amount),0) FROM commissions WHERE member_id='${sponsor}' AND type='bonus_rayonnement' AND source_member_id='${target}' AND period='2026-10'`);
    assert.ok(priorAwards===0 || priorAwards===1,'the clone contains no duplicate Leadership awards');
    const result=await mod.exports.processRankQueue(focusDb,target);
    console.log('Focused clone rank result:',JSON.stringify(result));
    if (result.failed) {
      console.log('Focused clone error:',scalar(`SELECT last_error FROM rank_queue WHERE member_id='${target}' AND status='pending' ORDER BY created_at DESC LIMIT 1`));
    }
    assert.deepEqual(result,{processed:1,failed:0},'targeted rank retry completes successfully');
    assert.equal(scalar(`SELECT COUNT(*) FROM leadership_immediate_awards WHERE member_id='${target}' AND status='completed'`),1);
    assert.equal(scalar(`SELECT COUNT(*) FROM commissions WHERE member_id='${target}' AND type='prime_leadership' AND amount=50 AND status='pending'`),1);
    assert.equal(scalar(`SELECT COUNT(*) FROM pending_wallet_entries WHERE member_id='${target}' AND commission_type='prime_leadership' AND total_amount=50 AND status='pending_release'`),1);
    assert.equal(scalar(`SELECT pending_balance FROM wallets WHERE member_id='${target}'`),targetWallet+(priorAwards ? 0 : 50));
    assert.equal(scalar(`SELECT COUNT(*) FROM wallet_transactions WHERE member_id='${target}' AND transaction_type='prime_leadership' AND amount=50`),1);
    assert.equal(scalar("SELECT COUNT(*) FROM commissions WHERE type IN ('valorisation_recommandation','fast_start')"),baseVR);
    assert.ok(scalar('SELECT COUNT(*) FROM commissions')>=baseCommissions+(priorAwards ? 0 : 1));
    const sponsorBonus=scalar(`SELECT COALESCE(SUM(amount),0) FROM commissions WHERE member_id='${sponsor}' AND type='bonus_rayonnement' AND source_member_id='${target}' AND period='2026-10'`);
    assert.equal(sponsorBonus,5,'direct Administrator award produces 10 percent Rayonnement');
    assert.equal(scalar(`SELECT pending_balance FROM wallets WHERE member_id='${sponsor}'`),sponsorWallet+5-priorRay);
    assert.deepEqual(await mod.exports.processRankQueue(focusDb,target),{processed:0,failed:0});
    assert.equal(scalar(`SELECT pending_balance FROM wallets WHERE member_id='${target}'`),targetWallet+(priorAwards ? 0 : 50));
    assert.equal(scalar(`SELECT pending_balance FROM wallets WHERE member_id='${sponsor}'`),sponsorWallet+5-priorRay);
    focus.close();
    console.log('Focused clone target and sponsor award idempotence: PASS');
  }
  console.log('Leadership monthly isolated tests: PASS (including targeted lifetime/monthly BV threshold migration)');
}
main().catch(e=>{console.error(e);process.exitCode=1});
