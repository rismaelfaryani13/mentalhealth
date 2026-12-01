const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = Number(process.env.PORT) || 3000;
const ROOT_DIR = __dirname;
const MAX_REQUEST_BYTES = 2 * 1024 * 1024;
const developerSessions = new Map();

function safeCompare(left, right) {
    const leftBuffer = Buffer.from(String(left));
    const rightBuffer = Buffer.from(String(right));
    if (leftBuffer.length !== rightBuffer.length) return false;
    return crypto.timingSafeEqual(leftBuffer, rightBuffer);
}

function getCookie(req, name) {
    const header = req.headers.cookie || '';
    const match = header.split(';').map(value => value.trim()).find(value => value.startsWith(name + '='));
    return match ? decodeURIComponent(match.slice(name.length + 1)) : null;
}

function sendJson(res, status, payload, extraHeaders = {}) {
    res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        ...extraHeaders
    });
    res.end(JSON.stringify(payload));
}

function hasDeveloperSession(req) {
    const token = getCookie(req, 'temanjiwa_admin');
    const expiresAt = token ? developerSessions.get(token) : null;
    if (expiresAt && expiresAt < Date.now()) {
        developerSessions.delete(token);
    }
    return Boolean(expiresAt && expiresAt >= Date.now());
}

function fetchSheetCsv(url, redirects = 0) {
    return new Promise((resolve, reject) => {
        if (redirects > 5) {
            reject(new Error('Google Sheets webhook redirected too many times'));
            return;
        }

        const request = https.get(url, { headers: { 'User-Agent': 'TemanJiwa-admin-dashboard' } }, response => {
            if ([301, 302, 303, 307, 308].includes(response.statusCode) && response.headers.location) {
                response.resume();
                const nextUrl = new URL(response.headers.location, url);
                if (nextUrl.protocol !== 'https:' ||
                    !['script.google.com', 'script.googleusercontent.com'].includes(nextUrl.hostname)) {
                    reject(new Error('Google Sheets webhook redirected to an untrusted host'));
                    return;
                }
                fetchSheetCsv(nextUrl, redirects + 1).then(resolve, reject);
                return;
            }

            if (response.statusCode !== 200) {
                response.resume();
                reject(new Error(`Google Sheets returned HTTP ${response.statusCode}`));
                return;
            }

            let body = '';
            const contentType = String(response.headers['content-type'] || '').toLowerCase();
            response.setEncoding('utf8');
            response.on('data', chunk => {
                body += chunk;
                if (body.length > 10 * 1024 * 1024) {
                    request.destroy(new Error('Google Sheets response is too large'));
                }
            });
            response.on('end', () => {
                if (contentType.includes('text/html') || body.trimStart().startsWith('<')) {
                    reject(new Error('Google Sheets webhook did not return JSON data'));
                    return;
                }
                try {
                    const payload = JSON.parse(body);
                    if (!payload.success || !Array.isArray(payload.rows)) {
                        reject(new Error('Google Sheets webhook rejected the admin request'));
                        return;
                    }
                    const csv = payload.rows.map(row => row.map(value => {
                        const cell = String(value == null ? '' : value);
                        return `"${cell.replace(/"/g, '""')}"`;
                    }).join(',')).join('\r\n');
                    resolve(csv);
                } catch (error) {
                    reject(new Error('Google Sheets webhook returned an invalid response'));
                }
            });
            response.on('error', reject);
        });

        request.setTimeout(15000, () => request.destroy(new Error('Google Sheets request timed out')));
        request.on('error', reject);
    });
}

const mimeTypes = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.ico': 'image/x-icon'
};

