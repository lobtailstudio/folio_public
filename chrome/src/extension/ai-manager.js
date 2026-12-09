/**
 * AI Manager - Core module for AI-powered bookmark organization
 * Supports multiple AI providers: Claude, OpenAI, Gemini
 */

class AIManager {
    constructor() {
        this.provider = null;
        this.config = null;
    }

    /**
     * Initialize AI manager with stored configuration
     */
    async initialize() {
        const { provider, config } = await this.getConfig();
        const byok = (provider && config && provider !== 'folio') ? { provider, config } : null;
        // AI Pro plan: included AI comes first (the customer paid for it) —
        // no key, no model picking. A BYOK key, when present, is the
        // automatic fallback once the monthly quota is used up.
        if (typeof FolioLicense !== 'undefined' && await FolioLicense.can('includedAI')) {
            this.provider = 'folio';
            this.config = {};
            this.fallback = byok;
            return true;
        }
        if (byok) {
            this.provider = byok.provider;
            this.config = byok.config;
            return true;
        }
        return false;
    }

    /** Plan-aware status for the options UI. */
    async getStatus() {
        const { provider, config } = await this.getConfig();
        const lic = (typeof FolioLicense !== 'undefined') ? await FolioLicense.status() : { plan: 'free', features: {} };
        const effective = lic.features.includedAI ? 'folio' : ((provider && config) ? provider : null);
        return {
            configuredProvider: provider || null,
            effectiveProvider: effective,
            model: config?.model || null,
            plan: lic.plan,
            includedAI: !!lic.features.includedAI,
            aiUsage: lic.aiUsage || null,
        };
    }

    /** Customizable organize prompt. {{BOOKMARKS}} is replaced with the JSON list. */
    async getOrganizePrompt() {
        const { aiCustomPrompt } = await chrome.storage.local.get(['aiCustomPrompt']);
        return {
            prompt: aiCustomPrompt || AIManager.DEFAULT_ORGANIZE_PROMPT,
            isCustom: !!aiCustomPrompt,
            defaultPrompt: AIManager.DEFAULT_ORGANIZE_PROMPT,
        };
    }

    async setOrganizePrompt(prompt) {
        const trimmed = (prompt || '').trim();
        if (!trimmed || trimmed === AIManager.DEFAULT_ORGANIZE_PROMPT.trim()) {
            await chrome.storage.local.remove(['aiCustomPrompt']);
            return { isCustom: false };
        }
        if (!trimmed.includes('{{BOOKMARKS}}')) throw new Error('prompt_missing_placeholder');
        await chrome.storage.local.set({ aiCustomPrompt: trimmed });
        return { isCustom: true };
    }

    /**
     * Save AI configuration for a specific provider
     */
    async saveConfig(provider, apiKey, model) {
        // Save current provider
        await chrome.storage.local.set({ aiProvider: provider });

        // Save provider-specific config
        const providerConfigKey = `aiConfig_${provider}`;
        const config = {
            apiKey,
            model,
            savedAt: new Date().toISOString()
        };

        await chrome.storage.local.set({
            [providerConfigKey]: config
        });

        this.provider = provider;
        this.config = config;
    }

    /**
     * Get stored configuration for current or specific provider
     */
    async getConfig(provider = null) {
        const stored = await chrome.storage.local.get(['aiProvider']);
        const currentProvider = provider || stored.aiProvider;

        if (!currentProvider) {
            return { provider: null, config: null };
        }

        const providerConfigKey = `aiConfig_${currentProvider}`;
        const configData = await chrome.storage.local.get([providerConfigKey]);

        return {
            provider: currentProvider,
            config: configData[providerConfigKey] || null
        };
    }

    /**
     * Test AI connection
     */
    async testConnection() {
        if (!this.provider || !this.config) {
            throw new Error('AI provider not configured');
        }

        // The test button runs right after saving a BYOK key: test that key,
        // even when included AI is the primary provider.
        if (this.fallback) {
            return await this._adapterFor(this.fallback.provider, this.fallback.config).test();
        }
        const adapter = this.getAdapter();
        return await adapter.test();
    }

