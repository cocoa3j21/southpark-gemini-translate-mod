function buildKeyedRpcResponse(msg, mapFn) {
  const meta = Array.isArray(msg.lineMeta) ? msg.lineMeta : [];
  return {
    success: true,
    usedModel: msg.modelName || "gemini-flash-latest",
    translationsKeyed: meta.map((m, i) => ({
      id: m.requestId,
      text: typeof mapFn === "function"
        ? mapFn(msg.texts && msg.texts[i], i, msg)
        : (msg.texts && msg.texts[i] ? `訳:${msg.texts[i]}` : "")
    }))
  };
}

module.exports = { buildKeyedRpcResponse };
