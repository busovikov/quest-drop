import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import worker from './worker.mjs';

const database = new DatabaseSync(':memory:');
database.exec('PRAGMA foreign_keys = ON');
database.exec(readFileSync(new URL('./schema.sql', import.meta.url), 'utf8'));
const insert = database.prepare('INSERT INTO devices VALUES (?, ?, ?)');
insert.run('ABC234', 43212, 43215);
insert.run('XYZ789', 43212, null);
const environment = {
    REGISTRY: {
        prepare(sql) {
            const statement = database.prepare(sql);
            return { bind: (...values) => ({
                first: () => statement.get(...values),
                run: () => ({ meta: statement.run(...values) }),
            }) };
        },
        batch(statements) {
            database.exec('BEGIN');
            try {
                const results = statements.map(statement => statement.run());
                database.exec('COMMIT');
                return results;
            } catch (error) {
                database.exec('ROLLBACK');
                throw error;
            }
        },
    },
};

const request = (path, env = environment) => worker.fetch(new Request(`https://pc-quest.stream${path}`), env);

test('renders both forms and selects the service and port for the same Mac code', async () => {
    for (const [service, port] of [['drop', 43212], ['gs', 43215]]) {
        const form = await request(`/${service}`);
        assert.match(await form.text(), /name="code"/);
        const path = await request(`/${service}/abc234`);
        const query = await request(`/${service}?code=ABC234`);
        for (const response of [path, query]) {
            assert.equal(response.status, 302);
            assert.equal(response.headers.get('location'), `https://mac-abc234.pc-quest.stream:${port}/`);
            assert.equal(response.headers.get('cache-control'), 'no-store');
        }
    }
});

test('keeps collisions and invalid or unavailable destinations from producing redirects', async () => {
    assert.throws(() => insert.run('ABC234', 1, null), /UNIQUE constraint/);
    assert.throws(() => insert.run('ABC235', 65536, null), /CHECK constraint/);
    assert.equal((await request('/drop?code=https%3A%2F%2Fexample.com')).status, 400);
    assert.equal((await request('/drop/AAA222')).status, 404);
    assert.equal((await request('/gs/XYZ789')).status, 503);
    assert.equal((await request('/drop/ABC234', {})).status, 503);
});

test('a registered Mac can create and update only its own DNS record', async t => {
    const key = Buffer.alloc(32, 7);
    const hash = createHash('sha256').update(key).digest('hex');
    database.prepare('INSERT INTO device_keys VALUES (?, ?)').run(hash, 'ABC234');
    const env = { ...environment, CF_DNS_TOKEN: 'test-token', CF_ZONE_ID: 'a'.repeat(32) };
    const name = 'mac-abc234.pc-quest.stream';
    let record;
    const methods = [];
    t.mock.method(globalThis, 'fetch', async (input, options) => {
        const url = new URL(input);
        methods.push(options.method);
        assert.equal(url.hostname, 'api.cloudflare.com');
        assert.equal(options.headers.Authorization, 'Bearer test-token');
        assert.equal(options.redirect, 'manual');
        if (options.method === 'GET') {
            assert.equal(url.searchParams.get('name.exact'), name);
            return Response.json({ success: true, result: record ? [record] : [] });
        }
        const body = JSON.parse(options.body);
        if (options.method === 'POST') {
            assert.equal(body.name, name);
            assert.equal(body.type, 'A');
            record = { id: '1'.repeat(32), ...body };
        } else {
            assert.equal(options.method, 'PATCH');
            assert.equal(url.pathname.split('/').at(-1), record.id);
            assert.equal(body.name, undefined);
            record = { ...record, ...body };
        }
        assert.equal(record.proxied, false);
        assert.equal(record.ttl, 60);
        return Response.json({ success: true, result: record });
    });
    const publish = (body, secret = key) => worker.fetch(new Request('https://pc-quest.stream/api/v1/address', {
        method: 'POST', body, headers: { Authorization: `Bearer ${secret.toString('hex')}` },
    }), env);

    assert.equal((await publish('192.168.1.41', Buffer.alloc(32))).status, 401);
    assert.equal((await publish('8.8.8.8')).status, 400);
    assert.equal((await publish('mac-xyz789.pc-quest.stream')).status, 400);
    assert.deepEqual(methods, []);
    assert.equal((await publish('192.168.1.41')).status, 204);
    assert.equal((await publish('192.168.1.41')).status, 204);
    assert.equal((await publish('10.0.0.7')).status, 204);
    assert.deepEqual(methods, ['GET', 'POST', 'GET', 'GET', 'PATCH']);
    assert.equal(record.content, '10.0.0.7');
    assert.equal((await request('/drop/ABC234')).headers.get('location'), `https://${name}:43212/`);
});

