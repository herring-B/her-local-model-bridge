(() => {
  const $ = (id) => document.getElementById(id);
  let timer = null;

  function render(status) {
    const version = $("version");
    version.textContent = `v${status.version} · 协议 v${status.protocolVersion} · 本地端口 ${status.port}`;

    const dot = $("status-dot");
    dot.className = "dot " + (status.paired ? "ok" : "wait");
    $("status-text").textContent = status.paired ? "已连接平台" : "等待配对";
    $("busy").textContent =
      status.busy || status.queue
        ? `进行中 ${status.busy} · 排队 ${status.queue}`
        : "";

    $("pairing-panel").classList.toggle("hidden", Boolean(status.paired));
    $("paired-panel").classList.toggle("hidden", !status.paired);
    $("pairing-code").textContent = status.pairing?.code || "--------";
    $("port-line").textContent = `本地服务：127.0.0.1:${status.port}`;

    if (status.paired) {
      $("device-name").textContent = status.device_name || "本机";
      $("device-id").textContent = status.device_id || "-";
      $("platform-origin").textContent = status.platform_origin || "-";
      $("api-base").textContent = status.api_base_url || "-";
      $("paired-at").textContent = status.paired_at
        ? new Date(status.paired_at).toLocaleString()
        : "-";
    }

    renderModels(status.models || []);
    renderLogs(status.logs || []);
  }

  function renderModels(models) {
    const box = $("models");
    box.innerHTML = "";
    if (!models.length) {
      box.className = "models empty";
      box.textContent = "没有已注册的模型";
      return;
    }
    box.className = "models";
    for (const model of models) {
      const card = document.createElement("div");
      card.className = "model";

      const name = document.createElement("div");
      name.className = "model-name";
      name.textContent = model.name;

      const code = document.createElement("div");
      code.className = "model-code";
      code.textContent = `${model.code} · ${model.adapter?.id || "?"}@${model.adapter?.version || "?"}`;

      const caps = document.createElement("div");
      caps.className = "model-caps";
      const c = model.capabilities || {};
      caps.textContent = [
        c.image_refs ? "参考图" : "",
        c.video_refs ? "参考视频" : "",
        c.audio_refs ? "参考音频" : "",
        c.first_last_frame ? "首尾帧" : "",
        c.max_duration_s ? `最长 ${c.max_duration_s}s` : "",
      ]
        .filter(Boolean)
        .join(" · ");

      card.append(name, code, caps);
      box.append(card);
    }
  }

  function renderLogs(lines) {
    const box = $("logs");
    box.textContent = lines.length
      ? lines
          .map(
            (line) =>
              `[${new Date(line.at).toLocaleTimeString()}] ${line.level.toUpperCase()} ${line.message}`,
          )
          .join("\n")
      : "-";
    box.scrollTop = box.scrollHeight;
  }

  async function refresh() {
    try {
      render(await window.bridge.status());
    } catch (error) {
      $("status-text").textContent = "读取状态失败";
      $("status-dot").className = "dot";
    }
  }

  $("refresh").addEventListener("click", () => void refresh());

  $("rotate-code").addEventListener("click", async () => {
    render(await window.bridge.rotateCode());
  });

  $("repair").addEventListener("click", async () => {
    render(await window.bridge.rotateCode());
  });

  $("unpair").addEventListener("click", async () => {
    if (!window.confirm("解除绑定后，平台将无法使用本机模型。确定解除？")) return;
    render(await window.bridge.unpair());
  });

  $("open-log").addEventListener("click", () => {
    void window.bridge.openLog();
  });

  $("open-doubao").addEventListener("click", () => {
    void window.bridge.openDoubao();
  });

  void refresh();
  timer = window.setInterval(() => void refresh(), 2000);
  window.addEventListener("beforeunload", () => {
    if (timer) window.clearInterval(timer);
  });
})();
