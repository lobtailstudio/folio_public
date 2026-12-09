// OAuth2 flow for Raindrop.io authentication

class RaindropOAuth {
  constructor() {
    this.AUTHORIZE_URL = 'https://raindrop.io/oauth/authorize';
    this.TOKEN_URL = 'https://raindrop.io/oauth/access_token';
    this.API_BASE = 'https://api.raindrop.io/rest/v1';
    this.DEFAULT_MANAGED_BASE = 'https://oauth.folio.lobtailstudio.com';
  }

  async startAuthFlow() {
    try {
      console.log('🔐 Starting OAuth authentication flow...');
      const config = await chrome.storage.local.get(['clientId','managedOAuth','managedOAuthBaseUrl','redirectUri']);
      console.log('🔐 Auth config loaded:', {
        hasManagedOAuth: !!config.managedOAuth,
        hasClientId: !!config.clientId,
        hasBaseUrl: !!config.managedOAuthBaseUrl,
        hasRedirectUri: !!config.redirectUri
      });

      // Managed mode via Cloudflare Worker
      if (config.managedOAuth !== false) { // managed is the default; manual only when explicitly chosen
        console.log('🔐 Using managed OAuth flow');
        return await this.startManagedAuthFlow(config.managedOAuthBaseUrl || this.DEFAULT_MANAGED_BASE);
      }

      // Local (direct) mode
      if (!config.clientId) {
        throw new Error('Client ID must be configured first');
      }

      // Use chrome.identity.getRedirectURL() to get the proper redirect URI
      const redirectUri = config.redirectUri || chrome.identity.getRedirectURL();
      console.log('Using redirect URI:', redirectUri);

      // Generate state parameter for security
      const state = this.generateRandomString(32);
      await chrome.storage.local.set({ oauthState: state });

      // Build authorization URL
      const authUrl = new URL(this.AUTHORIZE_URL);
      authUrl.searchParams.append('client_id', config.clientId);
      authUrl.searchParams.append('redirect_uri', redirectUri);
      authUrl.searchParams.append('response_type', 'code');
      authUrl.searchParams.append('state', state);

      console.log('Starting OAuth with URL:', authUrl.toString());

      // Launch the OAuth flow using chrome.identity
      const redirectUrl = await chrome.identity.launchWebAuthFlow({
        url: authUrl.toString(),
        interactive: true
      });

      console.log('OAuth redirect URL received:', redirectUrl);

      // Parse the authorization code from the redirect URL
      const urlParams = new URL(redirectUrl);
      const code = urlParams.searchParams.get('code');
      const returnedState = urlParams.searchParams.get('state');
      const error = urlParams.searchParams.get('error');

      if (error) {
        throw new Error(`OAuth error: ${error}`);
      }

      if (!code) {
        throw new Error('No authorization code received');
      }

      // Verify state parameter
      const { oauthState } = await chrome.storage.local.get(['oauthState']);
      if (returnedState !== oauthState) {
        throw new Error('Invalid state parameter');
      }

      // Exchange authorization code for access token
      await this.exchangeCodeForToken(code, redirectUri);

      // Clean up state
      await chrome.storage.local.remove(['oauthState']);

      return { success: true, message: 'Authentication successful' };

    } catch (error) {
      console.error('OAuth flow failed:', error);
      throw error;
    }
  }

