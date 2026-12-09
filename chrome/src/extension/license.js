/**
 * Folio licensing — Polar.sh license keys (same org as the other studio
 * products).
 *
 * Plans: free (default) · pro ($2) · ai_pro ($5, includes metered AI).
 * Validation uses Polar's PUBLIC customer-portal endpoints — no backend
 * secret involved. 12h cache. Temporary trouble (network error, timeout,
 * 429, 5xx, non-JSON error page) keeps the last known plan for a 72h grace
 * window; only a definitive answer from Polar (key not granted, expired,
 * revoked, not found) downgrades — immediately.
 *
 * Benefit mapping: the AI Pro benefit id gives ai_pro; any other benefit on
 * a valid key from our org gives pro (so a new Lifetime/Yearly benefit can
 * never lock out a paying customer). Benefits of other studio products can
 * be listed in NON_FOLIO_BENEFITS to reject them.
 */
(function (root) {
  'use strict';

  const POLAR_API = 'https://api.polar.sh/v1/customer-portal/license-keys';
  const POLAR_ORG_ID = 'b0760693-97ab-4bd8-9367-d61530ea0f69';

  const BENEFIT_PLANS = {
    'db0d51d3-a276-4811-8e1f-01fbb39cc70d': 'pro',
    'a184a03b-6439-47d6-9a89-53da19780968': 'ai_pro',
  };
  // Benefit ids of OTHER products in the same Polar org (AdPilot, Mailskin,
  // Pulsar…). Keys carrying these are refused with not_a_folio_key.
  const NON_FOLIO_BENEFITS = new Set([]);

  const CACHE_MS = 12 * 60 * 60 * 1000;
  const GRACE_MS = 72 * 60 * 60 * 1000;
  const RETRY_MS = 5 * 60 * 1000;   // wait this long after a temporary failure
  const TIMEOUT_MS = 10 * 1000;
  const SK = 'folioLicense';

  const PLAN_FEATURES = {
    free:   { multiProfile: false, historyRestore: false, extBackup: false, deadLinks: false, sessions: false, autoRules: false, includedAI: false },
    pro:    { multiProfile: true,  historyRestore: true,  extBackup: true,  deadLinks: true,  sessions: true,  autoRules: true,  includedAI: false },
    ai_pro: { multiProfile: true,  historyRestore: true,  extBackup: true,  deadLinks: true,  sessions: true,  autoRules: true,  includedAI: true  },
  };

  // ---- Pure helpers (unit-tested in scripts/test-license.js) ----

  /** Plan for a benefit id: null = not a Folio key, else 'pro' | 'ai_pro'. */
  function planForBenefit(benefitId) {
    if (NON_FOLIO_BENEFITS.has(benefitId)) return null;
    return BENEFIT_PLANS[benefitId] || 'pro';
  }

  /** Is this HTTP response a temporary problem rather than Polar's verdict? */
  function isTransient(r) {
    if (!r) return true;                             // network error / timeout
    if (r.status === 408 || r.status === 429) return true;
    if (r.status >= 500) return true;
    if (!r.ok && !r.data) return true;               // HTML error page (proxy/WAF)
    return false;
  }

  /**
   * Classify a /validate response.
   * → { kind: 'granted', benefitId } | { kind: 'denied' } | { kind: 'transient' }
   */
  function classifyValidate(r) {
    if (isTransient(r)) return { kind: 'transient' };
    if (r.ok) {
      const s = r.data && r.data.status;
      if (s === 'granted') return { kind: 'granted', benefitId: r.data.benefit_id };
      if (s) return { kind: 'denied' };              // revoked / disabled / …
      return { kind: 'transient' };                  // 200 without a body we understand
    }
    return { kind: 'denied' };                       // 4xx with a JSON answer
  }

  /**
   * Next state after a validation attempt. `result` = classifyValidate().
   * → { plan, patch } — patch is what to persist (null = nothing).
   */
  function nextState(st, result, now) {
    if (result.kind === 'granted') {
      const plan = planForBenefit(result.benefitId) || 'free';
      return { plan, patch: { plan, checkedAt: now, failedAt: null } };
    }
    if (result.kind === 'denied') {
      return { plan: 'free', patch: { plan: 'free', checkedAt: now, failedAt: null } };
    }
    const age = now - (st.checkedAt || 0);
    const plan = age < CACHE_MS + GRACE_MS ? (st.plan || 'free') : 'free';
    return { plan, patch: { failedAt: now } };
  }

  /** Human-readable activation error from a failed /activate response. */
  function activationError(r) {
    if (isTransient(r)) {
      return 'Could not reach the license server. Check your connection and try again in a minute.';
    }
    const d = r.data && r.data.detail;
    const raw = Array.isArray(d) ? (d[0] && d[0].msg) : (typeof d === 'string' ? d : '');
    if (/activation/i.test(raw) && /limit|only supports|maximum/i.test(raw)) {
      return 'This key is already active on the maximum number of browsers. Deactivate it on a browser you no longer use (or from your Polar purchase email), then try again.';
    }
    if (/expired/i.test(raw)) return 'This license key has expired. Renew it from your Polar purchase email.';
    if (r.status === 404) return 'License key not found. Copy the full key from your purchase email and try again.';
    if (r.status === 422) return 'That does not look like a valid license key. Copy the full key from your purchase email.';
    return raw || 'The license server rejected this key. Contact support@lobtailstudio.com if you think this is a mistake.';
  }

  // ---- Storage / network ----

  async function _load() {
    const { [SK]: st } = await chrome.storage.local.get([SK]);
    return st || {};
  }
  async function _save(patch) {
    const st = await _load();
    await chrome.storage.local.set({ [SK]: { ...st, ...patch } });
  }

  /** POST to Polar. Returns null on network error / timeout. */
  async function _post(path, body) {
    const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = ctrl ? setTimeout(() => ctrl.abort(), TIMEOUT_MS) : null;
    try {
      const res = await fetch(`${POLAR_API}/${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: ctrl ? ctrl.signal : undefined,
      });
      let data = null;
      try { data = await res.json(); } catch (_) {}
      return { ok: res.ok, status: res.status, data };
    } catch (_) {
      return null;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async function activate(licenseKey) {
    const key = String(licenseKey || '').trim();
    if (!key) throw new Error('Enter your license key.');

    const r = await _post('activate', {
      key, organization_id: POLAR_ORG_ID,
      label: 'folio-' + (new Date().toISOString().slice(0, 10)),
    });
    if (!r || !r.ok) throw new Error(activationError(r));

    const lk = (r.data && r.data.license_key) || {};
    if (lk.status !== 'granted') {
      throw new Error('This license key is not active (it may have been refunded or cancelled). Contact support@lobtailstudio.com if you think this is a mistake.');
    }

    const activationId = (r.data && r.data.id) || '';
    const foreignOrg = lk.organization_id && lk.organization_id !== POLAR_ORG_ID;
    const plan = foreignOrg ? null : planForBenefit(lk.benefit_id);
    if (!plan) {
      // Another product's key — release the slot we just consumed there.
      _post('deactivate', { key, organization_id: POLAR_ORG_ID, activation_id: activationId }).catch(() => {});
      throw new Error('not_a_folio_key');
    }

    await _save({ key, activationId, plan, checkedAt: Date.now(), failedAt: null });
    return { plan };
  }

  async function deactivate() {
    const st = await _load();
    // Local state clears instantly; slot release at Polar is best-effort.
    await chrome.storage.local.remove([SK]);
    if (st.key && st.activationId) {
      _post('deactivate', {
        key: st.key, organization_id: POLAR_ORG_ID, activation_id: st.activationId,
      }).catch(() => {});
    }
    return { ok: true };
  }

  /** Current plan with cache + grace. Never throws. */
  async function getPlan({ force = false } = {}) {
    const st = await _load();
    if (!st.key) return 'free';
    const now = Date.now();
    const age = now - (st.checkedAt || 0);
    if (!force && age < CACHE_MS) return st.plan || 'free';
    // Recent temporary failure: don't hammer Polar, answer from grace.
    if (!force && st.failedAt && now - st.failedAt < RETRY_MS) {
      return nextState(st, { kind: 'transient' }, now).plan;
    }

    const r = await _post('validate', {
      key: st.key, organization_id: POLAR_ORG_ID, activation_id: st.activationId,
    });
    const { plan, patch } = nextState(st, classifyValidate(r), now);
    try { await _save(patch); } catch (_) {}
    return plan;
  }

  async function status() {
    const st = await _load();
    const plan = await getPlan();
    return {
      plan,
      features: PLAN_FEATURES[plan] || PLAN_FEATURES.free,
      hasKey: !!st.key,
      keyMasked: st.key ? st.key.slice(0, 9) + '…' + st.key.slice(-4) : null,
      checkedAt: st.checkedAt || null,
      aiUsage: st.aiUsage || null, // { used, limit, month } — updated by AI calls
    };
  }

  async function can(feature) {
    const plan = await getPlan();
    return !!(PLAN_FEATURES[plan] || PLAN_FEATURES.free)[feature];
  }

  async function getKey() {
    return (await _load()).key || null;
  }

  async function recordAiUsage(used, limit) {
    const month = new Date().toISOString().slice(0, 7);
    await _save({ aiUsage: { used, limit, month } });
  }

  root.FolioLicense = {
    activate, deactivate, getPlan, status, can, getKey, recordAiUsage, PLAN_FEATURES,
    _test: { planForBenefit, isTransient, classifyValidate, nextState, activationError, CACHE_MS, GRACE_MS },
  };
})(typeof self !== 'undefined' ? self : this);