test('a registered Mac sets only its own Gaussian Splatting port', async () => {
    const key = Buffer.alloc(32, 9);
    database.prepare('INSERT INTO devices VALUES (?, ?, ?)').run('GSP234', null, null);
    database.prepare('INSERT INTO device_keys VALUES (?, ?)')
        .run(createHash('sha256').update(key).digest('hex'), 'GSP234');
    const announce = (body, secret = key, headers = {}) => worker.fetch(new Request('https://pc-quest.stream/api/v1/services/gs', {
        method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body),
        headers: { Authorization: `Bearer ${secret.toString('hex')}`, ...headers },
    }), environment);
    const ports = () => database.prepare('SELECT code, gs_port FROM devices WHERE code IN (?, ?) ORDER BY code')
        .all('ABC234', 'GSP234').map(row => `${row.code}:${row.gs_port}`);

    assert.equal((await worker.fetch(new Request('https://pc-quest.stream/api/v1/services/gs', {
        method: 'POST', body: '{"port":43214}',
    }), environment)).status, 401);
    assert.equal((await announce({ port: 43214 }, Buffer.alloc(32, 1))).status, 401);
    for (const port of [80, 65536, 43214.5, '43214', null]) {
        assert.equal((await announce({ port })).status, 400);
    }
    assert.equal((await announce('{"port":')).status, 400);
    assert.equal((await announce(`{"port":43214,"pad":"${'x'.repeat(600)}"}`)).status, 400);
    assert.equal((await request('/gs/GSP234')).status, 503);

    assert.equal((await announce({ port: 43214 })).status, 204);
    assert.equal((await announce({ port: 43214 })).status, 204);
    assert.deepEqual(ports(), ['ABC234:43215', 'GSP234:43214']);
    assert.equal((await request('/gs/gsp234')).headers.get('location'), 'https://mac-gsp234.pc-quest.stream:43214/');
    assert.equal((await announce({ port: 43216 })).status, 204);
    assert.equal((await request('/gs/GSP234')).headers.get('location'), 'https://mac-gsp234.pc-quest.stream:43216/');
    assert.equal((await request('/drop/GSP234')).status, 503);
});

