export default {
  async fetch(request, env) {
    env = this._coerceEnv(env);
    const url = new URL(request.url);
    try {
      if (request.method === 'OPTIONS') {
        return this._cors(new Response(null, { status: 204 }));
      }

      if (url.pathname === '/health' && request.method === 'GET') {
        return this._cors(this._json({ ok: true }, 200));
      }
      if (url.pathname === '/auth/start' && request.method === 'GET') {
        return await this._authStart(url, env);
      }
      if (url.pathname === '/auth/callback' && request.method === 'GET') {
        return await this._authCallback(url, env);
      }
      if (url.pathname === '/auth/fetch' && (request.method === 'GET' || request.method === 'POST')) {
        return await this._authFetch(url, request, env);
      }
      if (url.pathname === '/token/refresh' && request.method === 'POST') {
        return await this._tokenRefresh(request, env);
      }

      return this._cors(this._json({ error: 'not_found' }, 404));
    } catch (err) {
      return this._cors(this._json({ error: 'server_error', message: err.message }, 500));
    }
  },

  _CALLBACK_BASE: 'https://oauth.folio.lobtailstudio.com',

  async _authStart(url, env) {
    env = this._coerceEnv(env);
    const extRedirect = url.searchParams.get('ext_redirect');
    if (!extRedirect) {
      return this._cors(this._json({ error: 'missing_param', param: 'ext_redirect' }, 400));
    }
    // Only allow redirects back to the Chrome extension identity endpoint.
    if (!this._isValidExtRedirect(extRedirect, env)) {
      return this._cors(this._json({ error: 'invalid_redirect', detail: 'ext_redirect must be the Folio extension' }, 400));
    }
    if (!env.RAINDROP_CLIENT_ID || !env.RAINDROP_CLIENT_SECRET) {
      return this._cors(this._json({ error: 'missing_env', details: {
        RAINDROP_CLIENT_ID: !!env.RAINDROP_CLIENT_ID,
        RAINDROP_CLIENT_SECRET: !!env.RAINDROP_CLIENT_SECRET,
        SESSION_SECRET: !!env.SESSION_SECRET
      }}, 500));
    }

    const base = this._CALLBACK_BASE; // one fixed callback: Raindrop allows a single redirect URI
    const statePayload = { ext_redirect: extRedirect, nonce: crypto.getRandomValues(new Uint32Array(1))[0].toString(16), t: Date.now() };
    // HMAC-sign the state so a tampered ext_redirect is rejected on callback.
    const state = await this._signPayload(statePayload, env.SESSION_SECRET);

    const authorize = new URL('https://raindrop.io/oauth/authorize');
    authorize.searchParams.set('client_id', env.RAINDROP_CLIENT_ID);
    authorize.searchParams.set('redirect_uri', `${base}/auth/callback`);
    authorize.searchParams.set('response_type', 'code');
    authorize.searchParams.set('state', state);

    return Response.redirect(authorize.toString(), 302);
  },

  async _authCallback(url, env) {
    env = this._coerceEnv(env);
    const code = url.searchParams.get('code');
    const state = url.searchParams.get('state');
    if (!code || !state) {
      return new Response('Missing code/state', { status: 400 });
    }

    let statePayload;
    try {
      // Verify HMAC signature — rejects tampered state (CSRF / open-redirect guard).
      statePayload = await this._verifySessionCode(state, env.SESSION_SECRET);
    } catch {
      return new Response('Invalid state', { status: 400 });
    }
    if (!statePayload.t || Date.now() - statePayload.t > 10 * 60 * 1000) {
      return new Response('Login link expired, please try again', { status: 400 });
    }
    const extRedirect = statePayload.ext_redirect;
    if (!extRedirect || !this._isValidExtRedirect(extRedirect, env)) {
      return new Response('Invalid state: bad ext_redirect', { status: 400 });
    }

    const base = this._CALLBACK_BASE; // one fixed callback: Raindrop allows a single redirect URI
    const tokenRes = await fetch('https://raindrop.io/oauth/access_token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: env.RAINDROP_CLIENT_ID,
        client_secret: env.RAINDROP_CLIENT_SECRET,
        code,
        redirect_uri: `${base}/auth/callback`,
        grant_type: 'authorization_code'
      }).toString()
    });
    if (!tokenRes.ok) {
      const text = await tokenRes.text();
      return new Response(`Token exchange failed: ${tokenRes.status} ${text}`, { status: 502 });
    }
    const token = await tokenRes.json();

    const payload = {
      access_token: token.access_token,
      refresh_token: token.refresh_token,
      expires_in: token.expires_in,
      t: Date.now()
    };
    const sessionCode = await this._seal(payload, env.SESSION_SECRET);

    const final = new URL(extRedirect);
    final.searchParams.set('session_code', sessionCode);
    return new Response(null, {
      status: 302,
      headers: {
        'Location': final.toString(),
        'Referrer-Policy': 'no-referrer',
      }
    });
  },

  async _authFetch(url, request, env) {
    // The code travels in a POST body (current extension) or the query string (older installs).
    let sessionCode = url.searchParams.get('session_code');
    if (request.method === 'POST') {
      try { sessionCode = (await request.json()).session_code || sessionCode; } catch {}
    }
    if (!sessionCode) {
      return this._cors(this._json({ error: 'missing_param', param: 'session_code' }, 400));
    }

    let payload;
    try {
      payload = await this._open(sessionCode, env.SESSION_SECRET);
    } catch {
      return this._cors(this._json({ error: 'invalid_session_code' }, 400));
    }

    if (!payload || !payload.access_token) {
      return this._cors(this._json({ error: 'invalid_payload' }, 400));
    }
    // Codes are short-lived: they are used within seconds of the redirect.
    if (!payload.t || Date.now() - payload.t > 2 * 60 * 1000) {
      return this._cors(this._json({ error: 'session_code_expired' }, 400));
    }

    const { access_token, refresh_token, expires_in } = payload;
    return this._cors(this._json({ access_token, refresh_token, expires_in }, 200));
  },

  async _tokenRefresh(request, env) {
    env = this._coerceEnv(env);
    let body;
    try {
      body = await request.json();
    } catch {
      return this._cors(this._json({ error: 'invalid_json' }, 400));
    }
    if (!body || !body.refresh_token) {
      return this._cors(this._json({ error: 'missing_param', param: 'refresh_token' }, 400));
    }

    const tokenRes = await fetch('https://raindrop.io/oauth/access_token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: env.RAINDROP_CLIENT_ID,
        client_secret: env.RAINDROP_CLIENT_SECRET,
        refresh_token: body.refresh_token,
        grant_type: 'refresh_token'
      }).toString()
    });
    if (!tokenRes.ok) {
      const text = await tokenRes.text();
      return this._cors(this._json({ error: 'refresh_failed', status: tokenRes.status, detail: text }, 502));
    }
    const json = await tokenRes.json();
    return this._cors(new Response(JSON.stringify(json), { status: 200, headers: { 'Content-Type': 'application/json' } }));
  },

  // Only Folio's own extension may receive tokens: https://<extension-id>.chromiumapp.org/...
  // Chrome Web Store id is built in; add unpacked/dev ids via the EXT_IDS var (comma separated).
  _isValidExtRedirect(extRedirect, env = {}) {
    const ids = ['lfcbdmplkbcogccieeigkokflgpgobei', ...String(env.EXT_IDS || '').split(',').map(s => s.trim()).filter(Boolean)];
    try {
      const u = new URL(extRedirect);
      return u.protocol === 'https:' && ids.some(id => u.hostname === `${id}.chromiumapp.org`);
    } catch {
      return false;
    }
  },

  _json(obj, status) {
    return new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json' } });
  },

  _cors(res) {
    const headers = new Headers(res.headers);
    headers.set('Access-Control-Allow-Origin', '*');
    headers.set('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
    headers.set('Access-Control-Allow-Headers', 'Content-Type,Authorization');
    return new Response(res.body, { status: res.status, headers });
  },

  _coerceEnv(env) {
    try {
      if (typeof RAINDROP_CLIENT_ID !== 'undefined' && !env.RAINDROP_CLIENT_ID) env.RAINDROP_CLIENT_ID = RAINDROP_CLIENT_ID;
      if (typeof RAINDROP_CLIENT_SECRET !== 'undefined' && !env.RAINDROP_CLIENT_SECRET) env.RAINDROP_CLIENT_SECRET = RAINDROP_CLIENT_SECRET;
      if (typeof SESSION_SECRET !== 'undefined' && !env.SESSION_SECRET) env.SESSION_SECRET = SESSION_SECRET;
    } catch (_) {}
    return env || {};
  },

  _b64urlEncode(s) {
    return btoa(unescape(encodeURIComponent(s))).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
  },
  _b64urlDecode(s) {
    s = s.replaceAll('-', '+').replaceAll('_', '/');
    while (s.length % 4) s += '=';
    return decodeURIComponent(escape(atob(s)));
  },

  async _signPayload(obj, secret) {
    const json = JSON.stringify(obj);
    const dataB64 = this._b64urlEncode(json);
    const sigB64 = await this._hmacB64(dataB64, secret);
    return `${dataB64}.${sigB64}`;
  },

  async _verifySessionCode(code, secret) {
    const parts = code.split('.');
    if (parts.length !== 2) throw new Error('bad_format');
    const [dataB64, sig] = parts;
    const key = await this._hmacKey(secret, ['verify']);
    const sigBytes = Uint8Array.from(this._b64urlDecodeBin(sig));
    const ok = await crypto.subtle.verify('HMAC', key, sigBytes, new TextEncoder().encode(dataB64));
    if (!ok) throw new Error('bad_sig');
    return JSON.parse(this._b64urlDecode(dataB64));
  },

  // Session codes carry Raindrop tokens, so they are encrypted (AES-GCM), not just signed.
  async _aesKey(secret) {
    const enc = new TextEncoder();
    const base = await crypto.subtle.importKey('raw', enc.encode(secret), 'HKDF', false, ['deriveKey']);
    return crypto.subtle.deriveKey(
      { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: enc.encode('folio-session-code-v1') },
      base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  },
  async _seal(obj, secret) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await this._aesKey(secret), new TextEncoder().encode(JSON.stringify(obj)));
    return `v1.${this._b64urlEncodeBin(iv)}.${this._b64urlEncodeBin(new Uint8Array(ct))}`;
  },
  async _open(code, secret) {
    const [v, iv, ct] = code.split('.');
    if (v !== 'v1' || !iv || !ct) throw new Error('bad_format');
    const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: this._b64urlDecodeBin(iv) }, await this._aesKey(secret), this._b64urlDecodeBin(ct));
    return JSON.parse(new TextDecoder().decode(pt));
  },
  _b64urlEncodeBin(bytes) {
    let bin = '';
    for (const b of bytes) bin += String.fromCharCode(b);
    return btoa(bin).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
  },
  _b64urlDecodeBin(s) {
    s = s.replaceAll('-', '+').replaceAll('_', '/');
    while (s.length % 4) s += '=';
    return Uint8Array.from(atob(s), c => c.charCodeAt(0));
  },
  async _hmacKey(secret, usages) {
    return crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, usages);
  },

  async _hmacB64(data, secret) {
    const key = await this._hmacKey(secret, ['sign']);
    const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(data));
    return this._b64urlEncodeBin(new Uint8Array(sig));
  }
};
