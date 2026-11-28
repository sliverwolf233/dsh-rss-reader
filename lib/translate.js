/**
 * Machine translation for the reader panel.
 *
 * A provider chain, each step routed through the plugin's proxy-aware fetch:
 *
 * 0. Bilibili Index-Translate — the free public OpenAI-compatible endpoint
 *    (index-translate.bilibili.com, no key, dedicated translation model).
 *    Mainland-direct and fast, so it leads the chain; always called
 *    without the proxy (domestic endpoint, proxy detours only hurt);
 * 1. Bing — the Edge browser's token endpoint plus the public Translator
 *    v3 endpoint. Free, batch-capable, precise language detection. The token
 *    endpoint is unofficial and may be unavailable in some networks, which is
 *    exactly why the chain continues;
 * 2. Google — the keyless `translate_a` gtx endpoint (auto-detect);
 * 3. MyMemory — keyless community API as the last resort (heuristic source
 *    language, small daily quota).
 *
 * Every provider returns items aligned 1:1 with the input texts:
 * `{ detected: string | null, text: string }`.
 *
 * @module rss-reader/translate
 */

import { proxyFetch } from "./hub.js";

/** Per-request timeout for translation calls (ms). */
const REQUEST_TIMEOUT_MS = 8000;
/** Total budget for one translateTexts call across all providers (ms). */
const BUDGET_MS = 40000;
/** Consecutive failures after which one provider cools down. */
const COOLDOWN_FAILURES = 2;
/** How long a tripped provider is skipped (ms). */
const COOLDOWN_MS = 600000;
/** Bing v3 accepts arrays; keep one request at most this size. */
const BING_BATCH = 40;
/** Google gtx is single-text; cap the parallel GETs. */
const GOOGLE_PARALLEL = 4;
/** Bilibili Index-Translate free public API (OpenAI-compatible, no key). */
const BILIBILI_API = "https://index-translate.bilibili.com/v1/chat/completions";
const BILIBILI_MODEL = "Index-Translate-35B-A3B";
/** The LLM endpoint is slower than plain MT: give it a wider per-request window. */
const BILIBILI_TIMEOUT_MS = 25000;
/** Concurrency for the single-text bilibili calls. */
const BILIBILI_PARALLEL = 4;
/** Language codes the Index-Translate prompt grammar knows, with Chinese names. */
const BILIBILI_LANGS = new Map(Object.entries({
	en: "英语", zh: "中文", de: "德语", fr: "法语", es: "西班牙语", ja: "日语", ko: "韩语",
	pt: "葡萄牙语", ru: "俄语", ar: "阿拉伯语", it: "意大利语", nl: "荷兰语", pl: "波兰语",
	ro: "罗马尼亚语", sv: "瑞典语", tr: "土耳其语", hi: "印地语", vi: "越南语", th: "泰语",
	id: "印尼语", ms: "马来语", fil: "菲律宾语"
}));

/** One cached Bing bearer token with its expiry. */
const bingToken = { value: null, expiresAt: 0, loading: null };

/**
 * Per-provider circuit breaker, in memory: `consecutive` failure streak and
 * the epoch ms until which the provider is skipped after the streak trips.
 */
const providerState = new Map();

/** Read one provider's breaker state, creating it on first use. */
function breakerOf(name) {
	let state = providerState.get(name);
	if (state === undefined) {
		state = { consecutive: 0, until: 0 };
		providerState.set(name, state);
	}
	return state;
}

/** True when one provider is inside its cooldown window. */
function isCoolingDown(name) {
	return breakerOf(name).until > Date.now();
}

/** Record one provider outcome: success resets the streak, failure grows it. */
function recordOutcome(name, ok) {
	const state = breakerOf(name);
	if (ok) {
		state.consecutive = 0;
		state.until = 0;
		return;
	}
	state.consecutive += 1;
	if (state.consecutive >= COOLDOWN_FAILURES) state.until = Date.now() + COOLDOWN_MS;
}

/** Test hook: forget every provider streak and cooldown. */
export function resetTranslationState() {
	providerState.clear();
	bingToken.value = null;
	bingToken.expiresAt = 0;
}

/** Target-code aliases: unified input code → provider-native code. */
const CODE_ALIASES = new Map([["zh-CHS", "zh-CN"], ["zh-Hant", "zh-TW"], ["zh-Hans", "zh-CN"], ["iw", "he"]]);

/** Normalize one target code for a provider that uses BCP-47-like codes. */
function bcp47(code) {
	return CODE_ALIASES.get(code) ?? code;
}

/** True when the text contains CJK ideographs or kana (source-language heuristic). */
function isCJK(text) {
	return /[\u2E80-\u9FFF\u3040-\u30FF\uAC00-\uD7AF]/.test(text);
}

/** fetch JSON (or text) through the proxy with the per-request timeout. */
async function request(url, init, { proxyUrl, timeoutMs }) {
	const signal = AbortSignal.timeout(timeoutMs);
	const mergedSignal = init?.signal === undefined ? signal : AbortSignal.any([signal, init.signal]);
	const response = await proxyFetch(url, { ...init, signal: mergedSignal }, proxyUrl);
	if (!response.ok) throw new Error(`HTTP ${response.status} for ${url.startsWith("https://api.cognitive") ? "the translator API" : new URL(url).hostname}`);
	return response;
}

