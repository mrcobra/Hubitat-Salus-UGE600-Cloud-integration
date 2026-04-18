/**
 * Salus iT600 Cloud Proxy for Hubitat
 * =====================================
 * Authenticates with Salus cloud (AWS Cognito SRP) and exposes a
 * simple HTTP endpoint for Hubitat to read/write thermostats.
 *
 * The proxy handles all the AWS complexity (Cognito, IoT credentials,
 * MQTT over signed WebSockets) so Hubitat only sees plain JSON.
 *
 * SETUP:
 *   1. cd C:\salus-proxy
 *   2. npm install amazon-cognito-identity-js aws-iot-device-sdk node-fetch@2
 *   3. Edit SALUS_EMAIL and SALUS_PASSWORD below
 *   4. node salus-cloud-proxy.js
 *
 * HUBITAT DRIVER:
 *   Point the existing driver at this PC's IP, port 2080.
 *
 * ENDPOINTS:
 *   POST /  body {"cmd":"GetAllThings"}
 *   POST /  body {"cmd":"SetHeatingSetpoint","deviceId":"XX","value":21.5}
 *   POST /  body {"cmd":"SetHoldType","deviceId":"XX","value":2}
 *   POST /  body {"cmd":"SetSwitch","deviceId":"XX","value":true}
 */

'use strict';

// =============================================================================
// CONFIGURATION
// =============================================================================
const SALUS_EMAIL    = 'your-email@example.com';   // <-- your Salus app email
const SALUS_PASSWORD = 'your-password';            // <-- your Salus app password
const PROXY_PORT     = 2080;
// =============================================================================

// Salus / AWS constants (from Peterka35/salus-it600-cloud)
const AWS_REGION         = 'eu-central-1';
const AWS_USER_POOL_ID   = 'eu-central-1_XGRz3CgoY';
const AWS_CLIENT_ID      = '4pk5efh3v84g5dav43imsv4fbj';
const AWS_IDENTITY_POOL  = 'eu-central-1:60912c00-287d-413b-a2c9-ece3ccef9230';
const AWS_IOT_ENDPOINT   = 'a24u3z7zzwrtdl-ats.iot.eu-central-1.amazonaws.com';
const API_BASE           = 'https://service-api.eu.premium.salusconnect.io/api/v1';
const COMPANY_CODE       = 'salus-eu';

const http   = require('http');
const crypto = require('crypto');
const { randomUUID } = require('crypto');

// Polyfill globals that amazon-cognito-identity-js expects from a browser
global.fetch = require('node-fetch');
try {
    // Node 24+ has a read-only global.navigator - use defineProperty to override
    Object.defineProperty(global, 'navigator', {
        value: { userAgent: 'node' },
        writable: true,
        configurable: true
    });
} catch (e) {
    // If that fails (older Node), fall back to direct assignment
    try { global.navigator = { userAgent: 'node' }; } catch (_) {}
}

const AmazonCognitoIdentity = require('amazon-cognito-identity-js');
const awsIot = require('aws-iot-device-sdk');

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------
let cognitoUser   = null;
let cognitoTokens = null;          // { accessToken, idToken, refreshToken, expiresAt }
let awsCredentials = null;         // { accessKey, secretKey, sessionToken, expiresAt }
let mqttClient    = null;
let mqttConnected = false;
let cachedGateways = null;
let cachedDevices  = null;
let cachedShadows  = {};
let lastPoll       = 0;

// ---------------------------------------------------------------------------
// Cognito SRP authentication
// ---------------------------------------------------------------------------
function cognitoLogin() {
    return new Promise((resolve, reject) => {
        const userPool = new AmazonCognitoIdentity.CognitoUserPool({
            UserPoolId : AWS_USER_POOL_ID,
            ClientId   : AWS_CLIENT_ID
        });

        const authDetails = new AmazonCognitoIdentity.AuthenticationDetails({
            Username : SALUS_EMAIL,
            Password : SALUS_PASSWORD
        });

        const user = new AmazonCognitoIdentity.CognitoUser({
            Username : SALUS_EMAIL,
            Pool     : userPool
        });

        user.setAuthenticationFlowType('USER_SRP_AUTH');

        user.authenticateUser(authDetails, {
            onSuccess: (session) => {
                cognitoUser = user;
                cognitoTokens = {
                    accessToken  : session.getAccessToken().getJwtToken(),
                    idToken      : session.getIdToken().getJwtToken(),
                    refreshToken : session.getRefreshToken().getToken(),
                    expiresAt    : Date.now() + 3 * 60 * 60 * 1000 // 3 hours
                };
                console.log('[AUTH] Cognito login successful');
                resolve();
            },
            onFailure: (err) => {
                console.error('[AUTH] Cognito login failed:', err.message);
                reject(err);
            }
        });
    });
}