    /**
     * Get appropriate adapter for current provider
     */
    getAdapter() {
        if (this.provider === 'folio') {
            const fallback = this.fallback ? this._adapterFor(this.fallback.provider, this.fallback.config) : null;
            return new FolioAdapter({ ...this.config, fallback });
        }
        return this._adapterFor(this.provider, this.config);
    }

    _adapterFor(provider, config) {
        switch (provider) {
            case 'claude':
                return new ClaudeAdapter(config);
            case 'openai':
                return new OpenAIAdapter(config);
            case 'gemini':
                return new GeminiAdapter(config);
            default:
                throw new Error(`Unknown provider: ${provider}`);
        }
    }

    /**
     * Analyze topics using AI
     */
    async analyzeTopics(bookmarks, adapter) {
        // Prepare bookmark data for AI
        const bookmarkData = bookmarks.map(b => ({
            id: b.id,
            title: b.title,
            url: b.url
        }));

        const { prompt: template } = await this.getOrganizePrompt();
        const prompt = template.replace('{{BOOKMARKS}}', JSON.stringify(bookmarkData));

        const response = await adapter.analyze(prompt);
        return this.parseAIResponse(response);
    }

    /**
     * Parse AI response and extract JSON
     */
    parseAIResponse(response) {
        try {
            // Try to find JSON in the response
            const jsonMatch = response.match(/\[[\s\S]*\]/);
            if (jsonMatch) {
                return JSON.parse(jsonMatch[0]);
            }
            return [];
        } catch (e) {
            console.error('Failed to parse AI response:', e);
            return [];
        }
    }

}

/**
 * Claude (Anthropic) Adapter
 */
class ClaudeAdapter {
    constructor(config) {
        this.apiKey = config.apiKey;
        this.model = config.model || 'claude-3-5-sonnet-20241022';
        this.baseUrl = 'https://api.anthropic.com/v1';
    }

    async test() {
        console.log('[Claude] Testing connection...', { model: this.model, baseUrl: this.baseUrl });

        const response = await fetch(`${this.baseUrl}/messages`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'x-api-key': this.apiKey,
                'anthropic-version': '2023-06-01'
            },
            body: JSON.stringify({
                model: this.model,
                max_tokens: 100,
                messages: [{
                    role: 'user',
                    content: 'Hello! Just testing the connection. Reply with "OK".'
                }]
            })
        });

        console.log('[Claude] Response status:', response.status);

        if (!response.ok) {
            const errorText = await response.text();
            console.error('[Claude] API Error:', errorText);
            let errorObj;
            try {
                errorObj = JSON.parse(errorText);
            } catch (e) {
                errorObj = { message: errorText };
            }
            throw new Error(`Claude API error (${response.status}): ${errorObj.error?.message || errorObj.message || errorText}`);
        }

        const data = await response.json();
        console.log('[Claude] Test successful!', data);
        return {
            success: true,
            model: this.model,
            response: data.content[0].text
        };
    }

    async analyze(prompt) {
        const response = await fetch(`${this.baseUrl}/messages`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'x-api-key': this.apiKey,
                'anthropic-version': '2023-06-01'
            },
            body: JSON.stringify({
                model: this.model,
                max_tokens: 4096,
                messages: [{
                    role: 'user',
                    content: prompt
                }]
            })
        });

        if (!response.ok) {
            const error = await response.text();
            throw new Error(`Claude API error: ${error}`);
        }

        const data = await response.json();
        return data.content[0].text;
    }
}

/**
 * OpenAI Adapter
 */
class OpenAIAdapter {
    constructor(config) {
        this.apiKey = config.apiKey;
        this.model = config.model || 'gpt-4o';
        this.baseUrl = 'https://api.openai.com/v1';
    }

