// NEXUS AI — multi-provider backend
"use strict";

const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");

const PORT = Number(process.env.PORT || 3000);
const ACCESS_PASSWORD = process.env.NEXUS_ACCESS_PASSWORD;
const MAX_BODY_BYTES = 1024 * 1024;
const MAX_AUDIO_BYTES = 15 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 90000;

// Provider secrets stay on the server, never in index.html.
const PROVIDERS = {
  deepseek: {
    name: "DeepSeek",
    url: "https://api.deepseek.com/chat/completions",
    key: process.env.NEXUS_DEEPSEEK_API_KEY,
    model: process.env.NEXUS_DEEPSEEK_MODEL || "deepseek-flash"
  },
  cloudflare: {
    name: "Cloudflare Workers AI",
    accountId: process.env.NEXUS_CLOUDFLARE_ACCOUNT_ID,
    key: process.env.NEXUS_CLOUDFLARE_API_TOKEN,
    url: process.env.NEXUS_CLOUDFLARE_ACCOUNT_ID
      ? "https://api.cloudflare.com/client/v4/accounts/" +
        process.env.NEXUS_CLOUDFLARE_ACCOUNT_ID + "/ai/v1/chat/completions"
      : "",
    model: process.env.NEXUS_CLOUDFLARE_MODEL ||
      "@cf/meta/llama-3.1-8b-instruct-fp8-fast"
  },
  tryflama: {
    name: "AI By TryFlama",
    url: "https://ai.tryflama.com/v1/chat/completions",
    key: process.env.NEXUS_TRYFLAMA_API_KEY,
    model: process.env.NEXUS_TRYFLAMA_MODEL || "deepseek-v4.1-flash-1017"
  }
};

const TRANSCRIPTION = {
  accountId: process.env.NEXUS_CLOUDFLARE_ACCOUNT_ID,
  key: process.env.NEXUS_CLOUDFLARE_API_TOKEN,
  model: process.env.NEXUS_CLOUDFLARE_ASR_MODEL || "@cf/openai/whisper"
};

function sendJson(res, status, data) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff"
  });
  res.end(JSON.stringify(data));
}

function readJson(req, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;

    req.on("data", chunk => {
      if (settled) return;
      size += chunk.length;
      if (size > maxBytes) {
        settled = true;
        reject(new Error("REQUEST_TOO_LARGE"));
        // Stop accepting more data without destroying the socket before
        // the server can send the 413 response.
        req.pause();
        return;
      }
      chunks.push(chunk);
    });

    req.on("end", () => {
      if (settled) return;
      try {
        const raw = Buffer.concat(chunks).toString("utf8");
        resolve(JSON.parse(raw || "{}"));
      } catch {
        reject(new Error("INVALID_JSON"));
      }
    });

    req.on("error", error => {
      if (!settled) reject(error);
    });
  });
}

function isValidMessages(messages) {
  return Array.isArray(messages) &&
    messages.length > 0 &&
    messages.length <= 60 &&
    messages.every(item =>
      item &&
      typeof item.role === "string" &&
      ["system", "user", "assistant"].includes(item.role) &&
      typeof item.content === "string" &&
      item.content.length <= 30000
    );
}