const server = http.createServer((req, res) => {
    const parsedUrl = (req.url || '/').split('?')[0];

    if (parsedUrl === '/api/developer/session' && req.method === 'GET') {
        sendJson(res, 200, { authenticated: hasDeveloperSession(req) });
        return;
    }

    if (parsedUrl === '/api/developer/responses' && req.method === 'GET') {
        if (!hasDeveloperSession(req)) {
            sendJson(res, 401, { success: false, error: 'Admin authentication required' });
            return;
        }

        const webhookUrl = process.env.GOOGLE_SHEETS_WEBAPP_URL;
        const readToken = process.env.GOOGLE_SHEETS_READ_TOKEN;
        if (!webhookUrl || !readToken) {
            sendJson(res, 503, { success: false, error: 'Google Sheets admin access is not configured' });
            return;
        }
        let sheetUrl;
        try {
            sheetUrl = new URL(webhookUrl);
            if (sheetUrl.protocol !== 'https:' || sheetUrl.hostname !== 'script.google.com') {
                throw new Error('Invalid Google Sheets webhook URL');
            }
        } catch (error) {
            sendJson(res, 503, { success: false, error: 'Google Sheets webhook URL is invalid' });
            return;
        }
        sheetUrl.searchParams.set('action', 'responses');
        sheetUrl.searchParams.set('token', readToken);
        fetchSheetCsv(sheetUrl)
            .then(csv => {
                res.writeHead(200, {
                    'Content-Type': 'text/csv; charset=utf-8',
                    'Cache-Control': 'no-store'
                });
                res.end(csv);
            })
            .catch(error => {
                console.error('[Admin] Google Sheets sync failed:', error.message);
                sendJson(res, 502, { success: false, error: 'Tidak dapat mengambil data Google Sheets.' });
            });
        return;
    }

    if (parsedUrl === '/api/developer/login' && req.method === 'POST') {
        let body = '';
        req.on('data', chunk => {
            body += chunk;
            if (body.length > 4096) {
                sendJson(res, 413, { success: false, error: 'Payload too large' });
                req.destroy();
            }
        });
        req.on('end', () => {
            if (res.writableEnded) return;
            try {
                const data = JSON.parse(body);
                const username = process.env.DEV_USERNAME || 'risma@temanjiwa.id';
                const password = process.env.DEV_PASSWORD;
                if (!username || !password) {
                    sendJson(res, 503, { success: false, error: 'Developer access is not configured on this server' });
                    return;
                }
                const email = data.email || data.username;
                if (!safeCompare(email, username) || !safeCompare(data.password, password)) {
                    sendJson(res, 401, { success: false, error: 'Invalid developer credentials' });
                    return;
                }
                const token = crypto.randomBytes(32).toString('hex');
                developerSessions.set(token, Date.now() + 60 * 60 * 1000);
                const secure = process.env.NODE_ENV === 'production' ? '; Secure' : '';
                const cookie = `temanjiwa_admin=${encodeURIComponent(token)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=3600${secure}`;
                sendJson(res, 200, { success: true }, { 'Set-Cookie': cookie });
            } catch (error) {
                sendJson(res, 400, { success: false, error: 'Invalid JSON input' });
            }
        });
        return;
    }

    if (parsedUrl === '/api/developer/logout' && req.method === 'POST') {
        const token = getCookie(req, 'temanjiwa_admin');
        if (token) developerSessions.delete(token);
        sendJson(res, 200, { success: true }, {
            'Set-Cookie': 'temanjiwa_admin=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0'
        });
        return;
    }

    // API: Save Questionnaire Response to rekap_kuesioner.json
    if (req.method === 'POST' && (parsedUrl === '/api/save-questionnaire' || parsedUrl === '/save_questionnaire.php')) {
        let body = '';
        let receivedBytes = 0;
        req.on('data', chunk => {
            receivedBytes += chunk.length;
            if (receivedBytes > MAX_REQUEST_BYTES) {
                res.writeHead(413, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ success: false, error: 'Payload too large' }));
                req.destroy();
                return;
            }
            body += chunk;
        });
        req.on('end', () => {
            if (res.writableEnded) return;
            try {
                const responseData = JSON.parse(body);
                if (!responseData || typeof responseData !== 'object' || !responseData.id) {
                    res.writeHead(400, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: false, error: 'Invalid questionnaire payload' }));
                    return;
                }
                const filePath = path.join(ROOT_DIR, 'rekap_kuesioner.json');

                let rekap = {
                    project: "TemanJiwa - Analisis UI/UX Mental Health Tracker untuk Generasi Z Menggunakan Metode Design Thinking",
                    researcher: "Risma Elfaryani",
                    institution: "STMIK IKMI Cirebon",
                    program: "Program Studi Sistem Informasi",
                    targetGroup: "Generasi Z",
                    totalQuestions: 61,
                    totalResponses: 0,
                    lastUpdated: null,
                    responses: []
                };

                if (fs.existsSync(filePath)) {
                    try {
                        const fileContent = fs.readFileSync(filePath, 'utf8');
                        rekap = JSON.parse(fileContent);
                    } catch (e) {
                            console.warn('Could not parse existing rekap_kuesioner.json, creating new.');
                    }
                }

                if (!Array.isArray(rekap.responses)) {
                    rekap.responses = [];
                }

                rekap.totalQuestions = 61;
                if (responseData.answers && typeof responseData.answers === 'object') {
                    const answers = {};
                    for (let i = 1; i <= 61; i++) {
                        const key = 'q' + i;
                        if (responseData.answers[key] !== undefined) answers[key] = responseData.answers[key];
                    }
                    for (let i = 57; i <= 61; i++) {
                        const oldKey = 'q' + (63 + i - 57);
                        if (responseData.answers[oldKey] !== undefined) answers['q' + i] = responseData.answers[oldKey];
                    }
                    responseData.answers = answers;
                }

                if (!responseData.answers || Object.keys(responseData.answers).length !== 61) {
                    res.writeHead(400, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: false, error: 'All 61 questionnaire answers are required' }));
                    return;
                }

                if (responseData.respondent && typeof responseData.respondent === 'object') {
                    for (const key of Object.keys(responseData.respondent)) {
                        if (typeof responseData.respondent[key] === 'string') {
                            responseData.respondent[key] = responseData.respondent[key].slice(0, 500);
                        }
                    }
                }

                // Check if response already exists by id, update or append
                const existingIndex = rekap.responses.findIndex(r => r.id === responseData.id);
                if (existingIndex >= 0) {
                    rekap.responses[existingIndex] = responseData;
                } else {
                    rekap.responses.push(responseData);
                }

                rekap.totalResponses = rekap.responses.length;
                rekap.lastUpdated = new Date().toISOString();

                const tempPath = filePath + '.tmp';
                fs.writeFileSync(tempPath, JSON.stringify(rekap, null, 2), 'utf8');
                fs.renameSync(tempPath, filePath);
                console.log(`[API] Saved questionnaire response. Total responses: ${rekap.totalResponses}`);

                res.writeHead(200, {
                    'Content-Type': 'application/json',
                    'Access-Control-Allow-Origin': '*'
                });
                res.end(JSON.stringify({ success: true, totalResponses: rekap.totalResponses }));
            } catch (err) {
                console.error('[API] Error saving response:', err);
                res.writeHead(500, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ success: false, error: err.message }));
            }
        });
        return;
    }

    // CORS preflight
    if (req.method === 'OPTIONS') {
        res.writeHead(204, {
            'Access-Control-Allow-Origin': '*',
            'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
            'Access-Control-Allow-Headers': 'Content-Type'
        });
        res.end();
        return;
    }

    // Static Files Handler
    if (parsedUrl === '/rekap_kuesioner.json') {
        res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end('Forbidden');
        return;
    }

    const relativePath = parsedUrl === '/' ? 'index.html' : parsedUrl.replace(/^\/+/, '');
    const filePath = path.resolve(ROOT_DIR, relativePath);
    if (!filePath.startsWith(ROOT_DIR + path.sep) && filePath !== path.join(ROOT_DIR, 'index.html')) {
        res.writeHead(403, { 'Content-Type': 'text/plain' });
        res.end('Forbidden');
        return;
    }
    
    fs.readFile(filePath, (err, content) => {
        if (err) {
            res.writeHead(404, { 'Content-Type': 'text/plain' });
            res.end('Not Found: ' + parsedUrl);
            return;
        }
        const ext = path.extname(filePath).toLowerCase();
        const isImmutableAsset = /\.(?:png|jpg|jpeg|svg|ico|woff2?)$/i.test(filePath);
        res.writeHead(200, {
            'Content-Type': mimeTypes[ext] || 'application/octet-stream',
            'Access-Control-Allow-Origin': '*',
            'Cache-Control': isImmutableAsset ? 'public, max-age=86400' : 'no-cache'
        });
        res.end(content);
    });
});

server.listen(PORT, () => {
    console.log(`Server listening on http://localhost:${PORT}/`);
});