async function ensureCognitoToken() {
    if (cognitoTokens && Date.now() < cognitoTokens.expiresAt - 5 * 60 * 1000) {
        return; // still valid for 5+ minutes
    }
    await cognitoLogin();
}

// ---------------------------------------------------------------------------
// AWS IoT credentials via Cognito Identity Pool
// ---------------------------------------------------------------------------
const fetch = require('node-fetch');

async function awsJsonPost(url, target, body) {
    const resp = await fetch(url, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/x-amz-json-1.1',
            'X-Amz-Target': target
        },
        body: JSON.stringify(body)
    });
    if (!resp.ok) {
        const text = await resp.text();
        throw new Error(`AWS call to ${target} failed: ${resp.status} ${text}`);
    }
    return resp.json();
}

async function getAwsIotCredentials() {
    await ensureCognitoToken();

    if (awsCredentials && Date.now() < awsCredentials.expiresAt - 5 * 60 * 1000) {
        return;
    }

    const loginKey = `cognito-idp.${AWS_REGION}.amazonaws.com/${AWS_USER_POOL_ID}`;
    const logins   = { [loginKey]: cognitoTokens.idToken };

    console.log('[AWS] Requesting identity ID');
    const idResp = await awsJsonPost(
        `https://cognito-identity.${AWS_REGION}.amazonaws.com/`,
        'AWSCognitoIdentityService.GetId',
        { IdentityPoolId: AWS_IDENTITY_POOL, Logins: logins }
    );

    console.log('[AWS] Requesting temporary AWS credentials');
    const credResp = await awsJsonPost(
        `https://cognito-identity.${AWS_REGION}.amazonaws.com/`,
        'AWSCognitoIdentityService.GetCredentialsForIdentity',
        { IdentityId: idResp.IdentityId, Logins: logins }
    );

    awsCredentials = {
        identityId   : idResp.IdentityId,
        accessKey    : credResp.Credentials.AccessKeyId,
        secretKey    : credResp.Credentials.SecretKey,
        sessionToken : credResp.Credentials.SessionToken,
        expiresAt    : credResp.Credentials.Expiration * 1000
    };
    console.log('[AWS] Credentials valid until', new Date(awsCredentials.expiresAt).toISOString());
}

// ---------------------------------------------------------------------------
// Salus REST API
// ---------------------------------------------------------------------------
async function salusApi(method, endpoint, body) {
    await ensureCognitoToken();

    const headers = {
        'Content-Type'  : 'application/json',
        'x-access-token': cognitoTokens.accessToken,
        'x-auth-token'  : cognitoTokens.idToken,
        'x-company-code': COMPANY_CODE
    };

    const resp = await fetch(API_BASE + endpoint, {
        method,
        headers,
        body: body ? JSON.stringify(body) : undefined
    });

    if (resp.status === 401) {
        console.log('[API] 401 received, re-authenticating');
        cognitoTokens = null;
        await ensureCognitoToken();
        return salusApi(method, endpoint, body);
    }

    if (!resp.ok) {
        const text = await resp.text();
        throw new Error(`Salus API ${method} ${endpoint} failed: ${resp.status} ${text}`);
    }

    return resp.json();
}

async function getGateways() {
    const r = await salusApi('GET', '/occupants/slider_list');
    if (!r || !r.data) return [];
    return r.data.filter(i => i.type === 'gateway');
}

async function getGatewayDetails(gatewayId) {
    const r = await salusApi('GET', `/occupants/slider_details?id=${gatewayId}&type=gateway`);
    return (r && r.data) || {};
}

async function getDeviceShadows(deviceCodes) {
    if (!deviceCodes.length) return {};
    const r = await salusApi('POST', '/devices/device_shadows', {
        request_id   : 'hubitat-proxy',
        device_codes : deviceCodes
    });
    const shadows = {};
    if (r && r.data && r.data.success_list) {
        for (const item of r.data.success_list) {
            try {
                shadows[item.device_code] = JSON.parse(item.payload);
            } catch (_) { /* ignore */ }
        }
    }
    return shadows;
}