/** Throw when the call-wide budget is spent, so the chain stops early. */
function checkBudget(deadline) {
	if (Date.now() > deadline) throw new Error("translation budget exceeded");
}

// [bilibili-lang-start]
/**
 * Map one unified target code to a language code the bilibili API accepts.
 * Self-contained (module deps inlined) so tests can slice and evaluate it —
 * the same extraction pattern test/run.mjs uses for the LLM gate.
 */
function bilibiliLang(code) {
	const normalized = String(code ?? "").toLowerCase();
	const primary = normalized.split("-")[0];
	if (primary === "zh") return "zh"; // Simplified output only; the API has no zh-TW mode.
	const known = new Set(["en", "de", "fr", "es", "ja", "ko", "pt", "ru", "ar", "it", "nl", "pl", "ro", "sv", "tr", "hi", "vi", "th", "id", "ms", "fil"]);
	return known.has(primary) ? primary : null;
}
// [bilibili-lang-end]

/** Strip a thinking block the model may emit despite enable_thinking:false. */
function stripThink(text) {
	let out = typeof text === "string" ? text : "";
	const fence = out.indexOf("```output");
	if (fence >= 0) out = out.slice(fence + 8);
	out = out.trim();
	out = out.replace(/^```(?:md|markdown)?\s*/i, "").replace(/```\s*$/, "").trim();
	return out;
}

/**
 * Provider 0: Bilibili Index-Translate free public API. Single-text
 * OpenAI-compatible chat completions with the canonical instTrans prompt
 * ("translate the following text into {language}; output only the
 * translation"). The domestic endpoint is always called directly — routing
 * a mainland CDN through a proxy only adds failure modes.
 */
async function bilibiliTranslate(texts, to, ctx) {
	const lang = bilibiliLang(to);
	if (lang === null) throw new Error(`unsupported target language for bilibili: ${to}`);
	const head = `请将以下文本翻译为${BILIBILI_LANGS.get(lang)}，直接输出翻译结果，不要进行任何解释。\n\n`;
	const items = new Array(texts.length);
	for (let offset = 0; offset < texts.length; offset += BILIBILI_PARALLEL) {
		checkBudget(ctx.deadline);
		const batch = texts.slice(offset, offset + BILIBILI_PARALLEL);
		await Promise.all(batch.map(async (text, index) => {
			const response = await request(BILIBILI_API, {
				method: "POST",
				headers: { "Content-Type": "application/json", "User-Agent": "Index-Translate-Client/1.0" },
				body: JSON.stringify({
					model: BILIBILI_MODEL,
					messages: [{ role: "user", content: head + text }],
					temperature: 0,
					max_tokens: 1024,
					// Keep reasoning OFF: with thinking enabled the CoT text can
					// replace the translation in the response.
					chat_template_kwargs: { enable_thinking: false }
				})
			}, { ...ctx, proxyUrl: "", timeoutMs: BILIBILI_TIMEOUT_MS });
			const data = await response.json();
			const translated = stripThink(data?.choices?.[0]?.message?.content);
			if (translated.length === 0) throw new Error("unexpected bilibili response shape");
			items[offset + index] = { detected: null, text: translated };
		}));
	}
	return items;
}

/** Fetch a fresh Edge translate token (cached until ~2 min before expiry). */
async function bingAuthToken(ctx) {
	const now = Date.now();
	if (bingToken.value !== null && bingToken.expiresAt > now + 120000) return bingToken.value;
	bingToken.loading ??= (async () => {
		const response = await request("https://edge.microsoft.com/translate/auth", { method: "GET" }, ctx);
		const text = (await response.text()).trim();
		const payload = text.split(".")[1];
		if (payload === undefined) throw new Error("the token endpoint returned no JWT");
		const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
		const expiresAt = Number.isFinite(claims.exp) ? claims.exp * 1000 : now + 300000;
		bingToken.value = text;
		bingToken.expiresAt = expiresAt;
		return text;
	})().finally(() => {
		bingToken.loading = null;
	});
	return bingToken.loading;
}

/** Provider 1: Bing Translator v3 with the Edge token (batch). */
async function bingTranslate(texts, to, ctx) {
	const token = await bingAuthToken(ctx);
	const items = [];
	for (let offset = 0; offset < texts.length; offset += BING_BATCH) {
		checkBudget(ctx.deadline);
		const batch = texts.slice(offset, offset + BING_BATCH);
		const response = await request(`https://api.cognitive.microsofttranslator.com/translate?api-version=3.0&to=${encodeURIComponent(bcp47(to))}`, {
			method: "POST",
			headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
			body: JSON.stringify(batch.map((text) => ({ Text: text })))
		}, ctx);
		const data = await response.json();
		if (!Array.isArray(data) || data.length !== batch.length) throw new Error("unexpected Bing response shape");
		for (const entry of data) {
			const translated = Array.isArray(entry?.translations) && typeof entry.translations[0]?.text === "string" ? entry.translations[0].text : "";
			items.push({ detected: typeof entry?.detectedLanguage?.language === "string" ? entry.detectedLanguage.language : null, text: translated });
		}
	}
	return items;
}

