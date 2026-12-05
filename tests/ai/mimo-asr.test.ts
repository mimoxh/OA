import "./setup-db";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { db } from "@/lib/db";
import { createProvider, createProviderSchema } from "@/lib/ai/admin";
import { loadAiViewer, type AiViewer } from "@/lib/ai/visibility";
import { probeCapability, syncProviderCapabilityModels, testCapabilityModel } from "@/lib/ai/model-registry";
import { transcribeForUser } from "@/lib/ai/capability-service";
import { CAPABILITY_USER_AGENT } from "@/lib/ai/capability-http";
import { AiServiceError, type AiEndpointConfig } from "@/lib/ai/client";
import { transcribeAudio } from "@/lib/ai/speech";
import { encodeWavPcm16, synthTestWav } from "@/lib/ai/wav";

type RecordedReq = {
  method: string;
  path: string;
  auth: string | null;
  contentType: string;
  userAgent: string;
  bodyText: string;
  json: Record<string, unknown> | null;
};

type RouteHandler = (req: RecordedReq) => { status: number; contentType?: string; body: unknown };

function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks)));
  });
}

async function startCustomGateway(initialHandler: RouteHandler) {
  const requests: RecordedReq[] = [];
  let handler: RouteHandler = initialHandler;
  const server: Server = createServer(async (req, res) => {
    const path = (req.url ?? "/").split("?")[0];
    const buf = await readBody(req);
    const ct = String(req.headers["content-type"] ?? "");
    const bodyText = buf.toString("utf8");
    let json: Record<string, unknown> | null = null;
    if (ct.includes("json")) {
      try {
        json = JSON.parse(bodyText) as Record<string, unknown>;
      } catch {
        json = null;
      }
    }
    const rec: RecordedReq = {
      method: req.method ?? "GET",
      path,
      auth: (req.headers.authorization as string | undefined) ?? null,
      contentType: ct,
      userAgent: String(req.headers["user-agent"] ?? ""),
      bodyText,
      json,
    };
    requests.push(rec);
    const reply = handler(rec);
    const replyCt = reply.contentType ?? "application/json";
    res.writeHead(reply.status, { "Content-Type": replyCt });
    res.end(typeof reply.body === "string" ? reply.body : JSON.stringify(reply.body));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    url,
    requests,
    setHandler: (fn: RouteHandler) => {
      handler = fn;
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

/** 模拟小米 MiMo 严格网关：/v1/audio/transcriptions 返回 404，/v1/chat/completions 严格校验 Data URL 与 asr_options */
function mimoStrictHandler(opts: { requireKey: string; spokenTranscript: string }): RouteHandler {
  const probeWavB64 = Buffer.from(synthTestWav()).toString("base64");
  return (req) => {
    if (req.path === "/v1/audio/transcriptions") {
      return { status: 404, body: { error: { message: "404 page not found" } } };
    }
    if (req.path !== "/v1/chat/completions") {
      return { status: 404, body: { error: { message: "not found" } } };
    }
    if (req.auth !== `Bearer ${opts.requireKey}`) {
      return { status: 401, body: { error: { message: "Invalid MiMo API key" } } };
    }
    const body = req.json;
    const messages = body?.messages as { role?: string; content?: { type?: string; input_audio?: { data?: string; format?: string } }[] }[] | undefined;
    const audioPart = messages?.find((m) => m.role === "user")?.content?.find((p) => p.type === "input_audio");
    const data = audioPart?.input_audio?.data;
    if (typeof data !== "string" || !/^data:audio\/(wav|mpeg);base64,[A-Za-z0-9+/=]+$/.test(data)) {
      return { status: 400, body: { error: { message: "input_audio.data must be a valid data URL with mime type prefix" } } };
    }
    const asrOpts = body?.asr_options as { language?: unknown } | undefined;
    if (!asrOpts || typeof asrOpts.language !== "string" || !asrOpts.language) {
      return { status: 400, body: { error: { message: "asr_options.language is required" } } };
    }
    const rawB64 = data.slice(data.indexOf(",") + 1);
    const content = rawB64 === probeWavB64 ? "" : opts.spokenTranscript;
    return {
      status: 200,
      body: {
        id: "chatcmpl-mimo-1",
        object: "chat.completion",
        choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
      },
    };
  };
}

let gw: Awaited<ReturnType<typeof startCustomGateway>>;
let rt: Server;
let adminId = "";
let mimoProviderId = "";
const MIMO_KEY = ["placeholder", "m".repeat(16), "MIMO"].join("-");

const cfg = (overrides: Partial<AiEndpointConfig> = {}): AiEndpointConfig => ({
  kind: "OPENAI_COMPATIBLE",
  baseUrl: gw.url,
  apiKey: MIMO_KEY,
  allowPrivateNetwork: true,
  ...overrides,
});

const spokenWav = () => encodeWavPcm16(new Float32Array(16_000).fill(0.15));

before(async () => {
  rt = createServer((_req, res) => res.writeHead(200).end("{}"));
  await new Promise<void>((r) => rt.listen(0, "127.0.0.1", r));
  process.env.REALTIME_INTERNAL_URL = `http://127.0.0.1:${(rt.address() as AddressInfo).port}`;

  gw = await startCustomGateway(mimoStrictHandler({ requireKey: MIMO_KEY, spokenTranscript: "小米语音识别测试通过：下午三点开产品评审会。" }));

  const role = await db.role.create({ data: { key: "admin", name: "admin", permissions: JSON.stringify(["admin"]), permVersion: 2, system: true } });
  const u = await db.user.create({ data: { email: "admin@mimo.test", name: "admin", passwordHash: "x", roleId: role.id } });
  await db.userRole.create({ data: { userId: u.id, roleId: role.id } });
  adminId = u.id;

  const viewer: AiViewer = (await loadAiViewer(db, adminId))!;
  const p = await createProvider(
    db,
    viewer,
    createProviderSchema.parse({
      name: "小米 MiMo Token Plan",
      kind: "OPENAI_COMPATIBLE",
      scope: "SYSTEM",
      baseUrl: gw.url,
      apiKey: MIMO_KEY,
      allowPrivateNetwork: true,
      models: [],
    }),
  );
  mimoProviderId = p.id;
  await syncProviderCapabilityModels(db, viewer, mimoProviderId, [{ model: "mimo-v2.5-asr", capability: "STT" }]);
});

after(async () => {
  await db.$disconnect();
  await gw.close();
  await new Promise<void>((r) => rt.close(() => r()));
});

describe("小米 MiMo（mimo-v2.5-asr）与 Chat Completions input_audio 语音识别协议", () => {
  it("mimo-v2.5-asr 探测（静音返回空串）与实时转写：直连 /v1/chat/completions，严格校验 Data URL 与 asr_options", async () => {
    gw.setHandler(mimoStrictHandler({ requireKey: MIMO_KEY, spokenTranscript: "小米语音识别测试通过：下午三点开产品评审会。" }));
    const admin = (await loadAiViewer(db, adminId))!;

    // 1) 「测试」探测：同时验证末尾不带 /v1 与带 /v1
    for (const baseUrl of [gw.url, `${gw.url}/v1`, `${gw.url}/v1/`]) {
      gw.requests.length = 0;
      const probe = await testCapabilityModel(db, admin, {
        providerId: mimoProviderId,
        baseUrl,
        model: "mimo-v2.5-asr",
        capability: "STT",
      });
      assert.equal(probe.ok, true, probe.message);
      assert.equal(probe.text, "");
      assert.match(probe.message, /语音识别通路正常.*返回空文本属正常/);
      assert.equal(gw.requests.length, 1, "mimo-v2.5-asr 直接命中 /v1/chat/completions，不访问 /v1/audio/transcriptions");
      assert.equal(gw.requests[0].path, "/v1/chat/completions");
      assert.equal(gw.requests[0].auth, `Bearer ${MIMO_KEY}`);
      assert.equal(gw.requests[0].userAgent, CAPABILITY_USER_AGENT);
      assert.deepEqual(gw.requests[0].json?.asr_options, { language: "auto" });
    }
    const saved = await db.aiModelCapability.findUniqueOrThrow({ where: { providerId_model: { providerId: mimoProviderId, model: "mimo-v2.5-asr" } } });
    assert.equal(saved.lastTestOk, true);

    // 2) 实际语音转写：透传 language → asr_options.language，返回识别文字
    gw.requests.length = 0;
    const res = await transcribeForUser(db, admin, { bytes: spokenWav(), mimeType: "audio/wav", filename: "voice.wav", language: "zh" });
    assert.equal(res.text, "小米语音识别测试通过：下午三点开产品评审会。");
    assert.equal(res.model, "mimo-v2.5-asr");
    assert.equal(gw.requests.length, 1);
    assert.equal(gw.requests[0].path, "/v1/chat/completions");
    assert.deepEqual(gw.requests[0].json?.asr_options, { language: "zh" });

    // 3) qwen3-asr-flash 同样直连 /v1/chat/completions + Data URL
    gw.requests.length = 0;
    const qwen = await transcribeAudio(cfg(), { model: "qwen3-asr-flash", audio: spokenWav(), filename: "voice.wav", mimeType: "audio/x-wav" });
    assert.equal(qwen.text, "小米语音识别测试通过：下午三点开产品评审会。");
    assert.equal(gw.requests.length, 1);
    assert.equal(gw.requests[0].path, "/v1/chat/completions");
  });

  it("通用网关 404/405 自动回退 /v1/chat/completions：支持 OpenAI { data, format } 与 Data URL 轻量兼容重试", async () => {
    // 1) 标准 OpenAI 音频模型（gpt-4o-audio-preview）：/audio/transcriptions 404 → 回退 /chat/completions（裸 Base64 + format）
    gw.setHandler((req) => {
      if (req.path === "/v1/audio/transcriptions") return { status: 404, body: { error: { message: "Not Found" } } };
      if (req.path === "/v1/chat/completions") {
        const parts = ((req.json?.messages as { content?: { type?: string; text?: string; input_audio?: { data?: string; format?: string } }[] }[])?.[0]?.content) ?? [];
        const audio = parts.find((p) => p.type === "input_audio")?.input_audio;
        const hasPrompt = parts.some((p) => p.type === "text" && typeof p.text === "string" && p.text.length > 0);
        assert.ok(hasPrompt, "通用模型回退携带纯转写提示词");
        assert.equal(audio?.format, "wav");
        assert.ok(audio?.data && !audio.data.startsWith("data:"), "OpenAI 标准格式传裸 Base64");
        return { status: 200, body: { choices: [{ index: 0, message: { role: "assistant", content: "通用网关回退识别成功" } }] } };
      }
      return { status: 404, body: { error: { message: "not found" } } };
    });
    gw.requests.length = 0;
    const openaiFallback = await transcribeAudio(cfg(), { model: "gpt-4o-audio-preview", audio: spokenWav(), filename: "voice.wav", mimeType: "audio/wav" });
    assert.equal(openaiFallback.text, "通用网关回退识别成功");
    assert.deepEqual(
      gw.requests.map((r) => r.path),
      ["/v1/audio/transcriptions", "/v1/chat/completions"],
    );

    // 2) mimo-* 非 -asr 后缀模型（如 mimo-v2-omni）：405 回退 /chat/completions 并优先使用 Data URL
    gw.setHandler((req) => {
      if (req.path === "/v1/audio/transcriptions") return { status: 405, body: { error: { message: "Method Not Allowed" } } };
      return mimoStrictHandler({ requireKey: MIMO_KEY, spokenTranscript: "MiMo 全模态回退成功" })(req);
    });
    gw.requests.length = 0;
    const omniFallback = await transcribeAudio(cfg(), { model: "mimo-v2-omni", audio: spokenWav(), filename: "voice.wav", mimeType: "audio/wav" });
    assert.equal(omniFallback.text, "MiMo 全模态回退成功");
    assert.deepEqual(
      gw.requests.map((r) => r.path),
      ["/v1/audio/transcriptions", "/v1/chat/completions"],
    );

    // 3) 自定义别名代理 MiMo：404 回退先用 { data, format } 收到 400 data URL 校验错误，自动切换 Data URL 重试一次成功
    gw.setHandler(mimoStrictHandler({ requireKey: MIMO_KEY, spokenTranscript: "代理别名兼容重试成功" }));
    gw.requests.length = 0;
    const aliasRetry = await transcribeAudio(cfg(), { model: "proxy-stt-alias", audio: spokenWav(), filename: "voice.wav", mimeType: "audio/wav" });
    assert.equal(aliasRetry.text, "代理别名兼容重试成功");
    assert.deepEqual(
      gw.requests.map((r) => r.path),
      ["/v1/audio/transcriptions", "/v1/chat/completions", "/v1/chat/completions"],
    );

    // 4) mimo-v2.5-asr 挂在强制要求 OpenAI { data, format } 的代理：直连 Data URL 收到 400 缺 format 后自动重试一次成功
    gw.setHandler((req) => {
      const parts = ((req.json?.messages as { content?: { type?: string; input_audio?: { data?: string; format?: string } }[] }[])?.[0]?.content) ?? [];
      const audio = parts.find((p) => p.type === "input_audio")?.input_audio;
      if (!audio?.format || audio.data?.startsWith("data:")) {
        return { status: 400, body: { error: { message: "Missing required parameter: input_audio.format" } } };
      }
      return { status: 200, body: { choices: [{ index: 0, message: { role: "assistant", content: "OpenAI 代理重试成功" } }] } };
    });
    gw.requests.length = 0;
    const proxyRetry = await transcribeAudio(cfg(), { model: "mimo-v2.5-asr", audio: spokenWav(), filename: "voice.wav", mimeType: "audio/wav" });
    assert.equal(proxyRetry.text, "OpenAI 代理重试成功");
    assert.equal(gw.requests.length, 2);
  });

  it("真实错误透传：回退 /chat/completions 的 400/401/403/429/5xx 严禁被先前 404 覆盖，且过滤 HTML；仅双 404 报接口不存在", async () => {
    // 401
    gw.setHandler((req) =>
      req.path === "/v1/audio/transcriptions"
        ? { status: 404, body: { error: { message: "not found" } } }
        : { status: 401, body: { error: { message: "Invalid MiMo token" } } },
    );
    const p401 = await probeCapability(cfg(), "custom-stt-model", "STT");
    assert.equal(p401.ok, false);
    assert.match(p401.message, /401/);
    assert.match(p401.message, /Invalid MiMo token/);
    assert.doesNotMatch(p401.message, /接口不存在|404/);

    // 403 HTML
    gw.setHandler((req) =>
      req.path === "/v1/audio/transcriptions"
        ? { status: 404, body: { error: { message: "not found" } } }
        : { status: 403, contentType: "text/html", body: "<html><style>h1{color:red}</style><body><h1>403 Forbidden</h1><p>Model quota exhausted</p></body></html>" },
    );
    const p403 = await probeCapability(cfg(), "custom-stt-model", "STT");
    assert.equal(p403.ok, false);
    assert.match(p403.message, /403/);
    assert.match(p403.message, /Model quota exhausted/);
    assert.ok(!/[<>]/.test(p403.message), "过滤 HTML 标签");
    assert.doesNotMatch(p403.message, /接口不存在|404/);

    // 400（非 schema 错误，不盲目重试，直接透传）
    gw.requests.length = 0;
    gw.setHandler((req) =>
      req.path === "/v1/audio/transcriptions"
        ? { status: 404, body: { error: { message: "not found" } } }
        : { status: 400, body: { error: { message: "The model custom-bad does not exist" } } },
    );
    const p400 = await probeCapability(cfg(), "custom-bad", "STT");
    assert.equal(p400.ok, false);
    assert.match(p400.message, /HTTP 400/);
    assert.match(p400.message, /The model custom-bad does not exist/);
    assert.equal(gw.requests.filter((r) => r.path === "/v1/chat/completions").length, 1, "非 input_audio schema 错不重复请求");

    // 429
    gw.setHandler((req) =>
      req.path === "/v1/audio/transcriptions"
        ? { status: 404, body: { error: { message: "not found" } } }
        : { status: 429, body: { error: { message: "TPM limit exceeded" } } },
    );
    const p429 = await probeCapability(cfg(), "custom-stt-model", "STT");
    assert.equal(p429.ok, false);
    assert.match(p429.message, /429/);
    assert.match(p429.message, /TPM limit exceeded/);

    // 502 HTML
    gw.setHandler((req) =>
      req.path === "/v1/audio/transcriptions"
        ? { status: 404, body: { error: { message: "not found" } } }
        : { status: 502, contentType: "text/html", body: "<html><body><h1>502 Bad Gateway</h1></body></html>" },
    );
    const p502 = await probeCapability(cfg(), "custom-stt-model", "STT");
    assert.equal(p502.ok, false);
    assert.match(p502.message, /HTTP 502/);
    assert.match(p502.message, /502 Bad Gateway/);
    assert.ok(!/[<>]/.test(p502.message));

    // 双 404：仅当两处均为 404 才提示接口不存在
    gw.setHandler(() => ({ status: 404, body: { error: { message: "not found" } } }));
    const p404 = await probeCapability(cfg(), "custom-stt-model", "STT");
    assert.equal(p404.ok, false);
    assert.match(p404.message, /语音识别接口不存在（404）/);

    // 405 + 404：/audio/transcriptions 返回 405，/chat/completions 返回 404 → 不误报接口不存在（404）
    gw.setHandler((req) =>
      req.path === "/v1/audio/transcriptions"
        ? { status: 405, body: { error: { message: "Method Not Allowed" } } }
        : { status: 404, body: { error: { message: "not found" } } },
    );
    await assert.rejects(
      transcribeAudio(cfg(), { model: "custom-stt-model", audio: spokenWav(), filename: "voice.wav", mimeType: "audio/wav" }),
      (e: unknown) => e instanceof AiServiceError && e.status === 405 && /HTTP 405/.test(e.message),
    );
  });

  it("传统 /v1/audio/transcriptions 零退化回归：Whisper/SenseVoice 仅走 multipart，非 404/405 错误不回退", async () => {
    gw.setHandler((req) => {
      if (req.path === "/v1/audio/transcriptions") {
        assert.match(req.contentType, /^multipart\/form-data;/);
        assert.equal(req.userAgent, CAPABILITY_USER_AGENT);
        return { status: 200, body: { text: "传统 Whisper 正常返回" } };
      }
      return { status: 500, body: { error: { message: "should not hit chat/completions" } } };
    });
    gw.requests.length = 0;
    const ok = await transcribeAudio(cfg(), { model: "FunAudioLLM/SenseVoiceSmall", audio: spokenWav(), filename: "voice.wav", mimeType: "audio/wav" });
    assert.equal(ok.text, "传统 Whisper 正常返回");
    assert.deepEqual(
      gw.requests.map((r) => r.path),
      ["/v1/audio/transcriptions"],
    );

    // /audio/transcriptions 返回 401 时直接报错，不回退 /chat/completions
    gw.setHandler(() => ({ status: 401, body: { error: { message: "bad whisper key" } } }));
    gw.requests.length = 0;
    await assert.rejects(
      transcribeAudio(cfg(), { model: "whisper-1", audio: spokenWav(), filename: "voice.wav", mimeType: "audio/wav" }),
      (e: unknown) => e instanceof AiServiceError && e.status === 401 && /bad whisper key/.test(e.message),
    );
    assert.deepEqual(
      gw.requests.map((r) => r.path),
      ["/v1/audio/transcriptions"],
    );
  });
});
