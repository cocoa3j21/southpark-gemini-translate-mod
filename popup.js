// South Park AI Translate - Popup Script

document.addEventListener("DOMContentLoaded", async () => {
  const defaultModel =
    typeof SpGeminiStandardModel !== "undefined"
      ? SpGeminiStandardModel.getDefaultCandidateId()
      : "gemini-flash-latest";
  const fixedLabel = document.getElementById("gemini_fixed_model_label");
  const switchReason = document.getElementById("gemini_model_switch_reason");
  if (fixedLabel) fixedLabel.textContent = defaultModel;

  async function refreshGeminiModelStatus() {
    try {
      const status = await chrome.runtime.sendMessage({ type: "GET_GEMINI_MODEL_STATUS" });
      if (status && status.success) {
        if (fixedLabel && status.activeModelId) fixedLabel.textContent = status.activeModelId;
        if (switchReason) {
          switchReason.textContent = status.lastSwitchReason
            ? `直近の切替理由: ${status.lastSwitchReason}`
            : "";
        }
      }
    } catch (_e) {
      // background 未起動時は既定表示のまま
    }
  }
  refreshGeminiModelStatus();

  const form = document.getElementById("settings_form");
  const geminiSection = document.getElementById("gemini_section");
  const deeplSection = document.getElementById("deepl_section");
  const statusMessage = document.getElementById("status_message");
  const toggleKeyVis = document.getElementById("toggle_key_vis");
  const geminiKeyInput = document.getElementById("gemini_key");
  const deeplAuthInput = document.getElementById("deepl_auth");
  const spDeepL = typeof SpDeepLClient !== "undefined" ? SpDeepLClient : null;

  function normalizeDeepLKeyFromForm() {
    if (!spDeepL || !deeplAuthInput) {
      return { ok: true, key: (deeplAuthInput && deeplAuthInput.value.trim()) || "" };
    }
    return spDeepL.normalizeDeepLAuthKeyInput(deeplAuthInput.value);
  }

  const data = await chrome.storage.local.get([
    "engine", "gemini_key", "deepl_auth", "deepl_type",
    "style", "display_mode", "font_size", "show_notifications", "mask_kenny_mumble",
    "context_translation_enabled"
  ]);

  if (data.engine) {
    const radio = form.querySelector(`input[name="engine"][value="${data.engine}"]`);
    if (radio) radio.checked = true;
  }
  if (data.gemini_key) document.getElementById("gemini_key").value = data.gemini_key;
  if (data.deepl_auth) document.getElementById("deepl_auth").value = data.deepl_auth;
  if (data.deepl_type) {
    const radio = form.querySelector(`input[name="deepl_type"][value="${data.deepl_type}"]`);
    if (radio) radio.checked = true;
  }
  if (data.style) document.getElementById("style").value = data.style;
  if (data.display_mode) document.getElementById("display_mode").value = data.display_mode;
  if (data.font_size) document.getElementById("font_size").value = data.font_size;
  if (data.show_notifications !== undefined) {
    document.getElementById("show_notifications").checked = data.show_notifications;
  } else {
    document.getElementById("show_notifications").checked = false;
  }
  document.getElementById("mask_kenny_mumble").checked = data.mask_kenny_mumble !== false;
  document.getElementById("context_translation_enabled").checked = data.context_translation_enabled === true;

  updateEngineVisibility();

  form.querySelectorAll('input[name="engine"]').forEach(radio => {
    radio.addEventListener("change", updateEngineVisibility);
  });

  function updateEngineVisibility() {
    const selectedEngine = form.querySelector('input[name="engine"]:checked').value;
    if (selectedEngine === "gemini") {
      geminiSection.classList.add("active");
      deeplSection.classList.remove("active");
    } else {
      geminiSection.classList.remove("active");
      deeplSection.classList.add("active");
    }
  }

  toggleKeyVis.addEventListener("click", (e) => {
    e.preventDefault();
    if (geminiKeyInput.type === "password") {
      geminiKeyInput.type = "text";
      toggleKeyVis.textContent = "隠す";
    } else {
      geminiKeyInput.type = "password";
      toggleKeyVis.textContent = "表示";
    }
  });

  document.getElementById("btn_save").addEventListener("click", async () => {
    const engine = form.querySelector('input[name="engine"]:checked').value;
    const deeplType = form.querySelector('input[name="deepl_type"]:checked')?.value || "free";
    const geminiKey = document.getElementById("gemini_key").value.trim();
    const deeplNorm = normalizeDeepLKeyFromForm();
    if (!deeplNorm.ok) {
      showStatus(deeplNorm.error || "DeepL APIキーの形式が不正です。", "error");
      return;
    }
    const deeplAuth = deeplNorm.key;
    const style = document.getElementById("style").value;
    const displayMode = document.getElementById("display_mode").value;
    const fontSize = document.getElementById("font_size").value;
    const showNotifications = document.getElementById("show_notifications").checked;
    const maskKennyMumble = document.getElementById("mask_kenny_mumble").checked;
    const contextTranslationEnabled = document.getElementById("context_translation_enabled").checked;

    await chrome.storage.local.set({
      engine: engine,
      gemini_key: geminiKey,
      deepl_auth: deeplAuth,
      deepl_type: deeplType,
      style: style,
      display_mode: displayMode,
      font_size: fontSize,
      show_notifications: showNotifications,
      mask_kenny_mumble: maskKennyMumble,
      context_translation_enabled: contextTranslationEnabled
    });

    showStatus("設定を保存しました！動画ページを更新すると反映されます。", "success");
  });

  document.getElementById("btn_test").addEventListener("click", async () => {
    const engine = form.querySelector('input[name="engine"]:checked').value;
    let apiKey;
    if (engine === "gemini") {
      apiKey = document.getElementById("gemini_key").value.trim();
    } else {
      const deeplNorm = normalizeDeepLKeyFromForm();
      if (!deeplNorm.ok) {
        showStatus(deeplNorm.error || "DeepL APIキーの形式が不正です。", "error");
        return;
      }
      apiKey = deeplNorm.key;
    }
    const apiType = form.querySelector('input[name="deepl_type"]:checked')?.value || "free";

    showStatus("接続テスト中...", "success");

    try {
      const response = await chrome.runtime.sendMessage({
        type: "TEST_API_KEY",
        engine: engine,
        apiKey: apiKey,
        apiType: apiType
      });

      if (response && response.success) {
        showStatus(response.message || "接続に成功しました！", "success");
        await refreshGeminiModelStatus();
      } else {
        showStatus(response?.error || "接続に失敗しました。", "error");
      }
    } catch (e) {
      showStatus(`エラー: ${e.message}`, "error");
    }
  });

  document.getElementById("btn_clear_cache").addEventListener("click", async () => {
    const allData = await chrome.storage.local.get(null);
    const keysToRemove = Object.keys(allData).filter(k => k.startsWith("sp_cache_"));
    if (keysToRemove.length > 0) {
      await chrome.storage.local.remove(keysToRemove);
      showStatus(`保存されていた字幕キャッシュ（${keysToRemove.length}件）を削除しました。`, "success");
    } else {
      showStatus("削除対象のキャッシュはありませんでした。", "success");
    }
  });

  function showStatus(msg, type) {
    statusMessage.textContent = msg;
    statusMessage.className = type;
  }
});
