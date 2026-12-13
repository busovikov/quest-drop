const domain = 'pc-quest.stream';
const codePattern = /^[A-HJ-NP-Z2-9]{6}$/;
const services = { drop: 'QuestDrop', gs: 'Gaussian Splatting' };

const macHostname = code => `mac-${code.toLowerCase()}.${domain}`;
const apiStatus = (status, headers = {}) => new Response(null, { status, headers: { ...headers, 'Cache-Control': 'no-store' } });
const privateJSON = data => Response.json(data, { headers: { 'Cache-Control': 'no-store' } });
const keyPattern = /^[0-9a-f]{64}$/;
const bearerKey = request => /^Bearer ([0-9a-f]{64})$/.exec(request.headers.get('Authorization') ?? '')?.[1];
const hex = bytes => Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');

class DNSAPIError extends Error {
    constructor(method, status, code) {
        super('DNS request failed');
        this.diagnostic = `${method}/${status}/${Number.isSafeInteger(code) ? code : 0}`;
    }
}

async function readText(request, limit) {
    const reader = request.body?.getReader();
    if (!reader) return null;
    const bytes = new Uint8Array(limit);
    let length = 0;
    while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (length + value.length > bytes.length) {
            await reader.cancel();
            return null;
        }
        bytes.set(value, length);
        length += value.length;
    }
    return new TextDecoder().decode(bytes.subarray(0, length));
}

async function readPrivateIPv4(request) {
    const address = await readText(request, 15);
    if (address === null) return null;
    const octets = address.split('.');
    if (octets.length !== 4 || !octets.every(octet => /^(0|[1-9][0-9]{0,2})$/.test(octet) && Number(octet) <= 255)) {
        return null;
    }
    const [first, second] = octets.map(Number);
    return first === 10 || (first === 192 && second === 168) || (first === 172 && second >= 16 && second <= 31)
        ? address : null;
}

async function readJSON(request) {
    try { return JSON.parse(await readText(request, 512)); }
    catch { return null; }
}

async function cloudflareDNS(env, url, method, data) {
    const response = await fetch(url, {
        method, redirect: 'manual',
        headers: { Authorization: `Bearer ${env.CF_DNS_TOKEN}`, 'Content-Type': 'application/json' },
        body: data === undefined ? undefined : JSON.stringify(data),
    });
    const result = await response.json().catch(() => null);
    if (!response.ok || !result?.success) throw new DNSAPIError(method, response.status, result?.errors?.[0]?.code);
    return result.result;
}

function dnsRecordsURL(env) {
    if (!env.REGISTRY || !env.CF_DNS_TOKEN || !/^[0-9a-f]{32}$/.test(env.CF_ZONE_ID ?? '')) return null;
    return `https://api.cloudflare.com/client/v4/zones/${env.CF_ZONE_ID}/dns_records`;
}

async function keyDigest(key) {
    const secret = Uint8Array.from(key.match(/../g), byte => Number.parseInt(byte, 16));
    return new Uint8Array(await crypto.subtle.digest('SHA-256', secret));
}

async function deviceCode(registry, key, query) {
    const device = await registry.prepare(query).bind(hex(await keyDigest(key))).first();
    return device && codePattern.test(device.code) ? device.code : null;
}

async function findDNSRecords(env, recordsURL, type, name) {
    const lookup = new URL(recordsURL);
    lookup.search = new URLSearchParams({ type, 'name.exact': name });
    const results = await cloudflareDNS(env, lookup, 'GET');
    return results.filter(record => record.type === type && record.name === name);
}

function dnsFailure(error) {
    const diagnostic = error instanceof DNSAPIError ? error.diagnostic : 'unavailable';
    return apiStatus(502, { 'X-PCQuest-DNS-Status': diagnostic });
}

async function publishAddress(request, env) {
    const key = bearerKey(request);
    if (!key) return apiStatus(401);
    const recordsURL = dnsRecordsURL(env);
    if (!recordsURL) return apiStatus(503);
    const code = await deviceCode(env.REGISTRY, key, 'SELECT code FROM device_keys WHERE key_hash = ?');
    if (!code) return apiStatus(401);
    const address = await readPrivateIPv4(request);
    if (!address) return apiStatus(400);

    const name = macHostname(code);
    try {
        const records = await findDNSRecords(env, recordsURL, 'A', name);
        if (records.length > 1) return apiStatus(409);
        const record = records[0];
        const data = { content: address, ttl: 60, proxied: false };
        if (!record) {
            await cloudflareDNS(env, recordsURL, 'POST', { ...data, type: 'A', name });
        } else if (record.content !== address || record.ttl !== data.ttl || record.proxied !== false) {
            if (!/^[0-9a-f]{32}$/.test(record.id)) return apiStatus(502);
            await cloudflareDNS(env, `${recordsURL}/${record.id}`, 'PATCH', data);
        }
        if (request.headers.get('PCQuest-Drop-Ready') === '1') {
            await env.REGISTRY.prepare('UPDATE devices SET drop_port = 43212 WHERE code = ? AND drop_port IS NULL')
                .bind(code).run();
        }
    } catch (error) {
        return dnsFailure(error);
    }
    return apiStatus(204);
}