async function pollAll() {
    const gateways = await getGateways();
    const allDevices = [];

    for (const gw of gateways) {
        const details = await getGatewayDetails(gw.id);
        if (details.items) {
            for (const it of details.items) {
                // Skip rules
                if (it.rule_trigger_key) continue;
                const t = (it.dashboard_attributes || {}).type;
                if (t === 'one_touch_rule') continue;
                it._gateway_id   = gw.id;
                it._gateway_code = (gw.gateway || {}).device_code;
                allDevices.push(it);
            }
        }
    }

    const codes = allDevices.map(d => d.device_code).filter(Boolean);
    const shadows = await getDeviceShadows(codes);

    // Merge shadow properties into devices
    for (const d of allDevices) {
        const sh = shadows[d.device_code];
        if (!sh) continue;
        const reported = ((sh.state || {}).reported) || {};
        for (const [idx, val] of Object.entries(reported)) {
            if (val && typeof val === 'object' && val.properties) {
                d._shadow_index      = idx;
                d._shadow_properties = val.properties;
                d._shadow_model      = val.model;
                break;
            }
        }
    }

    cachedGateways = gateways;
    cachedDevices  = allDevices;
    cachedShadows  = shadows;
    lastPoll       = Date.now();

    console.log(`[POLL] Retrieved ${allDevices.length} devices from ${gateways.length} gateway(s)`);
    return allDevices;
}

// ---------------------------------------------------------------------------
// MQTT connection for sending commands
// ---------------------------------------------------------------------------
async function ensureMqtt() {
    if (mqttConnected && mqttClient) return;

    await getAwsIotCredentials();

    const gateways = cachedGateways || await getGateways();
    const gwCode   = gateways.length && gateways[0].gateway
                     ? gateways[0].gateway.device_code
                     : 'hubitat';

    const clientId = `${gwCode}-${randomUUID()}`;

    console.log('[MQTT] Connecting with client ID', clientId);

    mqttClient = awsIot.device({
        region        : AWS_REGION,
        host          : AWS_IOT_ENDPOINT,
        clientId      : clientId,
        protocol      : 'wss',
        accessKeyId   : awsCredentials.accessKey,
        secretKey     : awsCredentials.secretKey,
        sessionToken  : awsCredentials.sessionToken,
        keepalive     : 60,
        reconnectPeriod: 5000
    });

    return new Promise((resolve, reject) => {
        const timeout = setTimeout(() => {
            reject(new Error('MQTT connection timeout'));
        }, 15000);

        mqttClient.on('connect', () => {
            clearTimeout(timeout);
            mqttConnected = true;
            console.log('[MQTT] Connected');
            resolve();
        });
        mqttClient.on('error', (err) => {
            clearTimeout(timeout);
            console.error('[MQTT] Error:', err.message);
            mqttConnected = false;
            reject(err);
        });
        mqttClient.on('close', () => {
            console.log('[MQTT] Closed');
            mqttConnected = false;
        });
        mqttClient.on('offline', () => {
            console.log('[MQTT] Offline');
            mqttConnected = false;
        });
    });
}

async function publishShadowUpdate(deviceCode, deviceIndex, properties) {
    await ensureMqtt();

    const payload = JSON.stringify({
        state: { desired: { [deviceIndex]: { properties } } }
    });
    const topic = `$aws/things/${deviceCode}/shadow/update`;

    console.log('[MQTT] Publishing to', topic, payload);

    return new Promise((resolve, reject) => {
        mqttClient.publish(topic, payload, { qos: 1 }, (err) => {
            if (err) {
                console.error('[MQTT] Publish failed:', err);
                reject(err);
            } else {
                console.log('[MQTT] Publish OK');
                resolve();
            }
        });
    });
}

// ---------------------------------------------------------------------------
// Helpers to find a device
// ---------------------------------------------------------------------------
function findDevice(deviceId) {
    if (!cachedDevices) return null;
    for (const d of cachedDevices) {
        if (d.id === deviceId || d.device_id === deviceId || d.device_code === deviceId) {
            return d;
        }
    }
    return null;
}

