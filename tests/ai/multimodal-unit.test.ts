import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { classifyModelId, normalizeTypedModels, splitTypedModels } from "@/lib/ai/model-capabilities";
import { CAPABILITY_USER_AGENT, capabilityEndpoint, capabilityHttpError, extractUpstreamErrorSummary } from "@/lib/ai/capability-http";
import { parseRerankResponse, rerankEndpoints } from "@/lib/ai/rerank";
import { bytesToVector, cosineSimilarity, parseEmbeddingResponse, vectorToBytes } from "@/lib/ai/embeddings";
import {
  buildChatAudioPayload,
  detectAudioFormat,
  isChatCompletionsAsrModel,
  isXiaomiMimoBaseUrl,
  normalizeAudioMime,
  parseChatTranscriptionResponse,
  parseTranscriptionResponse,
  prefersDataUrlAudioInput,
  shouldUseChatCompletionsSttDirect,
  sniffAudioFormat,
  transcribeAudio,
} from "@/lib/ai/speech";
import { downmixAndResample, encodeWavPcm16, parseWavHeader, synthTestWav } from "@/lib/ai/wav";
import { formatVoiceSeconds, insertTranscript } from "@/lib/ai/voice-insert";
import { chunkDocument, docContentHash } from "@/lib/ai/doc-semantic-search";
import { isSameOriginRequest } from "@/lib/ai/stream-response";

describe("模型类型自动归类（按 /v1/models 的模型 id）", () => {
  const cases: [string, string][] = [
    ["FunAudioLLM/SenseVoiceSmall", "STT"],
    ["TeleAI/TeleSpeechASR", "STT"],
    ["whisper-1", "STT"],
    ["whisper-large-v3-turbo", "STT"],
    ["gpt-4o-mini-transcribe", "STT"],
    ["paraformer-realtime-v2", "STT"],
    ["iic/speech_paraformer-large_asr_nat", "STT"],
    ["sherpa-asr-zh", "STT"],
    ["mimo-v2.5-asr", "STT"],
    ["xiaomi/mimo-v2.5-asr", "STT"],
    ["qwen3-asr-flash", "STT"],
    ["asr-v1", "STT"],
    ["custom-asr-large", "STT"],
    ["custom-asr", "STT"],
    ["mimo-v2-tts", "CHAT"],
    ["mimo-v2.5-speech-tts", "CHAT"],
    ["qwen3-tts-flash", "CHAT"],
    ["gpt-4o-mini-tts", "CHAT"],
    ["tts-1-hd", "CHAT"],
    ["speech-tts-v1", "CHAT"],
    ["text-to-speech-1", "CHAT"],
    ["mimo-v2-flash", "CHAT"],
    ["BAAI/bge-m3", "EMBEDDING"],
    ["BAAI/bge-large-zh-v1.5", "EMBEDDING"],
    ["text-embedding-3-small", "EMBEDDING"],
    ["jina-embeddings-v3", "EMBEDDING"],
    ["nomic-embed-text", "EMBEDDING"],
    ["moka-ai/m3e-base", "EMBEDDING"],
    ["BAAI/bge-reranker-v2-m3", "RERANK"],
    ["jina-reranker-v2-base-multilingual", "RERANK"],
    ["rerank-v3.5", "RERANK"],
    ["netease-youdao/bce-reranker-base_v1", "RERANK"],
    ["Qwen/Qwen3-8B", "CHAT"],
    ["deepseek-ai/DeepSeek-V3", "CHAT"],
    ["gpt-4o-mini", "CHAT"],
    ["claude-sonnet-4-5", "CHAT"],
    ["gemini-2.5-flash", "CHAT"],
    ["casrel-chat", "CHAT"],
  ];
  for (const [id, cap] of cases) {
    it(`${id} → ${cap}`, () => assert.equal(classifyModelId(id), cap));
  }

  it("类型化模型列表：去空白、同名去重（以最后一次为准），拆成对话模型与非对话模型", () => {
    const list = normalizeTypedModels([
      { model: " gpt-4o-mini ", capability: "CHAT" },
      { model: "BAAI/bge-m3", capability: "CHAT" },
      { model: "", capability: "STT" },
      { model: "BAAI/bge-m3", capability: "EMBEDDING" },
      { model: "whisper-1", capability: "STT" },
    ]);
    assert.deepEqual(list, [
      { model: "gpt-4o-mini", capability: "CHAT" },
      { model: "BAAI/bge-m3", capability: "EMBEDDING" },
      { model: "whisper-1", capability: "STT" },
    ]);
    assert.deepEqual(splitTypedModels(list), {
      chat: ["gpt-4o-mini"],
      extra: [
        { model: "BAAI/bge-m3", capability: "EMBEDDING" },
        { model: "whisper-1", capability: "STT" },
      ],
    });
  });
});

