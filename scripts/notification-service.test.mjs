import test from 'node:test';
import assert from 'node:assert/strict';
import { createLineNotificationService } from '../lib/notification-service.js';
import { createNotificationWorkflows } from '../lib/notification-workflows.js';

const RECIPIENT = `U${'a'.repeat(32)}`;

class Query {
  constructor(store, operation, values = null) {
    this.store = store;
    this.operation = operation;
    this.values = values;
    this.filters = [];
    this.ignoreDuplicates = false;
    this.returnRows = false;
    this.head = false;
    this.rowLimit = Infinity;
  }

  select(_columns, options = {}) { this.returnRows = true; this.head = options.head === true; return this; }
  eq(column, value) { this.filters.push(row => row[column] === value); return this; }
  in(column, values) { this.filters.push(row => values.includes(row[column])); return this; }
  lte(column, value) { this.filters.push(row => row[column] != null && row[column] <= value); return this; }
  lt(column, value) { this.filters.push(row => row[column] != null && row[column] < value); return this; }
  is(column, value) { this.filters.push(row => row[column] === value); return this; }
  order() { return this; }
  limit(value) { this.rowLimit = value; return this; }
  upsert(values, options = {}) { this.operation = 'upsert'; this.values = values; this.ignoreDuplicates = options.ignoreDuplicates; return this; }
  update(values) { this.operation = 'update'; this.values = values; return this; }
  single() { return this.execute(true, true); }
  maybeSingle() { return this.execute(true, false); }
  then(resolve, reject) { return this.execute(false).then(resolve, reject); }

  matching() {
    return this.store.rows.filter(row => this.filters.every(filter => filter(row)));
  }

  async execute(single, required = false) {
    if (this.store.readError) return { data: null, error: this.store.readError };
    if (this.operation === 'upsert') {
      const duplicate = this.store.rows.find(row => row.channel === this.values.channel && row.event_key === this.values.event_key && row.recipient === this.values.recipient);
      if (duplicate && this.ignoreDuplicates) return { data: null, error: null };
      const row = { id: this.store.nextId++, attempts: [], provider_response: {}, created_at: new Date().toISOString(), updated_at: new Date().toISOString(), ...structuredClone(this.values) };
      this.store.rows.push(row);
      return { data: structuredClone(row), error: null };
    }
    if (this.operation === 'update') {
      if (this.store.failUpdates) return { data: null, error: new Error('Update unavailable') };
      const rows = this.matching();
      for (const row of rows) Object.assign(row, structuredClone(this.values));
      const data = single ? (rows[0] || null) : this.returnRows ? rows : null;
      return required && !data ? { data: null, error: new Error('Expected one row') } : { data: structuredClone(data), error: null };
    }
    const rows = this.matching().slice(0, this.rowLimit).map(row => structuredClone(row));
    if (this.head) return { data: null, count: rows.length, error: null };
    const data = single ? (rows[0] || null) : rows;
    return required && !data ? { data: null, error: new Error('Expected one row') } : { data, error: null };
  }
}

class FakeSupabase {
  constructor() {
    this.rows = [];
    this.nextId = 1;
    this.tables = {};
  }
  from(table) {
    if (this.tables[table]) return new Query({ rows: this.tables[table], readError: this.failedRead === table && { code: 'offline' } }, 'select');
    assert.equal(table, 'notification_log');
    return new Query(this, 'select');
  }
}

function response(status, body = {}, headers = {}) {
  return new Response(JSON.stringify(body), { status, headers });
}

function serviceWith(responses, options = {}) {
  const supabase = new FakeSupabase();
  let calls = 0;
  const fetchImpl = async () => {
    const current = responses[Math.min(calls, responses.length - 1)];
    calls += 1;
    if (current instanceof Error) throw current;
    return current.clone();
  };
  const service = createLineNotificationService({
    supabase,
    channelAccessToken: 'test-channel-token',
    fallbackAdminUserId: RECIPIENT,
    fetchImpl,
    maxAttempts: options.maxAttempts || 5,
    inlineAttempts: options.inlineAttempts || 3,
    requestTimeoutMs: 1000,
  });
  return { service, supabase, calls: () => calls };
}

function messageInput(eventKey = 'issue-approved:101') {
  return { recipient: RECIPIENT, messages: [{ type: 'text', text: 'test' }], eventKey };
}