const server = http.createServer(async (req, res) => {
  let pathname = new URL(req.url, "http://localhost").pathname;
  while (pathname.length > 1 && pathname.endsWith("/")) pathname = pathname.slice(0, -1);

  if (req.method === "GET" && pathname === "/") {
    return fs.readFile(path.join(__dirname, "index.html"), (error, html) => {
      if (error) {
        console.error("Could not read index.html:", error.message);
        return sendJson(res, 500, { error: "Не удалось загрузить интерфейс NEXUS AI." });
      }
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-cache",
        "X-Content-Type-Options": "nosniff"
      });
      res.end(html);
    });
  }

  if (req.method === "GET" && pathname.startsWith("/vendor/")) {
    const asset = pathname.slice("/vendor/".length);
    const allowed = /^(ffmpeg|core)\/[a-zA-Z0-9._-]+\.(js|wasm)$/.test(asset);
    if (!allowed) return sendJson(res, 404, { error: "Файл не найден." });
    const [group, filename] = asset.split("/");
    const packagePath = group === "ffmpeg"
      ? path.join(__dirname, "node_modules/@ffmpeg/ffmpeg/dist/esm", filename)
      : path.join(__dirname, "node_modules/@ffmpeg/core/dist/esm", filename);
    const contentType = filename.endsWith(".wasm")
      ? "application/wasm"
      : "text/javascript; charset=utf-8";
    return fs.stat(packagePath, (statError) => {
      if (statError || !fs.existsSync(packagePath)) {
        return sendJson(res, 404, { error: "Модуль обработки видео ещё загружается." });
      }
      res.writeHead(200, {
        "Content-Type": contentType,
        "Cache-Control": "public, max-age=86400",
        "X-Content-Type-Options": "nosniff"
      });
      fs.createReadStream(packagePath).pipe(res);
    });
  }

  if (req.method === "GET" && pathname === "/api/health") {
    const providers = Object.fromEntries(
      Object.entries(PROVIDERS).map(([id, p]) => [
        id,
        Boolean(p.key && (!("accountId" in p) || p.accountId))
      ])
    );
    return sendJson(res, 200, {
      status: "online",
      app: "NEXUS AI",
      configured: Boolean(ACCESS_PASSWORD && Object.values(providers).some(Boolean)),
      providers,
      transcriptionConfigured: Boolean(ACCESS_PASSWORD && TRANSCRIPTION.key && TRANSCRIPTION.accountId)
    });
  }

  if (req.method === "POST" && pathname === "/api/transcribe") {
    if (!ACCESS_PASSWORD) {
      return sendJson(res, 503, { error: "Сервер доступа ещё не настроен." });
    }
    if (req.headers["x-nexus-password"] !== ACCESS_PASSWORD) {
      return sendJson(res, 401, { error: "Неверный пароль доступа к NEXUS AI." });
    }
    if (!TRANSCRIPTION.key || !TRANSCRIPTION.accountId) {
      return sendJson(res, 503, { error: "Распознавание пока не настроено на сервере." });
    }

    let body;
    try {
      body = await readJson(req, Math.ceil(MAX_AUDIO_BYTES * 1.4) + 4096);
    } catch (error) {
      const tooLarge = error.message === "REQUEST_TOO_LARGE";
      return sendJson(res, tooLarge ? 413 : 400, {
        error: tooLarge ? "Аудиофайл слишком большой (максимум 15 МБ)." : "Некорректный JSON."
      });
    }

    if (typeof body.audioBase64 !== "string" ||
        !/^[A-Za-z0-9+/]*={0,2}$/.test(body.audioBase64) ||
        body.audioBase64.length === 0) {
      return sendJson(res, 400, { error: "Не передан корректный аудиофайл." });
    }

    const audio = Buffer.from(body.audioBase64, "base64");
    if (!audio.length || audio.length > MAX_AUDIO_BYTES) {
      return sendJson(res, 413, { error: "Аудиофайл слишком большой или пустой (максимум 15 МБ)." });
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      const endpoint = "https://api.cloudflare.com/client/v4/accounts/" +
        encodeURIComponent(TRANSCRIPTION.accountId) + "/ai/run/" +
        encodeURIComponent(TRANSCRIPTION.model);
      const upstream = await fetch(endpoint, {
        method: "POST",
        headers: {
          "Authorization": "Bearer " + TRANSCRIPTION.key,
          "Content-Type": "application/octet-stream"
        },
        body: audio,
        signal: controller.signal
      });
      const raw = await upstream.text();
      let payload;
      try { payload = JSON.parse(raw); } catch { payload = null; }
      if (!upstream.ok || payload?.success === false) {
        const message = payload?.errors?.[0]?.message ||
          payload?.error?.message || "Сервис распознавания вернул ошибку.";
        return sendJson(res, 502, { error: message });
      }
      const result = payload?.result || payload;
      if (typeof result?.text !== "string") {
        return sendJson(res, 502, { error: "Сервис распознавания вернул неожиданный ответ." });
      }
      return sendJson(res, 200, {
        text: result.text,
        vtt: typeof result.vtt === "string" ? result.vtt : "",
        words: Array.isArray(result.words) ? result.words : []
      });
    } catch (error) {
      const message = error.name === "AbortError"
        ? "Распознавание превысило лимит ожидания."
        : "Не удалось связаться с сервисом распознавания.";
      return sendJson(res, 502, { error: message });
    } finally {
      clearTimeout(timeout);
    }
  }

  if (req.method !== "POST" || pathname !== "/api/chat") {
    return sendJson(res, 404, { error: "Маршрут не найден." });
  }

  if (!ACCESS_PASSWORD) {
    return sendJson(res, 503, { error: "Сервер доступа ещё не настроен." });
  }
  if (req.headers["x-nexus-password"] !== ACCESS_PASSWORD) {
    return sendJson(res, 401, { error: "Неверный пароль доступа к NEXUS AI." });
  }

  let body;
  try {
    body = await readJson(req);
  } catch (error) {
    const tooLarge = error.message === "REQUEST_TOO_LARGE";
    return sendJson(res, tooLarge ? 413 : 400, {
      error: tooLarge ? "Сообщение слишком большое." : "Некорректный JSON."
    });
  }

  if (!isValidMessages(body.messages)) {
    return sendJson(res, 400, { error: "Некорректный список сообщений." });
  }

  const temperature = body.temperature === undefined ? 0.7 : body.temperature;
  if (typeof temperature !== "number" || !Number.isFinite(temperature) ||
      temperature < 0 || temperature > 2) {
    return sendJson(res, 400, { error: "Температура должна быть числом от 0 до 2." });
  }

  const provider = PROVIDERS[body.provider];
  if (!provider) {
    return sendJson(res, 400, { error: "Этот AI-провайдер пока не подключён." });
  }
  if (!provider.key || ("accountId" in provider && !provider.accountId)) {
    return sendJson(res, 503, { error: provider.name + " пока не настроен на сервере." });
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  try {
    const upstream = await fetch(provider.url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": "Bearer " + provider.key
      },
      body: JSON.stringify({
        model: provider.model,
        messages: body.messages,
        temperature,
        stream: body.stream === true
      }),
      signal: controller.signal
    });

    if (!upstream.ok) {
      const raw = await upstream.text();
      let result;
      try { result = JSON.parse(raw); } catch { result = null; }
      const message = result?.error?.message || result?.message ||
        "AI-сервис вернул HTTP " + upstream.status;
      return sendJson(res, 502, { error: message });
    }

    if (body.stream === true) {
      if (!upstream.body) {
        return sendJson(res, 502, { error: "AI-сервис не поддерживает потоковый ответ." });
      }
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        "Connection": "keep-alive",
        "X-Accel-Buffering": "no",
        "X-Content-Type-Options": "nosniff"
      });
      const reader = upstream.body.getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done || res.destroyed) break;
          if (!res.write(Buffer.from(value))) {
            await new Promise(resolve => res.once("drain", resolve));
          }
        }
        if (!res.destroyed) res.end();
      } finally {
        try { reader.releaseLock(); } catch {}
      }
      return;
    }

    const raw = await upstream.text();
    let result;
    try { result = JSON.parse(raw); } catch { result = null; }
    const reply = result?.choices?.[0]?.message?.content;
    if (typeof reply !== "string") {
      return sendJson(res, 502, { error: "AI-сервис ответил в неожиданном формате." });
    }
    return sendJson(res, 200, {
      reply,
      provider: body.provider,
      model: provider.model
    });
  } catch (error) {
    const message = error.name === "AbortError"
      ? "AI-сервис не ответил за отведённое время."
      : "Не удалось связаться с AI-сервисом.";
    return sendJson(res, 502, { error: message });
  } finally {
    clearTimeout(timeout);
  }
});

server.listen(PORT, "0.0.0.0", () => {
  console.log("NEXUS AI backend listening on port " + PORT);
});