// A registered Mac announces the HTTPS port of its Gaussian Splatting server. Like the
// address, it changes only the row of the code that its installation key belongs to.
async function publishServicePort(request, env) {
    const key = bearerKey(request);
    if (!key) return apiStatus(401);
    if (!env.REGISTRY) return apiStatus(503);
    const code = await deviceCode(env.REGISTRY, key, 'SELECT code FROM device_keys WHERE key_hash = ?');
    if (!code) return apiStatus(401);
    const port = (await readJSON(request))?.port;
    if (!Number.isInteger(port) || port < 1024 || port > 65535) return apiStatus(400);
    await env.REGISTRY.prepare('UPDATE devices SET gs_port = ? WHERE code = ? AND gs_port IS NOT ?')
        .bind(port, code, port).run();
    return apiStatus(204);
}

function renewalKey(request) {
    const authorization = request.headers.get('Authorization') ?? '';
    const match = /^Basic ([A-Za-z0-9+/]{98}==)$/.exec(authorization);
    if (!match) return null;
    try {
        return /^pc-quest:([0-9a-f]{64})$/.exec(atob(match[1]))?.[1] ?? null;
    } catch {
        return null;
    }
}

async function certificateChallenge(request, env, present) {
    const key = renewalKey(request);
    if (!key) return apiStatus(401);
    const recordsURL = dnsRecordsURL(env);
    if (!recordsURL) return apiStatus(503);
    const code = await deviceCode(env.REGISTRY, key, 'SELECT code FROM certificate_keys WHERE key_hash = ?');
    if (!code) return apiStatus(401);

    const name = `_acme-challenge.${macHostname(code)}`;
    const challenge = await readJSON(request);
    if ((challenge?.fqdn !== name && challenge?.fqdn !== `${name}.`) ||
        typeof challenge.value !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(challenge.value)) return apiStatus(400);

    const { value } = challenge;
    try {
        const records = await findDNSRecords(env, recordsURL, 'TXT', name);
        const matching = records.filter(record => record.content === value || record.content === `"${value}"`);
        if (present && matching.length === 0) {
            await cloudflareDNS(env, recordsURL, 'POST', { type: 'TXT', name, content: value, ttl: 60 });
        } else if (!present) {
            for (const record of matching) {
                if (!/^[0-9a-f]{32}$/.test(record.id)) return apiStatus(502);
                await cloudflareDNS(env, `${recordsURL}/${record.id}`, 'DELETE');
            }
        }
    } catch (error) {
        return dnsFailure(error);
    }
    return apiStatus(204);
}

async function newInvite(request, env) {
    const key = bearerKey(request);
    if (!key) return apiStatus(401);
    if (!dnsRecordsURL(env)) return apiStatus(503);
    const registry = env.REGISTRY;
    const admin = await deviceCode(registry, key,
        'SELECT code FROM enrollment_admins JOIN device_keys USING (code) WHERE key_hash = ?');
    if (!admin) return apiStatus(403);
    const token = hex(crypto.getRandomValues(new Uint8Array(16)));
    const now = Math.floor(Date.now() / 1000);
    await registry.batch([
        registry.prepare('DELETE FROM enrollment_invites WHERE expires <= ?').bind(now),
        registry.prepare('INSERT INTO enrollment_invites VALUES (?, ?)').bind(hex(await keyDigest(token)), now + 1800),
    ]);
    return privateJSON({ token });
}

