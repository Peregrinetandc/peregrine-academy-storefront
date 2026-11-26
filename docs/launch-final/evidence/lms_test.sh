#!/bin/bash
# Isolated LMS migration + behaviour test. Throwaway database; synthetic users only.
S=/mnt/user-data/uploads/LMS-Peregrine/.claude-launch/release/supabase
P="psql -h /tmp -p 5544 -U postgres -q"
$P -c "drop database if exists lms_t" -c "create database lms_t" >/dev/null
D="$P -d lms_t -v ON_ERROR_STOP=1"
$D -f supabase_shim.sql >/dev/null 2>&1
$D -f $S/schema.sql >/dev/null 2>&1 || echo "schema.sql: errors (baseline drift)"
for f in $(ls LMS-Peregrine/migrations/*.sql | awk -F/ 'substr($3,1,14) > "20260416120100"'); do
  if $D -1 -f "$f" >/tmp/m.out 2>&1; then r=ok; else r="FAIL $(grep -m1 ERROR /tmp/m.out | sed 's/.*ERROR: *//' | cut -c1-90)"; fi
  echo "MIGRATION $(basename $f) : $r"
done
$D >/dev/null 2>&1 <<'SQL'
grant select, insert, update, delete on all tables in schema public to anon, authenticated;
grant all on all tables in schema public to service_role;
insert into auth.users(id,email) values
 ('00000000-0000-0000-0000-0000000000a1','instructor@test.invalid'),('00000000-0000-0000-0000-0000000000b1','active@test.invalid'),
 ('00000000-0000-0000-0000-0000000000b2','expired@test.invalid'),('00000000-0000-0000-0000-0000000000b3','legacy@test.invalid'),
 ('00000000-0000-0000-0000-0000000000c1','new@test.invalid');
insert into profiles(id,role) select id,'learner' from auth.users on conflict do nothing;
update profiles set role='instructor' where id='00000000-0000-0000-0000-0000000000a1';
insert into departments(id,name) values ('00000000-0000-0000-0000-00000000d001','Arabic');
insert into courses(id,title,instructor_id,department_id,course_code,price,discount_percent,status)
 values ('23c9297a-a4c2-4237-baa7-244646de1662','Spoken Emirati Arabic','00000000-0000-0000-0000-0000000000a1','00000000-0000-0000-0000-00000000d001','ARB101',4999,30,'published');
insert into modules(course_id,type,title) values ('23c9297a-a4c2-4237-baa7-244646de1662','video','Lesson 1');
insert into module_content(module_id) select id from modules on conflict do nothing;
insert into enrollments(course_id,learner_id,access_expires_at) values
 ('23c9297a-a4c2-4237-baa7-244646de1662','00000000-0000-0000-0000-0000000000b1',now()+interval '365 days'),
 ('23c9297a-a4c2-4237-baa7-244646de1662','00000000-0000-0000-0000-0000000000b2',now()-interval '1 day'),
 ('23c9297a-a4c2-4237-baa7-244646de1662','00000000-0000-0000-0000-0000000000b3',null);
SQL
Q="$P -d lms_t -tA"
C=23c9297a-a4c2-4237-baa7-244646de1662
$Q -1 -f LMS-Peregrine/migrations/20261126120000_restore_approved_course_price.sql >/dev/null 2>&1
echo "CHECK price after migration (expect 1499.00/0): $($Q -c "select price||'/'||discount_percent from courses where id='$C'")"
as() { $Q -c "begin" -c "set local role authenticated" -c "select set_config('request.jwt.claim.sub','$1',true)" -c "$2" -c "commit" 2>&1 | sed -n 2p; }
for u in b1:active b2:expired b3:legacy; do id=00000000-0000-0000-0000-0000000000${u%%:*}
  echo "CHECK ${u#*:} learner content rows: $(as $id 'select count(*) from module_content')"; done
echo "CHECK first grant (expect t|t|f): $($Q -c "select enrollment_id is not null, access_expires_at > now()+interval '364 days', already_granted from grant_storefront_course_access('PRGN-1','00000000-0000-0000-0000-0000000000c1','$C')")"
echo "CHECK replay same order (expect t): $($Q -c "select already_granted from grant_storefront_course_access('PRGN-1','00000000-0000-0000-0000-0000000000c1','$C')")"
echo "CHECK enrollment rows for new user (expect 1): $($Q -c "select count(*) from enrollments where learner_id='00000000-0000-0000-0000-0000000000c1'")"
echo "CHECK same order bound to other user (expect ERROR): $($Q -c "select 1 from grant_storefront_course_access('PRGN-1','00000000-0000-0000-0000-0000000000b1','$C')" 2>&1 | grep -o 'ERROR:.*' | cut -c1-70)"
echo "CHECK expired learner renews (expect t): $($Q -c "select access_expires_at > now()+interval '364 days' from grant_storefront_course_access('PRGN-2','00000000-0000-0000-0000-0000000000b2','$C')")"
echo "CHECK renewed learner content rows (expect 1): $(as 00000000-0000-0000-0000-0000000000b2 'select count(*) from module_content')"
echo "CHECK legacy lifetime enrollment unchanged by purchase (expect t): $($Q -c "select access_expires_at is null from grant_storefront_course_access('PRGN-3','00000000-0000-0000-0000-0000000000b3','$C')")"
echo "CHECK authenticated may not call grant (expect ERROR): $(as 00000000-0000-0000-0000-0000000000c1 "select 1 from grant_storefront_course_access('X','00000000-0000-0000-0000-0000000000c1','$C')" | grep -o 'ERROR:.*' | cut -c1-60)"
echo "CHECK anon reads grants (expect 0 or ERROR): $($Q -c "set role anon" -c "select count(*) from storefront_course_access_grants" 2>&1 | tail -1 | cut -c1-60)"
echo "CHECK learner reads other learners' enrollments (expect 1 = own only): $(as 00000000-0000-0000-0000-0000000000b1 'select count(*) from enrollments')"
