import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';

const root = new URL('../workflows/', import.meta.url);
const files = (await readdir(root)).filter(name => name.endsWith('.json')).sort();
const workflows = await Promise.all(files.map(async name => ({
  name,
  value: JSON.parse(await readFile(new URL(name, root), 'utf8')),
})));

test('exports are inactive, credential-free and contain no secret-looking values', () => {
  assert.ok(workflows.some(({ name }) => name === 'v1-039-application-follow-up.json'));
  for (const { name, value } of workflows) {
    assert.equal(value.active, false, name);
    const serialized = JSON.stringify(value);
    assert.doesNotMatch(serialized, /(?:password|api[_-]?key|private[_-]?key)\s*["':=]+\s*(?!\$env)/iu);
    assert.doesNotMatch(serialized, /Bearer\s+(?!\{\{\s*\$env)[A-Za-z0-9._-]{16,}/u);
    for (const node of value.nodes) {
      for (const credential of Object.values(node.credentials ?? {})) {
        assert.deepEqual(Object.keys(credential), ['name']);
        assert.match(credential.name, /^CAREEROS_[A-Z_]+$/u);
      }
    }
  }
});

test('follow-up uses private ingress, preserves user authorization and disables execution data retention', () => {
  const { value } = workflows.find(({ name }) => name === 'v1-039-application-follow-up.json');
  const [trigger] = value.nodes;
  assert.equal(trigger.parameters.authentication, 'headerAuth');
  assert.equal(trigger.credentials.httpHeaderAuth.name, 'CAREEROS_FOLLOW_UP_INGRESS');
  const request = value.nodes.find(node => node.type === 'n8n-nodes-base.httpRequest');
  assert.match(request.parameters.jsonHeaders, /headers\.authorization/u);
  assert.equal(request.parameters.method, 'POST');
  assert.equal(request.parameters.sendBody, true);
  assert.equal(request.parameters.contentType, 'raw');
  assert.equal(request.parameters.rawContentType, 'application/json');
  assert.equal(request.parameters.body, '={{ JSON.stringify($json.payload) }}');
  assert.equal(request.parameters.options.redirect.redirect.followRedirects, false);
  assert.equal(value.settings.saveDataErrorExecution, 'none');
  assert.equal(value.settings.saveDataSuccessExecution, 'none');
  assert.equal(value.settings.saveManualExecutions, false);
  assert.equal(value.settings.saveExecutionProgress, false);
});

test('profile projection validates the versioned event before forwarding it', () => {
  const workflow = workflows.find(item => item.name.includes('profile-search')).value;
  const types = workflow.nodes.map(node => node.type);
  assert.deepEqual(types, [
    'n8n-nodes-base.rabbitmqTrigger', 'n8n-nodes-base.code', 'n8n-nodes-base.httpRequest',
  ]);
  const request = workflow.nodes.at(-1);
  assert.equal(request.parameters.url.endsWith('/v1/internal/discovery/search-snapshots'), true);
  assert.equal(request.retryOnFail, true);
  assert.equal(request.maxTries, 4);
  assert.match(request.parameters.body, /JSON\.stringify\(\$json\)/u);

  const [trigger, code] = workflow.nodes;
  assert.equal(trigger.parameters.options.assertQueue, false);
  assert.equal(trigger.parameters.options.onlyContent, true);
  assert.equal(trigger.parameters.options.acknowledge, 'executionFinishesSuccessfully');
  const validate = new Function('$json', code.parameters.jsCode);
  const profile = {
    eventType: 'profile.match-relevant-change.v1',
    schemaVersion: '1.0',
    eventId: '00000000-0000-4000-8000-000000000057',
    occurredAt: '2026-12-01T10:00:00Z',
    correlationId: 'synthetic-correlation',
    idempotencyKey: 'synthetic-idempotency',
    tenantId: '00000000-0000-4000-8000-000000000001',
    accountId: '00000000-0000-4000-8000-000000000002',
    changedFields: ['skills'],
  };
  assert.deepEqual(validate(profile), []);
  const active = { ...profile, criteriaVersionId: 'synthetic-version', state: 'active',
    schedule: { timezone: 'Europe/Paris' }, searchSignature: { targetRoles: ['Engineer'] } };
  assert.deepEqual(validate(active), [{ json: active }]);
  assert.throws(() => validate({ ...active, schedule: null }), /missing schedule/u);
  assert.throws(() => validate({ ...profile, schemaVersion: '2.0' }), /unsupported profile event/u);
});

test('daily discovery uses stable idempotency, exponential backoff and a minimal DLQ record', () => {
  const workflow = workflows.find(item => item.name.includes('daily-opportunity')).value;
  const attempts = workflow.nodes.filter(node => node.name.startsWith('Run discovery attempt'));
  const waits = workflow.nodes.filter(node => node.type === 'n8n-nodes-base.wait');
  const deadLetter = workflow.nodes.find(node => node.name === 'Publish minimal dead letter');

  assert.equal(attempts.length, 4);
  assert.deepEqual(waits.map(node => node.parameters.amount), [30, 120, 480]);
  assert.ok(attempts.every(node => (
    node.parameters.url.endsWith('/v1/internal/discovery/runs')
    && JSON.stringify(node.parameters).includes('Idempotency-Key')
    && JSON.stringify(node.parameters).includes('X-Correlation-ID')
  )));
  assert.equal(deadLetter.parameters.queue, 'careeros.discovery.run.v1.dlq');
  assert.doesNotMatch(deadLetter.parameters.message, /rawSource|description|contact|token/iu);
  assert.deepEqual(workflow.meta.careeros.retryBackoffSeconds, [30, 120, 480]);
  assert.equal(workflow.settings.saveDataSuccessExecution, 'none');
  assert.equal(workflow.settings.saveDataErrorExecution, 'none');
});

test('Telegram claims delivery before sending and retries only the result write', () => {
  const dispatch = workflows.find(item => item.name.includes('telegram-notifications')).value;
  const linking = workflows.find(item => item.name.includes('telegram-bot-linking')).value;
  const get = (workflow, name) => workflow.nodes.find(node => node.name === name);
  assert.equal(dispatch.nodes[0].credentials.httpHeaderAuth.name, 'CAREEROS_TELEGRAM_DELIVERY_INGRESS');
  assert.equal(linking.nodes[0].credentials.httpHeaderAuth.name, 'CAREEROS_TELEGRAM_BOT_INGRESS');
  for (const workflow of [dispatch, linking]) {
    assert.equal(workflow.settings.saveDataErrorExecution, 'none');
    assert.equal(workflow.settings.saveDataSuccessExecution, 'none');
    assert.equal(workflow.settings.saveManualExecutions, false);
    assert.equal(workflow.settings.saveExecutionProgress, false);
    for (const request of workflow.nodes.filter(node => node.type.endsWith('.httpRequest'))) {
      assert.equal(request.parameters.options.redirect.redirect.followRedirects, false);
    }
  }
  const claim = get(dispatch, 'Claim notification');
  const send = get(dispatch, 'Send Telegram notification');
  const report = get(dispatch, 'Record notification result');
  assert.match(claim.parameters.url, /\/claims/u);
  assert.match(claim.parameters.jsonHeaders, /headers\.authorization/u);
  assert.equal(dispatch.connections['Has new claim'].main[0][0].node, 'Prepare Telegram send');
  assert.equal(dispatch.connections['Prepare Telegram send'].main[0][0].node, send.name);
  assert.match(send.parameters.url, /https:\/\/api\.telegram\.org/u);
  assert.equal(send.retryOnFail, undefined);
  assert.equal(get(linking, 'Send private link code').retryOnFail, undefined);
  assert.equal(report.parameters.options.response.response.neverError, true);
  assert.match(get(dispatch, 'Read recorded result').parameters.jsCode, /reportAttempt < 3/u);
  assert.equal(dispatch.connections['Wait before reporting again'].main[0][0].node, 'Prepare result report');
  assert.equal(dispatch.connections['Wait before next claim'].main[0][0].node, claim.name);
});

test('all workflow connections reference declared nodes', () => {
  for (const { name, value } of workflows) {
    const declared = new Set(value.nodes.map(node => node.name));
    for (const [source, outputs] of Object.entries(value.connections)) {
      assert.ok(declared.has(source), `${name}: missing source ${source}`);
      for (const channel of Object.values(outputs)) {
        for (const branch of channel) {
          for (const edge of branch) assert.ok(declared.has(edge.node), `${name}: ${edge.node}`);
        }
      }
    }
  }
});
