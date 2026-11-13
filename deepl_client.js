/**
 * DeepL API 認証・接続先（Free / Pro）。キー本体のみを扱う。
 */
(function (root) {
  const DEEPL_AUTH_PREFIX = /^deepl-auth-key\s+/i;
  const AUTH_HEADER_LINE = /^authorization\s*:\s*/i;
  const BEARER_PREFIX = /^bearer\s+/i;

  function normalizeDeepLAuthKeyInput(raw) {
    if (raw == null) {
      return { ok: false, key: "", error: "DeepL APIキーが入力されていません。" };
    }
    if (typeof raw !== "string") {
      return { ok: false, key: "", error: "DeepL APIキーの形式が不正です。" };
    }
    let t = raw.trim();
    if (!t) {
      return { ok: false, key: "", error: "DeepL APIキーが入力されていません。" };
    }

    if (AUTH_HEADER_LINE.test(t)) {
      const rest = t.replace(AUTH_HEADER_LINE, "").trim();
      if (DEEPL_AUTH_PREFIX.test(rest)) {
        t = rest.replace(DEEPL_AUTH_PREFIX, "").trim();
      } else if (BEARER_PREFIX.test(rest)) {
        const afterBearer = rest.replace(BEARER_PREFIX, "").trim();
        if (DEEPL_AUTH_PREFIX.test(afterBearer)) {
          t = afterBearer.replace(DEEPL_AUTH_PREFIX, "").trim();
        } else {
          return {
            ok: false,
            key: "",
            error:
              "Authorization ヘッダーの形式が不正です。キー本体だけを入力してください（DeepL-Auth-Key 接頭辞は不要）。"
          };
        }
      } else {
        return {
          ok: false,
          key: "",
          error:
            "Authorization ヘッダーの形式が不正です。キー本体だけを入力してください（DeepL-Auth-Key 接頭辞は不要）。"
        };
      }
    } else if (BEARER_PREFIX.test(t)) {
      const rest = t.replace(BEARER_PREFIX, "").trim();
      if (DEEPL_AUTH_PREFIX.test(rest)) {
        t = rest.replace(DEEPL_AUTH_PREFIX, "").trim();
      } else {
        return {
          ok: false,
          key: "",
          error: "Bearer 形式は使えません。キー本体だけを入力してください。"
        };
      }
    } else if (DEEPL_AUTH_PREFIX.test(t)) {
      t = t.replace(DEEPL_AUTH_PREFIX, "").trim();
    }

    if (!t) {
      return { ok: false, key: "", error: "DeepL APIキーが入力されていません。" };
    }
    if (DEEPL_AUTH_PREFIX.test(t) || AUTH_HEADER_LINE.test(t)) {
      return {
        ok: false,
        key: "",
        error: "キーに認証接頭辞が二重に含まれています。キー本体だけを入力してください。"
      };
    }

    return { ok: true, key: t, error: null };
  }

  function resolveDeepLApiType(apiType) {
    return apiType === "pro" ? "pro" : "free";
  }

  function resolveDeepLApiBase(apiType) {
    return resolveDeepLApiType(apiType) === "pro"
      ? "https://api.deepl.com"
      : "https://api-free.deepl.com";
  }

  function buildDeepLUsageUrl(apiType) {
    return `${resolveDeepLApiBase(apiType)}/v2/usage`;
  }

  function buildDeepLTranslateUrl(apiType) {
    return `${resolveDeepLApiBase(apiType)}/v2/translate`;
  }

  function buildDeepLAuthorizationHeader(key) {
    const norm = normalizeDeepLAuthKeyInput(key);
    if (!norm.ok) {
      const err = new Error(norm.error);
      err.isRetryable = false;
      throw err;
    }
    return { Authorization: `DeepL-Auth-Key ${norm.key}` };
  }

  function resolveDeepLAuthKeyOrThrow(raw) {
    const norm = normalizeDeepLAuthKeyInput(raw);
    if (!norm.ok) {
      const err = new Error(norm.error);
      err.isRetryable = false;
      throw err;
    }
    return norm.key;
  }

  function classifyDeepLHttpStatus(status) {
    const code = typeof status === "number" ? status : 500;
    if (code === 403) {
      return {
        kind: "deepl_auth",
        isRetryable: false,
        message:
          "DeepL認証エラー (403): APIキー・選択プラン（Free/Pro）と接続先が一致しているか確認してください。"
      };
    }
    if (code === 456) {
      return {
        kind: "deepl_quota",
        isRetryable: false,
        message: "DeepL使用量上限 (456): 今月の翻訳上限に達しました。"
      };
    }
    if (code === 400) {
      return {
        kind: "deepl_bad_request",
        isRetryable: false,
        message: "DeepL API エラー (400): リクエスト形式が不正です。"
      };
    }
    if (code >= 400 && code < 500 && code !== 429) {
      return {
        kind: "deepl_client",
        isRetryable: false,
        message: `DeepL API エラー (${code})`
      };
    }
    if (code === 429) {
      return { kind: "deepl_rate", isRetryable: true, message: `DeepL API エラー (${code})` };
    }
    return {
      kind: "deepl_server",
      isRetryable: code >= 500,
      message: `DeepL API エラー (${code})`
    };
  }

  function createDeepLHttpError(status, detail) {
    const cls = classifyDeepLHttpStatus(status);
    let message = cls.message;
    if (detail && typeof detail.message === "string" && detail.message.trim()) {
      const safe = detail.message.trim().slice(0, 120);
      if (!/key|auth|token|secret/i.test(safe)) {
        message = `${cls.message} (${safe})`;
      }
    }
    const err = new Error(message);
    err.status = status;
    err.isRetryable = cls.isRetryable;
    err.deeplErrorKind = cls.kind;
    return err;
  }

  function assertDeepLTranslateTexts(texts) {
    if (!Array.isArray(texts) || texts.length === 0) {
      const err = new Error("DeepL翻訳対象が空です。");
      err.isRetryable = false;
      err.deeplErrorKind = "deepl_bad_request";
      throw err;
    }
    const out = [];
    for (let i = 0; i < texts.length; i++) {
      const raw = texts[i];
      if (typeof raw !== "string") {
        const err = new Error(`DeepL翻訳対象 ${i + 1} 件目が文字列ではありません。`);
        err.isRetryable = false;
        err.deeplErrorKind = "deepl_bad_request";
        throw err;
      }
      if (!raw.trim()) {
        const err = new Error(`DeepL翻訳対象 ${i + 1} 件目が空です。`);
        err.isRetryable = false;
        err.deeplErrorKind = "deepl_bad_request";
        throw err;
      }
      out.push(raw);
    }
    return out;
  }

  function buildDeepLTranslateJsonBody(texts, targetLang) {
    const lang = typeof targetLang === "string" && targetLang.trim()
      ? targetLang.trim().toUpperCase()
      : "JA";
    return {
      text: texts,
      source_lang: "EN",
      target_lang: lang
    };
  }

  /**
   * @returns {{ url: string, method: string, headers: object, body: string, textCount: number }}
   */
  function buildDeepLTranslateRequest(authKey, apiType, texts, targetLang) {
    const normalizedKey = resolveDeepLAuthKeyOrThrow(authKey);
    const validated = assertDeepLTranslateTexts(texts);
    const payload = buildDeepLTranslateJsonBody(validated, targetLang);
    return {
      url: buildDeepLTranslateUrl(apiType),
      method: "POST",
      headers: {
        ...buildDeepLAuthorizationHeader(normalizedKey),
        "Content-Type": "application/json"
      },
      body: JSON.stringify(payload),
      textCount: validated.length
    };
  }

  function formatDeepLUsageMessage(data, apiType) {
    const plan = resolveDeepLApiType(apiType) === "pro" ? "Pro" : "Free";
    const used =
      data && typeof data.character_count === "number" ? data.character_count : "—";
    const limit =
      data && typeof data.character_limit === "number" ? data.character_limit : "—";
    return `DeepL 接続成功（${plan}） 使用量: ${used} / ${limit} 文字`;
  }

  /** ログ・診断用。キー本体は出さない */
  function redactDeepLKeyHint(raw) {
    const norm = normalizeDeepLAuthKeyInput(raw);
    if (!norm.ok) return "invalid";
    const k = norm.key;
    if (k.length <= 4) return `len${k.length}`;
    return `len${k.length}.tail…${k.slice(-2)}`;
  }

  const api = {
    normalizeDeepLAuthKeyInput,
    resolveDeepLApiType,
    resolveDeepLApiBase,
    buildDeepLUsageUrl,
    buildDeepLTranslateUrl,
    buildDeepLAuthorizationHeader,
    resolveDeepLAuthKeyOrThrow,
    classifyDeepLHttpStatus,
    createDeepLHttpError,
    formatDeepLUsageMessage,
    redactDeepLKeyHint,
    assertDeepLTranslateTexts,
    buildDeepLTranslateJsonBody,
    buildDeepLTranslateRequest
  };

  root.SpDeepLClient = api;
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : this);