describe("能力接口地址拼接（不出现 /v1/v1）", () => {
  it("末尾的 /v1 可写可不写；以 /v2 等版本段结尾时直接拼接", () => {
    assert.equal(capabilityEndpoint("https://api.siliconflow.cn/v1", "audio/transcriptions"), "https://api.siliconflow.cn/v1/audio/transcriptions");
    assert.equal(capabilityEndpoint("https://api.siliconflow.cn/v1/", "rerank"), "https://api.siliconflow.cn/v1/rerank");
    assert.equal(capabilityEndpoint("https://api.siliconflow.cn", "embeddings"), "https://api.siliconflow.cn/v1/embeddings");
    assert.equal(capabilityEndpoint("https://dashscope.aliyuncs.com/compatible-mode/v1", "embeddings"), "https://dashscope.aliyuncs.com/compatible-mode/v1/embeddings");
    assert.equal(capabilityEndpoint("https://api.groq.com/openai/v1", "audio/transcriptions"), "https://api.groq.com/openai/v1/audio/transcriptions");
    assert.equal(capabilityEndpoint("https://api.cohere.com/v2", "rerank"), "https://api.cohere.com/v2/rerank");
    assert.equal(capabilityEndpoint("https://open.bigmodel.cn/api/paas/v4", "embeddings"), "https://open.bigmodel.cn/api/paas/v4/embeddings");
    assert.equal(capabilityEndpoint("https://token-plan-cn.xiaomimimo.com", "chat/completions"), "https://token-plan-cn.xiaomimimo.com/v1/chat/completions");
    assert.equal(capabilityEndpoint("https://token-plan-cn.xiaomimimo.com/", "chat/completions"), "https://token-plan-cn.xiaomimimo.com/v1/chat/completions");
    assert.equal(capabilityEndpoint("https://token-plan-cn.xiaomimimo.com/v1", "chat/completions"), "https://token-plan-cn.xiaomimimo.com/v1/chat/completions");
    assert.equal(capabilityEndpoint("https://token-plan-cn.xiaomimimo.com/v1/", "chat/completions"), "https://token-plan-cn.xiaomimimo.com/v1/chat/completions");
    assert.equal(capabilityEndpoint("https://api.xiaomimimo.com", "chat/completions"), "https://api.xiaomimimo.com/v1/chat/completions");
    for (const base of ["https://x.test/v1", "https://x.test/v1/v1", "https://x.test"]) {
      for (const p of ["audio/transcriptions", "chat/completions", "embeddings", "rerank"] as const) assert.doesNotMatch(capabilityEndpoint(base, p), /\/v1\/v1/);
    }
  });

  it("Rerank 先试版本路径，再试 TEI 的根路径 /rerank", () => {
    assert.deepEqual(rerankEndpoints("http://127.0.0.1:8080"), ["http://127.0.0.1:8080/v1/rerank", "http://127.0.0.1:8080/rerank"]);
    assert.deepEqual(rerankEndpoints("https://api.cohere.com/v2"), ["https://api.cohere.com/v2/rerank"]);
  });
});

