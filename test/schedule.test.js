// isDue and canEverRun, in the server's time zone.
import assert from 'node:assert/strict';
import { isDue, canEverRun } from '../src/schedule.js';

// UTC-7 all year, so the expected times are easy to write.
process.env.TZ = 'America/Fort_Nelson';
let passed = 0;
const ok = (name) => { passed++; console.log(`ok    ${name}`); };
// Local times, written as UTC-7.
const at = (local) => `${local}-07:00`;

assert.ok(isDue({}, at('2026-11-08T03:00:00')));
assert.ok(isDue({ instruction: 'x', context: 'k' }, at('2026-11-08T03:00:00')));
ok('no lists: every hour');

// 2026-11-08 is a Sunday. 22:00 local is 05:00 UTC on Monday the 9th.
const sundayNight = at('2026-11-08T22:00:00');
assert.equal(new Date(sundayNight).toISOString(), '2026-11-09T05:00:00.000Z');
assert.ok(isDue({ hours: [22], weekdays: ['sunday'] }, sundayNight));
assert.ok(!isDue({ hours: [22], weekdays: ['monday'] }, sundayNight));
assert.ok(isDue({ monthDays: [8] }, sundayNight));
assert.ok(!isDue({ monthDays: [9] }, sundayNight));
ok('weekday and day of the month are local, not UTC');

const weekly = { hours: [9], weekdays: ['monday', 'thursday'] };
const days = Array.from({ length: 14 }, (_, i) => at(`2026-11-${String(i + 9).padStart(2, '0')}T09:00:00`));
assert.deepEqual(days.filter((d) => isDue(weekly, d)).map((d) => d.slice(8, 10)), ['09', '12', '16', '19']);
assert.ok(!isDue(weekly, at('2026-11-09T10:00:00')));
ok('weekly: Mondays and Thursdays at 9 only');

const monthly = { hours: [8], monthDays: [1, 15] };
assert.ok(isDue(monthly, at('2026-12-01T08:00:00')));
assert.ok(isDue(monthly, at('2026-12-15T08:00:00')));
assert.ok(!isDue(monthly, at('2026-12-02T08:00:00')));
assert.ok(!isDue(monthly, at('2026-12-01T09:00:00')));
ok('monthly: the 1st and 15th at 8 only');

const yearly = { hours: [8], months: [3], monthDays: [15] };
assert.ok(isDue(yearly, at('2027-03-15T08:00:00')));
assert.ok(!isDue(yearly, at('2027-04-15T08:00:00')));
assert.ok(!isDue(yearly, at('2027-03-16T08:00:00')));
assert.ok(isDue({ hours: [0], months: [1], monthDays: [1] }, at('2027-01-01T00:00:00')));
assert.ok(isDue({ hours: [23], months: [12], monthDays: [31] }, at('2026-12-31T23:00:00')));
ok('yearly, including midnight on New Year and the last hour of the year');

assert.ok(isDue({ weekdays: ['friday'], monthDays: [13] }, at('2026-11-13T12:00:00')));
assert.ok(!isDue({ weekdays: ['friday'], monthDays: [13] }, at('2026-11-20T12:00:00')));
assert.ok(!isDue({ weekdays: ['friday'], monthDays: [13] }, at('2027-01-13T12:00:00')));
ok('weekdays and monthDays together must both match');

assert.ok(!isDue({ monthDays: [31] }, at('2026-11-30T12:00:00')));
assert.ok(isDue({ monthDays: [29], months: [2] }, at('2028-02-29T12:00:00')));
ok('the 31st skips November; February 29 in a leap year');

assert.ok(canEverRun({}));
assert.ok(canEverRun({ monthDays: [31] }));
assert.ok(canEverRun({ months: [2], monthDays: [29] }));
assert.ok(canEverRun({ months: [2, 4], monthDays: [31, 30] }));
assert.ok(!canEverRun({ months: [2], monthDays: [30, 31] }));
assert.ok(!canEverRun({ months: [4, 6, 9, 11], monthDays: [31] }));
ok('canEverRun: only impossible dates are refused');

console.log(`\n${passed} passed`);