  async startManagedAuthFlow(baseUrl) {
    console.log('🔐 Starting managed OAuth flow with base URL:', baseUrl);

    // Start OAuth via Cloudflare Worker proxy
    const { redirectUri: stored } = await chrome.storage.local.get(['redirectUri']);
    const redirectUri = stored || chrome.identity.getRedirectURL();
    const startUrl = new URL(baseUrl.replace(/\/$/, '') + '/auth/start');
    startUrl.searchParams.set('ext_redirect', redirectUri);

    console.log('🔐 Managed OAuth: Starting auth with URL:', startUrl.toString());
    console.log('🔐 Managed OAuth: Extension redirect URI:', redirectUri);

    // Verify extension identity URL format
    if (!redirectUri.includes('chrome-extension://')) {
      console.warn('⚠️ Redirect URI may be invalid:', redirectUri);
    }

    let redirectUrl;
    try {
      redirectUrl = await chrome.identity.launchWebAuthFlow({
        url: startUrl.toString(),
        interactive: true
      });
    } catch (e) {
      // Raindrop's 2-step verification sometimes drops the sign-in window on the
      // dashboard instead of returning here. The login itself is saved, so a second try works.
      throw new Error(`Sign-in was not completed (${e && e.message ? e.message : 'no details'}). If Raindrop asked for a 2FA code, just press Connect again. Extension address: ${redirectUri}`);
    }

    // Expect session_code on the redirect back to the extension
    console.log('Managed OAuth: Redirect URL received (redacted)');
    const urlParams = new URL(redirectUrl);
    const sessionCode = urlParams.searchParams.get('session_code');
    const error = urlParams.searchParams.get('error');

    if (error) throw new Error(`OAuth error: ${error}`);
    if (!sessionCode) throw new Error('No session code received');

    // Exchange session_code for tokens via Worker
    // POST keeps the one-time code out of URLs and server logs.
    const res = await fetch(baseUrl.replace(/\/$/, '') + '/auth/fetch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ session_code: sessionCode })
    });
    if (!res.ok) {
      const errorText = await res.text();
      console.error('Managed OAuth: /auth/fetch failed:', res.status, errorText);
      throw new Error(`Failed to fetch tokens: ${res.status} - ${errorText}`);
    }

    const responseText = await res.text();
    let tokenData;
    try {
      tokenData = JSON.parse(responseText);
    } catch (e) {
      console.error('Managed OAuth: Invalid JSON response');
      throw new Error('Worker returned invalid JSON');
    }

    if (!tokenData || !tokenData.access_token) {
      console.error('Managed OAuth: /auth/fetch returned unexpected payload format');

      if (tokenData && tokenData.error) {
        throw new Error(`Worker error: ${tokenData.error}${tokenData.error_description ? ` - ${tokenData.error_description}` : ''}`);
      }
      throw new Error('Worker returned an invalid response (no access_token)');
    }

    try {
      await chrome.storage.local.set({
        accessToken: tokenData.access_token,
        refreshToken: tokenData.refresh_token,
        tokenExpiresAt: Date.now() + ((tokenData.expires_in || 3600) * 1000)
      });
    } catch (e) {
      console.error('Failed to save tokens to storage:', e);
      throw new Error('Failed to save tokens');
    }

    return { success: true, message: 'Authentication successful' };
  }

  async exchangeCodeForToken(authCode, redirectUri) {
    try {
      const config = await chrome.storage.local.get(['clientId', 'clientSecret']);

      const response = await fetch(this.TOKEN_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          client_id: config.clientId,
          client_secret: config.clientSecret,
          redirect_uri: redirectUri,
          code: authCode,
          grant_type: 'authorization_code'
        })
      });

      if (!response.ok) {
        const errorData = await response.text();
        throw new Error(`Token exchange failed: ${response.status} - ${errorData}`);
      }

      const tokenData = await response.json();

      // Save tokens to storage
      await chrome.storage.local.set({
        accessToken: tokenData.access_token,
        refreshToken: tokenData.refresh_token,
        tokenExpiresAt: Date.now() + (tokenData.expires_in * 1000)
      });

      console.log('Access token obtained and saved');
      return tokenData;

    } catch (error) {
      console.error('Token exchange failed:', error);
      throw error;
    }
  }

  generateRandomString(length) {
    const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
    return Array.from(crypto.getRandomValues(new Uint8Array(length)), b => chars[b % chars.length]).join('');
  }
}

window.RaindropOAuth = RaindropOAuth;