describe("Rerank 响应解析（多种格式）", () => {
  it("硅基流动 / Jina / Cohere：results[].relevance_score，按分数降序", () => {
    const r = parseRerankResponse({ results: [{ index: 0, relevance_score: 0.1 }, { index: 1, relevance_score: 0.9, document: { text: "x" } }] }, 2);
    assert.deepEqual(r, [
      { index: 1, score: 0.9 },
      { index: 0, score: 0.1 },
    ]);
  });
  it("data[].score、output.results（通义）、TEI 顶层数组、字符串分数", () => {
    assert.deepEqual(parseRerankResponse({ data: [{ index: 1, score: 0.3 }] }, 2), [{ index: 1, score: 0.3 }]);
    assert.deepEqual(parseRerankResponse({ output: { results: [{ index: 0, relevance_score: "0.75" }] } }, 1), [{ index: 0, score: 0.75 }]);
    assert.deepEqual(parseRerankResponse([{ index: 2, score: 0.2 }, { index: 0, score: 0.8 }], 3), [
      { index: 0, score: 0.8 },
      { index: 2, score: 0.2 },
    ]);
  });
  it("越界 / 重复索引被忽略；错误响应给出中文提示", () => {
    assert.deepEqual(parseRerankResponse({ results: [{ index: 5, relevance_score: 1 }, { index: 0, relevance_score: 0.5 }, { index: 0, relevance_score: 0.4 }] }, 2), [{ index: 0, score: 0.5 }]);
    assert.throws(() => parseRerankResponse({ error: { message: "model not found" } }, 2), /重排序请求失败：model not found/);
    assert.throws(() => parseRerankResponse({ foo: 1 }, 2), /格式无法识别/);
  });
});

describe("嵌入响应解析", () => {
  it("data[].embedding 按 index 排序；兼容 base64、embeddings 字段与 TEI 二维数组", () => {
    assert.deepEqual(
      parseEmbeddingResponse({ data: [{ index: 1, embedding: [3, 4] }, { index: 0, embedding: [1, 2] }] }, 2),
      [
        [1, 2],
        [3, 4],
      ],
    );
    const b64 = Buffer.from(new Float32Array([0.5, -1, 2]).buffer).toString("base64");
    assert.deepEqual(parseEmbeddingResponse({ data: [{ embedding: b64 }] }, 1), [[0.5, -1, 2]]);
    assert.deepEqual(parseEmbeddingResponse({ embeddings: [[1, 0]] }, 1), [[1, 0]]);
    assert.deepEqual(parseEmbeddingResponse([[0, 1]], 1), [[0, 1]]);
  });
  it("条数或维度不一致时报错", () => {
    assert.throws(() => parseEmbeddingResponse({ data: [{ embedding: [1] }] }, 2), /期望 2 条/);
    assert.throws(() => parseEmbeddingResponse({ data: [{ embedding: [1] }, { embedding: [1, 2] }] }, 2), /维度不一致/);
    assert.throws(() => parseEmbeddingResponse({ error: "bad key" }, 1), /嵌入请求失败：bad key/);
  });
  it("向量以 Float32 小端保存，往返一致；余弦相似度", () => {
    const v = [0.25, -0.5, 1, 0];
    assert.deepEqual(Array.from(bytesToVector(vectorToBytes(v))), v);
    assert.equal(vectorToBytes(new Array(1024).fill(0.1)).byteLength, 4096);
    assert.equal(cosineSimilarity([1, 0], [1, 0]), 1);
    assert.equal(cosineSimilarity([1, 0], [0, 1]), 0);
    assert.equal(cosineSimilarity([1, 0], [1, 0, 0]), 0, "维度不同不混算");
  });
});