async function enrollment(request, env) {
    const key = bearerKey(request);
    if (!key) return apiStatus(401);
    if (!dnsRecordsURL(env)) return apiStatus(503);
    const body = await readJSON(request);
    if (typeof body?.certificateKey !== 'string' || !keyPattern.test(body.certificateKey) || key === body.certificateKey) {
        return apiStatus(400);
    }
    const registry = env.REGISTRY;
    let digest = await keyDigest(key);
    const deviceHash = hex(digest);
    const certificateHash = hex(await keyDigest(body.certificateKey));
    const registration = registry.prepare('SELECT code FROM device_keys JOIN certificate_keys USING (code) WHERE device_keys.key_hash = ? AND certificate_keys.key_hash = ?')
        .bind(deviceHash, certificateHash);
    const registered = await registration.first();
    if (registered) return privateJSON({ code: registered.code });
    if (typeof body.token !== 'string' || !/^[0-9a-f]{32}$/.test(body.token)) return apiStatus(403);
    const tokenHash = hex(await keyDigest(body.token));
    const now = Math.floor(Date.now() / 1000);
    const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    for (let attempt = 0; attempt < 8; attempt += 1) {
        const code = Array.from(digest.subarray(0, 6), byte => alphabet[byte & 31]).join('');
        try {
            // The token and all three device rows commit together. The cleanup is
            // last so a collision leaves the same token available for the retry.
            const [result] = await registry.batch([
                registry.prepare('INSERT INTO devices (code) SELECT ? FROM enrollment_invites WHERE token_hash = ? AND expires > ?')
                    .bind(code, tokenHash, now),
                registry.prepare('INSERT INTO device_keys SELECT ?, ? FROM enrollment_invites WHERE token_hash = ? AND expires > ?')
                    .bind(deviceHash, code, tokenHash, now),
                registry.prepare('INSERT INTO certificate_keys SELECT ?, ? FROM enrollment_invites WHERE token_hash = ? AND expires > ?')
                    .bind(certificateHash, code, tokenHash, now),
                registry.prepare('DELETE FROM enrollment_invites WHERE token_hash = ? AND expires > ?').bind(tokenHash, now),
            ]);
            if (result.meta.changes === 1) return privateJSON({ code });
            const completed = await registration.first();
            return completed ? privateJSON({ code: completed.code }) : apiStatus(403);
        } catch {
            const completed = await registration.first();
            if (completed) return privateJSON({ code: completed.code });
            const used = await registry.prepare('SELECT code FROM devices WHERE code = ?').bind(code).first();
            if (!used) return apiStatus(409);
            digest = new Uint8Array(await crypto.subtle.digest('SHA-256', digest));
        }
    }
    return apiStatus(409);
}

function page(title, body, status = 200) {
    return new Response(`<!doctype html>
<html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} · PC Quest</title>
<style>
body{font:1rem system-ui,sans-serif;color-scheme:light dark;margin:10vh auto;padding:0 1.25rem;max-width:28rem;line-height:1.5}
input,button{font:inherit;padding:.65rem .8rem;margin:.5rem 0}input{width:10rem;text-transform:uppercase}label{display:block}nav{display:flex;gap:1.5rem}
</style></head><body><main><h1>${title}</h1>${body}</main></body></html>`, {
        status,
        headers: {
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': 'no-store',
            'Referrer-Policy': 'no-referrer',
            'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
            'X-Content-Type-Options': 'nosniff',
        },
    });
}

function connect(service, message = '', status = 200) {
    return page(services[service], `${message ? `<p>${message}</p>` : ''}
<form action="/${service}" method="get"><label for="code">Постоянный код Mac</label>
<input id="code" name="code" required minlength="6" maxlength="6" pattern="[A-HJ-NP-Z2-9a-hj-np-z]{6}" autocomplete="off" autocapitalize="characters" spellcheck="false">
<button>Подключиться</button></form><p><a href="/">Выбрать сервис</a></p>`, status);
}

export default {
    async fetch(request, env) {
        const url = new URL(request.url);
        if (request.method === 'POST' && url.pathname === '/api/v1/address') {
            return publishAddress(request, env);
        }
        if (request.method === 'POST' && url.pathname === '/api/v1/services/gs') return publishServicePort(request, env);
        if (request.method === 'POST' && url.pathname === '/api/v1/invites') return newInvite(request, env);
        if (request.method === 'POST' && url.pathname === '/api/v1/enroll') return enrollment(request, env);
        const acme = /^\/api\/v1\/acme\/(present|cleanup)$/.exec(url.pathname);
        if (request.method === 'POST' && acme) return certificateChallenge(request, env, acme[1] === 'present');
        if (request.method !== 'GET') {
            return new Response(null, { status: 405, headers: { Allow: 'GET' } });
        }

        if (url.pathname === '/') {
            return page('Подключение к Mac', '<nav><a href="/drop">QuestDrop</a><a href="/gs">Gaussian Splatting</a></nav>');
        }
        const route = /^\/(drop|gs)(?:\/([^/]+))?\/?$/.exec(url.pathname);
        if (!route) {
            return page('Страница не найдена', '<p><a href="/">Выбрать сервис</a></p>', 404);
        }

        const [, service, pathCode] = route;
        const submittedCode = pathCode ?? url.searchParams.get('code');
        if (submittedCode === null) return connect(service);

        const code = submittedCode.trim().toUpperCase();
        if (!codePattern.test(code)) return connect(service, 'Введите шесть символов из кода Mac.', 400);
        if (!env.REGISTRY) return connect(service, 'Подключение пока настраивается.', 503);

        const device = await env.REGISTRY.prepare('SELECT drop_port, gs_port FROM devices WHERE code = ?')
            .bind(code).first();
        if (!device) return connect(service, 'Mac с таким кодом не найден.', 404);

        const port = service === 'drop' ? device.drop_port : device.gs_port;
        if (!Number.isInteger(port) || port < 1 || port > 65535) {
            return connect(service, 'Этот сервис пока не подключён на выбранном Mac.', 503);
        }
        return new Response(null, {
            status: 302,
            headers: {
                Location: `https://${macHostname(code)}:${port}/`,
                'Cache-Control': 'no-store',
                'Referrer-Policy': 'no-referrer',
            },
        });
    },
};