test('cron delivers due pending and stale processing entries and keeps future entries queued', async () => {
  const fixture = serviceWith([response(200)]);
  for (const key of ['pending-due', 'pending-unscheduled', 'stale', 'future']) {
    await fixture.service.send(messageInput(key));
  }
  const [pending, unscheduled, stale, future] = fixture.supabase.rows;
  const longAgo = new Date(Date.now() - 30 * 60_000).toISOString();
  Object.assign(pending, { status: 'pending', next_attempt_at: longAgo, attempt_count: 0 });
  Object.assign(unscheduled, { status: 'pending', next_attempt_at: null, attempt_count: 0 });
  Object.assign(stale, { status: 'processing', updated_at: longAgo });
  Object.assign(future, { status: 'retry_scheduled', next_attempt_at: new Date(Date.now() + 60_000).toISOString() });

  const result = await fixture.service.retryDue();
  assert.equal(result.recovered, 1);
  assert.equal(result.processed, 3);
  assert.equal(result.sent, 3);
  assert.equal(result.overdue, 0);
  assert.equal(future.status, 'retry_scheduled');
  assert.equal((await fixture.service.retryDue()).processed, 0);
});

test('cron surfaces a failed recovery write', async () => {
  const fixture = serviceWith([response(200)]);
  fixture.supabase.failUpdates = true;
  await assert.rejects(fixture.service.retryDue(), /Update unavailable/);
});

test('retries retryable LINE response and records the accepted request', async () => {
  const fixture = serviceWith([
    response(500, { message: 'temporary' }),
    response(200, {}, { 'x-line-request-id': 'req-123' }),
  ]);
  const result = await fixture.service.send(messageInput());
  assert.equal(result.sent, true);
  assert.equal(result.status, 'sent');
  assert.equal(result.attemptCount, 2);
  assert.equal(result.requestId, 'req-123');
  assert.equal(fixture.calls(), 2);
  assert.equal(fixture.supabase.rows[0].attempts.length, 2);
});

test('uses the durable event key idempotently and does not send twice', async () => {
  const fixture = serviceWith([response(200, {}, { 'x-line-request-id': 'req-once' })]);
  const first = await fixture.service.send(messageInput());
  const second = await fixture.service.send(messageInput());
  assert.equal(first.sent, true);
  assert.equal(second.sent, true);
  assert.equal(second.idempotent, true);
  assert.equal(fixture.calls(), 1);
});

test('does not retry a permanent 400 response', async () => {
  const fixture = serviceWith([response(400, { message: 'invalid recipient' })]);
  const result = await fixture.service.send(messageInput('issue-rejected:102'));
  assert.equal(result.sent, false);
  assert.equal(result.status, 'failed');
  assert.equal(result.providerStatus, 400);
  assert.equal(result.attemptCount, 1);
  assert.equal(fixture.calls(), 1);
});

test('schedules a later retry after inline network retries are exhausted', async () => {
  const fixture = serviceWith([new Error('network down')]);
  const result = await fixture.service.send(messageInput('loan-created-user:103'));
  assert.equal(result.sent, false);
  assert.equal(result.status, 'retry_scheduled');
  assert.equal(result.attemptCount, 3);
  assert.ok(result.nextRetryAt);
  assert.equal(fixture.calls(), 3);
});

test('treats LINE 409 retry-key response as an accepted duplicate', async () => {
  const fixture = serviceWith([response(409, {}, { 'x-line-accepted-request-id': 'accepted-123' })]);
  const result = await fixture.service.send(messageInput('issue-received-admin:104'));
  assert.equal(result.sent, true);
  assert.equal(result.status, 'duplicate');
  assert.equal(result.duplicatePrevented, true);
  assert.equal(result.requestId, 'accepted-123');
});

const APPLICANT = `U${'b'.repeat(32)}`;
const OTHER_ADMIN = `U${'c'.repeat(32)}`;

function registrationFixture(responses = [response(200)]) {
  const fixture = serviceWith(responses);
  const registration = {
    id: '71', revision: 1, line_user_id: APPLICANT, status: 'pending',
    employee_name: 'QA Employee', department: 'SHE',
  };
  const recipients = [{ line_user_id: RECIPIENT, enabled: true, topics: ['system'] }];
  fixture.supabase.tables.ppe_employee_registrations = [registration];
  fixture.supabase.tables.notification_recipients = recipients;
  const workflows = createNotificationWorkflows({
    supabase: fixture.supabase, notificationService: fixture.service,
    liffId: 'qa-liff', fallbackAdminUserId: RECIPIENT,
  });
  return { ...fixture, registration, recipients, workflows, notify: () => workflows.notifyEmployeeRegistration(APPLICANT) };
}