/** Provider 2: the keyless Google gtx endpoint (auto-detect, one GET per text). */
async function googleTranslate(texts, to, ctx) {
	const target = bcp47(to);
	const items = new Array(texts.length);
	for (let offset = 0; offset < texts.length; offset += GOOGLE_PARALLEL) {
		checkBudget(ctx.deadline);
		const batch = texts.slice(offset, offset + GOOGLE_PARALLEL);
		await Promise.all(batch.map(async (text, index) => {
			const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=${encodeURIComponent(target)}&dt=t&q=${encodeURIComponent(text)}`;
			const response = await request(url, { method: "GET" }, ctx);
			const data = await response.json();
			if (!Array.isArray(data) || !Array.isArray(data[0])) throw new Error("unexpected Google response shape");
			const translated = data[0].map((segment) => (Array.isArray(segment) && typeof segment[0] === "string" ? segment[0] : "")).join("");
			items[offset + index] = { detected: typeof data[2] === "string" ? data[2] : null, text: translated };
		}));
	}
	return items;
}

/** Provider 3: MyMemory (keyless, heuristic source language, last resort). */
async function myMemoryTranslate(texts, to, ctx) {
	const target = bcp47(to);
	const items = new Array(texts.length);
	for (let offset = 0; offset < texts.length; offset += GOOGLE_PARALLEL) {
		checkBudget(ctx.deadline);
		const batch = texts.slice(offset, offset + GOOGLE_PARALLEL);
		await Promise.all(batch.map(async (text, index) => {
			const source = isCJK(text) ? "zh-CN" : "en";
			const url = `https://api.mymemory.translated.net/get?q=${encodeURIComponent(text)}&langpair=${source}|${encodeURIComponent(target)}`;
			const response = await request(url, { method: "GET" }, ctx);
			const data = await response.json();
			const translated = typeof data?.responseData?.translatedText === "string" ? data.responseData.translatedText : "";
			if (translated.length === 0) throw new Error("unexpected MyMemory response shape");
			items[offset + index] = { detected: source, text: translated };
		}));
	}
	return items;
}

/** The external chain after bilibili, first success wins. */
const PROVIDERS = [
	["bing", bingTranslate],
	["google", googleTranslate],
	["mymemory", myMemoryTranslate]
];

/**
 * Translate a batch of texts to one target language.
 *
 * The Bilibili Index-Translate free API leads the chain (mainland-direct,
 * keyless, dedicated 35B translation model); `bilibili: false` skips it.
 * Providers that failed `COOLDOWN_FAILURES` times in a row are skipped for
 * `COOLDOWN_MS`, and the whole chain shares one time budget, so a call
 * settles (success or the thrown aggregate) well inside `budgetMs`.
 *
 * An injected `llmTranslate(texts, to)` function (the Harness translator
 * service, wired in index.js) runs as the last provider `harness` — skipped
 * when absent, same cooldown and budget.
 *
 * @param {string[]} texts - 1..50 non-empty strings.
 * @param {string} to - target code such as 'zh-CHS', 'zh-CN', or 'en'.
 * @param {object} options - `{ proxyUrl?: string, timeoutMs?: number,
 *   budgetMs?: number, bilibili?: boolean, llmTranslate?: Function }`
 *   (tests shrink the timers).
 * @returns `{ to, provider, items: Array<{ detected, text }> }` aligned with
 * the input order.
 * @throws {Error} when every provider fails (or is cooling down / out of
 * budget); the message names each attempt.
 */
export async function translateTexts(texts, to, { proxyUrl = "", timeoutMs = REQUEST_TIMEOUT_MS, budgetMs = BUDGET_MS, bilibili = true, llmTranslate = null } = {}) {
	const failures = [];
	const deadline = Date.now() + budgetMs;
	const chain = [];
	if (bilibili !== false) chain.push(["bilibili", bilibiliTranslate]);
	chain.push(...PROVIDERS);
	if (typeof llmTranslate === "function") chain.push(["harness", (batch, target) => llmTranslate(batch, target)]);
	for (const [name, provider] of chain) {
		if (isCoolingDown(name)) {
			failures.push(`${name}: skipped — cooling down after repeated failures`);
			continue;
		}
		if (Date.now() > deadline) {
			failures.push(`${name}: skipped — translation budget exceeded`);
			continue;
		}
		try {
			const items = await provider(texts, to, { proxyUrl, timeoutMs, deadline });
			if (items.every((item) => item !== undefined)) {
				recordOutcome(name, true);
				return { to, provider: name, items };
			}
			recordOutcome(name, false);
			failures.push(`${name}: incomplete result`);
		} catch (error) {
			recordOutcome(name, false);
			failures.push(`${name}: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
	throw new Error(`all translation providers failed — ${failures.join("; ")}`);
}