    async test() {
        console.log('[OpenAI] Testing connection...', { model: this.model, baseUrl: this.baseUrl });

        const response = await fetch(`${this.baseUrl}/chat/completions`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${this.apiKey}`
            },
            body: JSON.stringify({
                model: this.model,
                max_tokens: 100,
                messages: [{
                    role: 'user',
                    content: 'Hello! Just testing the connection. Reply with "OK".'
                }]
            })
        });

        console.log('[OpenAI] Response status:', response.status);

        if (!response.ok) {
            const errorText = await response.text();
            console.error('[OpenAI] API Error:', errorText);
            let errorObj;
            try {
                errorObj = JSON.parse(errorText);
            } catch (e) {
                errorObj = { message: errorText };
            }

            // Friendly error messages for common issues
            let errorMessage = errorObj.error?.message || errorObj.message || errorText;
            if (response.status === 429) {
                errorMessage = '⚠️ Kredi limiti aşıldı. Lütfen OpenAI hesabınıza kredi ekleyin: https://platform.openai.com/settings/organization/billing';
            } else if (response.status === 401) {
                errorMessage = '🔑 API key geçersiz. Lütfen kontrol edin: https://platform.openai.com/api-keys';
            } else if (response.status === 404) {
                errorMessage = `❌ Model "${this.model}" bulunamadı. Hesabınızda bu modele erişim olmayabilir.`;
            }

            throw new Error(errorMessage);
        }

        const data = await response.json();
        console.log('[OpenAI] Test successful!', data);
        return {
            success: true,
            model: this.model,
            response: data.choices[0].message.content
        };
    }

    async analyze(prompt) {
        const response = await fetch(`${this.baseUrl}/chat/completions`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${this.apiKey}`
            },
            body: JSON.stringify({
                model: this.model,
                max_tokens: 4096,
                messages: [{
                    role: 'user',
                    content: prompt
                }]
            })
        });

        if (!response.ok) {
            const error = await response.text();
            throw new Error(`OpenAI API error: ${error}`);
        }

        const data = await response.json();
        return data.choices[0].message.content;
    }
}

/**
 * Google Gemini Adapter
 */
class GeminiAdapter {
    constructor(config) {
        this.apiKey = config.apiKey;
        this.model = config.model || 'gemini-1.5-flash-latest';
        this.baseUrl = 'https://generativelanguage.googleapis.com/v1';
    }

    async test() {
        console.log('[Gemini] Testing connection...', { model: this.model, baseUrl: this.baseUrl });

        const response = await fetch(
            `${this.baseUrl}/models/${this.model}:generateContent?key=${this.apiKey}`,
            {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json'
                },
                body: JSON.stringify({
                    contents: [{
                        parts: [{
                            text: 'Hello! Just testing the connection. Reply with "OK".'
                        }]
                    }],
                    generationConfig: {
                        maxOutputTokens: 100
                    }
                })
            }
        );

        console.log('[Gemini] Response status:', response.status);

        if (!response.ok) {
            const errorText = await response.text();
            console.error('[Gemini] API Error:', errorText);
            let errorObj;
            try {
                errorObj = JSON.parse(errorText);
            } catch (e) {
                errorObj = { message: errorText };
            }

            // Friendly error messages
            let errorMessage = errorObj.error?.message || errorObj.message || errorText;
            if (response.status === 400) {
                errorMessage = `🔑 API key veya model hatası: ${errorMessage}`;
            } else if (response.status === 404) {
                errorMessage = `❌ Model "${this.model}" bulunamadı. API versiyonunu kontrol edin.`;
            } else if (response.status === 429) {
                errorMessage = '⚠️ Rate limit aşıldı. 15 istek/dakika limitine ulaştınız. Biraz bekleyin.';
            }

            throw new Error(errorMessage);
        }

        const data = await response.json();
        console.log('[Gemini] Test successful!', data);
        return {
            success: true,
            model: this.model,
            response: data.candidates[0].content.parts[0].text
        };
    }

    async analyze(prompt) {
        const response = await fetch(
            `${this.baseUrl}/models/${this.model}:generateContent?key=${this.apiKey}`,
            {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json'
                },
                body: JSON.stringify({
                    contents: [{
                        parts: [{
                            text: prompt
                        }]
                    }],
                    generationConfig: {
                        maxOutputTokens: 8192
                    }
                })
            }
        );

        if (!response.ok) {
            const error = await response.text();
            throw new Error(`Gemini API error: ${error}`);
        }

        const data = await response.json();
        return data.candidates[0].content.parts[0].text;
    }
}

// Export for use in other modules