describe("语音识别：响应解析与音频格式识别", () => {
  it("兼容 { text }、纯文本、嵌套 data / results / segments", () => {
    assert.equal(parseTranscriptionResponse("application/json", JSON.stringify({ text: " 你好 " })), "你好");
    assert.equal(parseTranscriptionResponse("text/plain", "纯文本结果\n"), "纯文本结果");
    assert.equal(parseTranscriptionResponse(null, JSON.stringify({ data: { text: "嵌套" } })), "嵌套");
    assert.equal(parseTranscriptionResponse(null, JSON.stringify({ results: [{ text: "第一句" }, { text: "第二句" }] })), "第一句第二句");
    assert.equal(parseTranscriptionResponse(null, JSON.stringify({ segments: [{ text: "a" }, { text: "b" }] })), "ab");
    assert.throws(() => parseTranscriptionResponse("application/json", JSON.stringify({ error: { message: "invalid model" } })), /语音识别失败：invalid model/);
  });
  it("按文件头识别格式，不信任声明的类型；识别不了时只接受白名单", () => {
    assert.deepEqual(sniffAudioFormat(synthTestWav(50)), { ext: "wav", mime: "audio/wav" });
    assert.equal(sniffAudioFormat(new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0, 0, 0, 0, 0, 0, 0, 0]))?.ext, "webm");
    assert.equal(sniffAudioFormat(new Uint8Array([...Buffer.from("OggS"), 0, 0, 0, 0, 0, 0, 0, 0]))?.ext, "ogg");
    assert.equal(sniffAudioFormat(new Uint8Array([0, 0, 0, 0x20, ...Buffer.from("ftypM4A "), 0, 0]))?.ext, "m4a");
    assert.equal(sniffAudioFormat(new Uint8Array([...Buffer.from("ID3"), 4, 0, 0, 0, 0, 0, 0, 0, 0]))?.ext, "mp3");
    assert.equal(detectAudioFormat(new Uint8Array(20), "audio/webm;codecs=opus", "x.bin")?.ext, "webm");
    assert.equal(detectAudioFormat(new Uint8Array(20), "", "录音.m4a")?.ext, "m4a");
    assert.equal(detectAudioFormat(new Uint8Array(20), "application/pdf", "a.pdf"), null);
    assert.equal(detectAudioFormat(Buffer.from("%PDF-1.7 fake pdf"), "audio/wav", "a.wav")?.ext, "wav", "声明类型只在识别不了文件头时才用");
  });
  it("WAV 编码：16 kHz 单声道 16-bit；48 kHz 双声道降采样后时长不变", () => {
    const sr = 48_000;
    const left = new Float32Array(sr).fill(0.5);
    const right = new Float32Array(sr).fill(-0.5);
    const mono = downmixAndResample([left, right], sr);
    assert.equal(mono.length, 16_000);
    assert.ok(mono.every((x) => Math.abs(x) < 1e-6), "双声道取平均");
    const wav = encodeWavPcm16(downmixAndResample([new Float32Array(sr).fill(0.25)], sr));
    assert.deepEqual(parseWavHeader(wav), { channels: 1, sampleRate: 16_000, bitsPerSample: 16, durationMs: 1000 });
    assert.equal(wav.byteLength, 44 + 32_000);
    assert.deepEqual(parseWavHeader(synthTestWav(800)), { channels: 1, sampleRate: 16_000, bitsPerSample: 16, durationMs: 800 });
    assert.equal(parseWavHeader(new Uint8Array(10)), null);
  });

  it("音频 MIME 归一化：audio/wave、audio/x-wav → audio/wav；audio/mp3 → audio/mpeg", () => {
    assert.equal(normalizeAudioMime("audio/wave"), "audio/wav");
    assert.equal(normalizeAudioMime("audio/x-wav"), "audio/wav");
    assert.equal(normalizeAudioMime("audio/x-wav; charset=binary"), "audio/wav");
    assert.equal(normalizeAudioMime("audio/vnd.wave"), "audio/wav");
    assert.equal(normalizeAudioMime("audio/mp3"), "audio/mpeg");
    assert.equal(normalizeAudioMime("audio/mpeg"), "audio/mpeg");
    assert.equal(normalizeAudioMime("audio/mpga"), "audio/mpeg");
    assert.equal(normalizeAudioMime("", "voice.mp3"), "audio/mpeg");
    assert.equal(normalizeAudioMime("", "voice.wav"), "audio/wav");
  });

  it("小米 MiMo 域名与 Chat-ASR 路由判断", () => {
    for (const url of [
      "https://xiaomimimo.com",
      "https://api.xiaomimimo.com",
      "https://token-plan-cn.xiaomimimo.com",
      "https://token-plan-sgp.xiaomimimo.com/v1",
      "https://token-plan-ams.xiaomimimo.com/v1/",
    ]) {
      assert.equal(isXiaomiMimoBaseUrl(url), true, url);
      assert.equal(shouldUseChatCompletionsSttDirect(url, "mimo-v2.5-asr"), true, url);
    }
    assert.equal(isXiaomiMimoBaseUrl("https://evilxiaomimimo.com"), false);
    assert.equal(isXiaomiMimoBaseUrl("https://api.siliconflow.cn/v1"), false);
    assert.equal(isChatCompletionsAsrModel("mimo-v2.5-asr"), true);
    assert.equal(isChatCompletionsAsrModel("xiaomi/mimo-v2.5-asr"), true);
    assert.equal(isChatCompletionsAsrModel("qwen3-asr-flash"), true);
    assert.equal(isChatCompletionsAsrModel("Qwen/Qwen3-ASR-Flash"), true);
    assert.equal(isChatCompletionsAsrModel("whisper-1"), false);
    assert.equal(isChatCompletionsAsrModel("FunAudioLLM/SenseVoiceSmall"), false);
    assert.equal(isChatCompletionsAsrModel("mimo-v2-omni"), false);
    assert.equal(prefersDataUrlAudioInput("https://proxy.example.com", "mimo-v2-omni"), true);
    assert.equal(prefersDataUrlAudioInput("https://proxy.example.com", "gpt-4o-audio-preview"), false);
  });

  it("Chat Completions 响应解析：支持字符串、content parts 数组，且静音返回空字符串合法通过", () => {
    assert.equal(
      parseChatTranscriptionResponse("application/json", JSON.stringify({ choices: [{ index: 0, message: { role: "assistant", content: " 你好，小米 " }, finish_reason: "stop" }] })),
      "你好，小米",
    );
    assert.equal(
      parseChatTranscriptionResponse("application/json", JSON.stringify({ choices: [{ index: 0, message: { role: "assistant", content: "" }, finish_reason: "stop" }] })),
      "",
    );
    assert.equal(
      parseChatTranscriptionResponse("application/json", JSON.stringify({ choices: [{ index: 0, message: { role: "assistant", content: "  \n " }, finish_reason: "stop" }] })),
      "",
    );
    assert.equal(
      parseChatTranscriptionResponse("application/json", JSON.stringify({ choices: [{ index: 0, message: { role: "assistant", content: null }, finish_reason: "stop" }] })),
      "",
    );
    assert.equal(
      parseChatTranscriptionResponse(
        "application/json",
        JSON.stringify({ choices: [{ index: 0, message: { role: "assistant", content: [{ type: "text", text: "第一段" }, { type: "text", text: "第二段" }] } }] }),
      ),
      "第一段第二段",
    );
    assert.equal(
      parseChatTranscriptionResponse("application/json", JSON.stringify({ choices: [{ index: 0, message: { role: "assistant", content: [] } }] })),
      "",
    );
    assert.equal(parseChatTranscriptionResponse("application/json", JSON.stringify({ text: "" })), "");
    assert.equal(parseTranscriptionResponse("application/json", JSON.stringify({ choices: [{ message: { content: "" } }] })), "");
    assert.throws(() => parseChatTranscriptionResponse("application/json", JSON.stringify({ error: { message: "bad model" } })), /语音识别失败：bad model/);
    assert.throws(() => parseChatTranscriptionResponse("text/html", "<html><body>hello</body></html>"), /返回了网页而非 JSON/);
    assert.throws(() => parseChatTranscriptionResponse("application/json", JSON.stringify({ foo: 1 })), /没有返回识别文本/);
  });

  it("小米 MiMo token-plan-cn（带/不带 /v1）直连 /v1/chat/completions，严格校验 Data URL、asr_options、UA 与空串探测", async () => {
    const publicDns = async () => [{ address: "120.92.10.10", family: 4 }];
    const wav = synthTestWav(100);
    for (const baseUrl of [
      "https://token-plan-cn.xiaomimimo.com",
      "https://token-plan-cn.xiaomimimo.com/",
      "https://token-plan-cn.xiaomimimo.com/v1",
      "https://token-plan-cn.xiaomimimo.com/v1/",
    ]) {
      const seen: { url: string; headers: Record<string, string>; body: Record<string, unknown> }[] = [];
      const fakeFetch: typeof fetch = async (input, init) => {
        const headers = (init?.headers ?? {}) as Record<string, string>;
        seen.push({
          url: String(input),
          headers,
          body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
        });
        return new Response(JSON.stringify({ id: "cmpl-1", choices: [{ index: 0, message: { role: "assistant", content: "" }, finish_reason: "stop" }] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      };
      const r = await transcribeAudio(
        { kind: "OPENAI_COMPATIBLE", baseUrl, apiKey: "mimo-test-key", allowPrivateNetwork: false },
        { model: "mimo-v2.5-asr", audio: wav, filename: "oa-probe.wav", mimeType: "audio/x-wav", resolve: publicDns, fetchImpl: fakeFetch },
      );
      assert.equal(r.text, "", `静音测试音频空串合法通过 (${baseUrl})`);
      assert.equal(seen.length, 1, "直连 /v1/chat/completions，不请求 /audio/transcriptions");
      assert.equal(seen[0].url, "https://token-plan-cn.xiaomimimo.com/v1/chat/completions");
      assert.equal(seen[0].headers.Authorization, "Bearer mimo-test-key");
      assert.equal(seen[0].headers["Content-Type"], "application/json");
      assert.equal(seen[0].headers["User-Agent"], CAPABILITY_USER_AGENT);
      assert.deepEqual(seen[0].body.asr_options, { language: "auto" });
      const msg = (seen[0].body.messages as { role: string; content: { type: string; input_audio: { data: string } }[] }[])[0];
      assert.equal(msg.role, "user");
      assert.equal(msg.content[0].type, "input_audio");
      assert.ok(msg.content[0].input_audio.data.startsWith("data:audio/wav;base64,"), "audio/x-wav 归一化为 audio/wav Data URL");
    }

    // audio/mp3 归一化为 data:audio/mpeg;base64,... 且 language 映射到 asr_options
    const mp3Payload = buildChatAudioPayload(
      { model: "mimo-v2.5-asr", audio: new Uint8Array([0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 0, 0, 0, 0]), filename: "clip.mp3", mimeType: "audio/mp3", language: "zh" },
      "data-url",
    );
    assert.deepEqual(mp3Payload.asr_options, { language: "zh" });
    const mp3Data = ((mp3Payload.messages as { content: { input_audio: { data: string } }[] }[])[0].content[0]).input_audio.data;
    assert.ok(mp3Data.startsWith("data:audio/mpeg;base64,"));
  });

  it("上游错误摘要提取与 HTML 过滤，兼容 diagnoseAiError 提示前缀", () => {
    assert.equal(
      extractUpstreamErrorSummary("<html><head><style>body{color:red}</style></head><body><h1>403 Forbidden</h1><p>Access &amp; denied</p></body></html>"),
      "403 Forbidden Access & denied",
    );
    const e401 = capabilityHttpError({ kind: "OPENAI_COMPATIBLE", baseUrl: "https://example.com", apiKey: null, allowPrivateNetwork: false }, "语音识别", 401, JSON.stringify({ error: { message: "Invalid API key" } }));
    assert.equal(e401.status, 401);
    assert.match(e401.message, /模型服务拒绝了请求（401）：API Key 无效/);
    assert.match(e401.message, /Invalid API key/);
    const e502 = capabilityHttpError({ kind: "OPENAI_COMPATIBLE", baseUrl: "https://example.com", apiKey: null, allowPrivateNetwork: false }, "语音识别", 502, "<html><body><h1>502 Bad Gateway</h1></body></html>");
    assert.equal(e502.status, 502);
    assert.match(e502.message, /HTTP 502/);
    assert.ok(!/[<>]/.test(e502.message), "不泄露原始 HTML 标签");
  });
});

describe("语音输入插入光标处", () => {
  it("插在光标处，不覆盖草稿；有选区时插在选区之后", () => {
    assert.deepEqual(insertTranscript("你好世界", 2, 2, "，大家"), { value: "你好，大家世界", caret: 5 });
    assert.deepEqual(insertTranscript("草稿内容", 0, 2, "语音"), { value: "草稿语音内容", caret: 4 });
    assert.deepEqual(insertTranscript("", null, null, " 第一句 "), { value: "第一句", caret: 3 });
    assert.deepEqual(insertTranscript("已有", undefined, undefined, "追加"), { value: "已有追加", caret: 4 });
    assert.deepEqual(insertTranscript("hello", 5, 5, "world"), { value: "hello world", caret: 11 });
    assert.deepEqual(insertTranscript("ab", 1, 1, "X"), { value: "a X b", caret: 3 });
    assert.deepEqual(insertTranscript("原文", 1, 1, "   "), { value: "原文", caret: 1 });
  });
  it("计时显示", () => {
    assert.equal(formatVoiceSeconds(0), "0:00");
    assert.equal(formatVoiceSeconds(9.9), "0:09");
    assert.equal(formatVoiceSeconds(90), "1:30");
  });
});

describe("文档分块", () => {
  it("每块带标题、有重叠、最多 6 块；空正文只用标题", () => {
    assert.deepEqual(chunkDocument("标题", ""), ["标题"]);
    assert.deepEqual(chunkDocument("", "  "), []);
    const chunks = chunkDocument("长文", "字".repeat(5000));
    assert.equal(chunks.length, 6);
    assert.ok(chunks.every((c) => c.startsWith("长文\n")));
    assert.notEqual(docContentHash("a", "b"), docContentHash("a", "c"));
  });
});

describe("同源校验（语音识别 / 嵌入 / 重排序接口）", () => {
  const req = (origin: string | null, host: string, nextOrigin: string) => ({
    headers: new Headers({ ...(origin ? { origin } : {}), host }),
    nextUrl: { origin: nextOrigin },
  });
  it("通过 127.0.0.1 访问时 Next 把 nextUrl 规范化为 localhost，按 Host 头仍判定为同源", () => {
    assert.equal(isSameOriginRequest(req("http://127.0.0.1:3417", "127.0.0.1:3417", "http://localhost:3417")), true);
    assert.equal(isSameOriginRequest(req("http://localhost:3000", "localhost:3000", "http://localhost:3000")), true);
  });
  it("跨站、缺少 Origin、协议不一致时拒绝", () => {
    assert.equal(isSameOriginRequest(req("https://evil.example", "127.0.0.1:3417", "http://localhost:3417")), false);
    assert.equal(isSameOriginRequest(req(null, "127.0.0.1:3417", "http://localhost:3417")), false);
    assert.equal(isSameOriginRequest(req("https://127.0.0.1:3417", "127.0.0.1:3417", "http://localhost:3417")), false);
    assert.equal(isSameOriginRequest(req("null", "127.0.0.1:3417", "http://localhost:3417")), false);
  });
});