test('a renewal key can write and clean up only its own ACME challenge', async t => {
    const key = Buffer.alloc(32, 8);
    const hash = createHash('sha256').update(key).digest('hex');
    database.prepare('INSERT INTO certificate_keys VALUES (?, ?)').run(hash, 'ABC234');
    const env = { ...environment, CF_DNS_TOKEN: 'test-token', CF_ZONE_ID: 'a'.repeat(32) };
    const name = '_acme-challenge.mac-abc234.pc-quest.stream';
    const value = 'a'.repeat(43);
    const other = { id: '2'.repeat(32), type: 'TXT', name, content: 'b'.repeat(43) };
    const records = [other];
    let reads = 0;
    t.mock.method(globalThis, 'fetch', async (input, options) => {
        const url = new URL(input);
        if (options.method === 'GET') {
            reads += 1;
            assert.equal(url.searchParams.get('name.exact'), name);
            assert.equal(url.searchParams.get('type'), 'TXT');
            return Response.json({ success: true, result: records });
        }
        if (options.method === 'POST') {
            assert.deepEqual(JSON.parse(options.body), { type: 'TXT', name, content: value, ttl: 60 });
            records.push({ id: '1'.repeat(32), type: 'TXT', name, content: `"${value}"` });
        } else {
            assert.equal(options.method, 'DELETE');
            assert.equal(url.pathname.split('/').at(-1), '1'.repeat(32));
            records.splice(1, 1);
        }
        return Response.json({ success: true });
    });
    const challenge = (action, fqdn = `${name}.`, secret = key) => worker.fetch(
        new Request(`https://pc-quest.stream/api/v1/acme/${action}`, {
            method: 'POST', body: JSON.stringify({ fqdn, value }),
            headers: { Authorization: `Basic ${Buffer.from(`pc-quest:${secret.toString('hex')}`).toString('base64')}` },
        }), env,
    );

    assert.equal((await challenge('present', '_acme-challenge.pc-quest.stream.')).status, 400);
    assert.equal((await challenge('present', '_acme-challenge.mac-xyz789.pc-quest.stream.')).status, 400);
    assert.equal((await challenge('present', `${name}.`, Buffer.alloc(32, 7))).status, 401);
    assert.equal(reads, 0);
    assert.equal((await challenge('present')).status, 204);
    assert.equal((await challenge('present')).status, 204);
    assert.equal(records.length, 2);
    assert.equal((await challenge('cleanup')).status, 204);
    assert.equal((await challenge('cleanup')).status, 204);
    assert.deepEqual(records, [other]);
});

test('invitations require an authorized Mac and enroll one stable identity', async () => {
    const env = { ...environment, CF_DNS_TOKEN: 'test-token', CF_ZONE_ID: 'a'.repeat(32) };
    const owner = Buffer.alloc(32, 11);
    insert.run('PWN234', 43212, null);
    const hash = value => createHash('sha256').update(value).digest('hex');
    database.prepare('INSERT INTO device_keys VALUES (?, ?)').run(hash(owner), 'PWN234');
    const post = (path, secret, value) => worker.fetch(new Request(`https://pc-quest.stream/api/v1/${path}`, {
        method: 'POST', headers: { Authorization: `Bearer ${secret.toString('hex')}` }, body: value && JSON.stringify(value),
    }), env);
    assert.equal((await post('invites', owner)).status, 403);
    database.prepare('INSERT INTO enrollment_admins VALUES (?)').run('PWN234');
    const invitation = await post('invites', owner);
    assert.equal(invitation.status, 200);
    assert.equal(invitation.headers.get('cache-control'), 'no-store');
    const { token } = await invitation.json();
    assert.match(token, /^[0-9a-f]{32}$/);
    assert.ok(database.prepare('SELECT expires FROM enrollment_invites WHERE token_hash = ?').get(hash(Buffer.from(token, 'hex'))));
    const key = Buffer.alloc(32, 12);
    const certificate = Buffer.alloc(32, 13);
    const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    const collision = Array.from(Buffer.from(hash(key), 'hex').subarray(0, 6), byte => alphabet[byte & 31]).join('');
    insert.run(collision, null, null);

    const payload = { token, certificateKey: certificate.toString('hex') };
    const enrolled = await post('enroll', key, payload);
    assert.equal(enrolled.status, 200);
    const { code } = await enrolled.json();
    assert.notEqual(code, collision);
    assert.equal(database.prepare('SELECT code FROM device_keys WHERE key_hash = ?').get(hash(key)).code, code);
    assert.equal(database.prepare('SELECT code FROM certificate_keys WHERE key_hash = ?').get(hash(certificate)).code, code);
    assert.equal(await (await post('enroll', key, { ...payload, token: '' })).json().then(value => value.code), code);
    assert.equal((await post('enroll', Buffer.alloc(32, 14), payload)).status, 403);
    assert.equal((await post('invites', key)).status, 403);
    assert.equal((await request(`/drop/${code}`)).status, 503);
});