test('pending registration sends one admin Flex per recipient and revision, including a corrected request', async () => {
  const { notify, registration, recipients, calls, supabase, workflows } = registrationFixture();
  recipients.push(
    { line_user_id: OTHER_ADMIN, enabled: true, topics: ['all'] },
    { line_user_id: `U${'d'.repeat(32)}`, enabled: true, topics: ['loan'] },
    { line_user_id: `U${'e'.repeat(32)}`, enabled: false, topics: ['system'] },
  );
  await workflows.notifyEmployeeRegistration(OTHER_ADMIN);
  assert.equal(calls(), 0);
  await Promise.all([notify(), notify()]);
  assert.equal(calls(), 2);
  assert.deepEqual(supabase.rows.map(row => row.recipient), [RECIPIENT, OTHER_ADMIN]);
  const [log] = supabase.rows;
  assert.equal(log.event_key, 'employee-registration-admin:71:1');
  assert.equal(log.entity_type, 'ppe_employee_registrations');
  assert.equal(log.entity_id, '71');
  assert.deepEqual(log.payload.metadata, { revision: 1, audience: 'admin', topic: 'system' });
  const [message] = log.payload.messages;
  assert.equal(message.type, 'flex');
  assert.equal(message.contents.footer.contents[0].action.uri, 'https://liff.line.me/qa-liff?module=employeeApprovals');
  assert.match(JSON.stringify(message), /QA Employee/);
  assert.match(JSON.stringify(message), /SHE/);
  assert.ok(!JSON.stringify(log).includes(APPLICANT));
  registration.status = 'rejected';
  await notify();
  assert.equal(calls(), 2);
  Object.assign(registration, { revision: 2, status: 'pending', employee_name: 'Corrected' });
  await notify();
  assert.equal(calls(), 4);
  assert.equal(supabase.rows[2].event_key, 'employee-registration-admin:71:2');
  assert.match(JSON.stringify(supabase.rows[2].payload), /Corrected/);
});

test('registration respects a disabled fallback admin and uses the fallback when no recipients exist', async () => {
  const { notify, recipients, workflows, calls, supabase } = registrationFixture();
  recipients[0].enabled = false;
  assert.deepEqual(await workflows.getAdminRecipients('system'), []);
  recipients.length = 0;
  await notify();
  assert.equal(calls(), 1);
  assert.equal(supabase.rows[0].recipient, RECIPIENT);
});

test('registration suppresses a queued delivery after an admin disables or unsubscribes', async () => {
  for (const changes of [{ enabled: false }, { topics: ['loan'] }]) {
    const { notify, recipients, calls, supabase, service } = registrationFixture([response(503), response(200)]);
    await notify();
    Object.assign(recipients[0], changes);
    const result = await service.retryById(supabase.rows[0].id);
    assert.equal(result.status, 'skipped');
    assert.equal(result.reason, 'recipient_no_longer_subscribed');
    assert.equal(calls(), 1);
  }
});

test('registration never sends to the fallback when recipient settings cannot be verified', async () => {
  const { notify, calls, supabase, service } = registrationFixture([response(503), response(200)]);
  supabase.failedRead = 'notification_recipients';
  await assert.rejects(notify(), /Recipient preferences unavailable/);
  assert.equal(calls(), 0);
  supabase.failedRead = null;
  await notify();
  const [log] = supabase.rows;
  for (const table of ['notification_recipients', 'ppe_employee_registrations']) {
    supabase.failedRead = table;
    const result = await service.retryById(log.id);
    assert.equal(result.status, 'retry_scheduled');
    assert.equal(calls(), 1);
  }
  supabase.failedRead = null;
  assert.equal((await service.retryById(log.id)).status, 'sent');
  assert.equal(calls(), 2);
});

test('registration queues transient failures after one attempt and retries only the current pending revision', async () => {
  for (const state of ['pending', 'approved', 'revised']) {
    const { notify, registration, calls, supabase, service } = registrationFixture([response(503), response(200)]);
    await notify();
    const [log] = supabase.rows;
    assert.equal(calls(), 1);
    assert.equal(log.status, 'retry_scheduled');
    if (state === 'approved') registration.status = 'approved';
    if (state === 'revised') registration.revision++;
    log.next_attempt_at = new Date(0).toISOString();
    await service.retryDue();
    assert.equal(log.status, state === 'pending' ? 'sent' : 'skipped');
    await service.retryById(log.id);
    assert.equal(calls(), state === 'pending' ? 2 : 1);
  }
});