// ---------------------------------------------------------------------------
// Command handlers for Hubitat
// ---------------------------------------------------------------------------
async function handleCommand(cmd) {
    const c = cmd.cmd || cmd.command;
    if (!c) throw new Error('Missing "cmd" field');

    switch (c) {

        case 'GetAllThings': {
            const devices = await pollAll();
            // Return in a simple format Hubitat can consume
            const things = devices.map(d => {
                const p = d._shadow_properties || {};
                return {
                    id          : d.id || d.device_id || d.device_code,
                    device_code : d.device_code,
                    name        : d.name || (d.dashboard_attributes && d.dashboard_attributes.name) || 'Device',
                    model       : d._shadow_model || (d.dashboard_attributes && d.dashboard_attributes.type) || '',
                    shadow_index: d._shadow_index,
                    properties  : {
                        LocalTemperature       : p['ep9:sIT600TH:LocalTemperature_x100'],
                        HeatingSetpoint        : p['ep9:sIT600TH:HeatingSetpoint_x100'],
                        RunningState           : p['ep9:sIT600TH:RunningState'],
                        HoldType               : p['ep9:sIT600TH:HoldType'],
                        SystemMode             : p['ep9:sIT600TH:SystemMode'],
                        // Despite the name, SunnySetpoint_x100 actually carries humidity %
                        // on SQ610RFNH firmware 00000050 (verified empirically, 2026-04).
                        LocalHumidity          : p['ep9:sIT600TH:SunnySetpoint_x100'],
                        BatteryLevel           : p['ep9:sIT600TH:BatteryLevel'],
                        OnOff                  : p['ep9:sOnOffS:OnOff']
                    },
                    raw: p
                };
            });
            return { status: 'ok', things };
        }

        case 'SetHeatingSetpoint': {
            const dev = findDevice(cmd.deviceId);
            if (!dev) throw new Error(`Device ${cmd.deviceId} not found — run GetAllThings first`);
            const tempX100 = Math.round(parseFloat(cmd.value) * 100);
            await publishShadowUpdate(dev.device_code, dev._shadow_index || '11', {
                'ep9:sIT600TH:SetHeatingSetpoint_x100': tempX100,
                'ep9:sIT600TH:SetHoldType'             : 2
            });
            return { status: 'ok' };
        }

        case 'SetHoldType': {
            const dev = findDevice(cmd.deviceId);
            if (!dev) throw new Error(`Device ${cmd.deviceId} not found`);
            await publishShadowUpdate(dev.device_code, dev._shadow_index || '11', {
                'ep9:sIT600TH:SetHoldType': parseInt(cmd.value)
            });
            return { status: 'ok' };
        }

        case 'SetSystemMode': {
            const dev = findDevice(cmd.deviceId);
            if (!dev) throw new Error(`Device ${cmd.deviceId} not found`);
            await publishShadowUpdate(dev.device_code, dev._shadow_index || '11', {
                'ep9:sIT600TH:SetSystemMode': parseInt(cmd.value)
            });
            return { status: 'ok' };
        }

        case 'SetSwitch': {
            const dev = findDevice(cmd.deviceId);
            if (!dev) throw new Error(`Device ${cmd.deviceId} not found`);
            await publishShadowUpdate(dev.device_code, dev._shadow_index || '11', {
                'ep9:sOnOffS:SetOnOff': cmd.value ? 1 : 0
            });
            return { status: 'ok' };
        }

        default:
            throw new Error(`Unknown cmd: ${c}`);
    }
}

// ---------------------------------------------------------------------------
// HTTP server for Hubitat
// ---------------------------------------------------------------------------
const server = http.createServer((req, res) => {
    if (req.method !== 'POST') {
        res.writeHead(405, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'POST only' }));
        return;
    }

    let body = '';
    req.on('data', (c) => { body += c.toString(); });
    req.on('end', async () => {
        console.log('\n' + '-'.repeat(60));
        console.log('[HUB] ' + body);

        let parsed;
        try { parsed = JSON.parse(body); }
        catch (e) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Invalid JSON' }));
            return;
        }

        try {
            const result = await handleCommand(parsed);
            const out    = JSON.stringify(result);
            console.log('[RET] ' + out.substring(0, 200) + (out.length > 200 ? '...' : ''));
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(out);
        } catch (err) {
            console.error('[ERR] ' + err.message);
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: err.message }));
        }
    });
});

server.listen(PROXY_PORT, '0.0.0.0', async () => {
    console.log('='.repeat(60));
    console.log('  Salus iT600 Cloud Proxy');
    console.log('='.repeat(60));
    console.log('  Email : ' + SALUS_EMAIL);
    console.log('  Port  : ' + PROXY_PORT);
    console.log('='.repeat(60));
    try {
        await cognitoLogin();
        await pollAll();
        console.log('\n  READY. Hubitat can now connect.');
    } catch (err) {
        console.error('  Startup failed:', err.message);
        console.error('  Server is still listening — will retry on first request.');
    }
    console.log('='.repeat(60));
});

server.on('error', (err) => {
    console.error('Server error:', err.message);
    process.exit(1);
});
