import test from 'node:test';
import assert from 'node:assert/strict';
import { openStore } from '../src/db.js';
import { initialLastRun, isDue, runDueSchedules } from '../src/schedule.js';

const monday9 = { enabled: 1, days: '[1]', time: '09:00', tz: 'Asia/Kolkata', last_run: null };

test('runs on the right day and time in the owner’s zone', () => {
  assert.equal(isDue(monday9, new Date('2027-01-04T03:29:00Z')), false); // 08:59
  assert.equal(isDue(monday9, new Date('2027-01-04T03:30:00Z')), true); // 09:00
  assert.equal(isDue(monday9, new Date('2027-01-05T03:30:00Z')), false); // Tuesday
  assert.equal(isDue({ ...monday9, enabled: 0 }, new Date('2027-01-04T03:30:00Z')), false);
});

test('catches up once after downtime, never twice in a day', () => {
  const store = openStore(':memory:');
  store.run("INSERT INTO schedules (goal, days, time, tz) VALUES ('Posts', '[1]', '09:00', 'Asia/Kolkata')");
  const added = [];
  const engine = { addGoal: (text) => added.push(text) };
  runDueSchedules(store, engine, new Date('2027-01-04T08:00:00Z'));
  runDueSchedules(store, engine, new Date('2027-01-04T09:00:00Z'));
  assert.deepEqual(added, ['Posts']);
  runDueSchedules(store, engine, new Date('2027-01-11T09:00:00Z'));
  assert.equal(added.length, 2);
});

test('a new schedule does not fire for a time already past today', () => {
  const at = new Date('2027-01-04T08:00:00Z');
  assert.equal(initialLastRun('09:00', 'Asia/Kolkata', at), '2027-01-04');
  assert.equal(initialLastRun('20:00', 'Asia/Kolkata', at), null);
});
