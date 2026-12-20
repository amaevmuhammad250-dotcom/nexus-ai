// NEXUS AI — multi-provider backend
"use strict";

const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");

const PORT = Number(process.env.PORT || 3000);
const ACCESS_PASSWORD = process.env.NEXUS_ACCESS_PASSWORD;
const MAX_BODY_BYTES = 1024 * 1024;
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
  }
};

function sendJson(res, status, data) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff"
  });
  res.end(JSON.stringify(data));
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let raw = "";
    let size = 0;
    req.on("data", chunk => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error("REQUEST_TOO_LARGE"));
        req.destroy();
        return;
      }
      raw += chunk.toString("utf8");
    });
    req.on("end", () => {
      try { resolve(JSON.parse(raw || "{}")); }
      catch { reject(new Error("INVALID_JSON")); }
    });
    req.on("error", reject);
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
      providers
    });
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
        stream: false
      }),
      signal: controller.signal
    });

    const raw = await upstream.text();
    let result;
    try { result = JSON.parse(raw); } catch { result = null; }

    if (!upstream.ok) {
      const message = result?.error?.message || result?.message ||
        "AI-сервис вернул HTTP " + upstream.status;
      return sendJson(res, 502, { error: message });
    }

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
