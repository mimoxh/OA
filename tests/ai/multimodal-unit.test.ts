import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { classifyModelId, normalizeTypedModels, splitTypedModels } from "@/lib/ai/model-capabilities";
import { capabilityEndpoint } from "@/lib/ai/capability-http";
import { parseRerankResponse, rerankEndpoints } from "@/lib/ai/rerank";
import { bytesToVector, cosineSimilarity, parseEmbeddingResponse, vectorToBytes } from "@/lib/ai/embeddings";
import { detectAudioFormat, parseTranscriptionResponse, sniffAudioFormat } from "@/lib/ai/speech";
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
    for (const base of ["https://x.test/v1", "https://x.test/v1/v1", "https://x.test"]) {
      for (const p of ["audio/transcriptions", "embeddings", "rerank"] as const) assert.doesNotMatch(capabilityEndpoint(base, p), /\/v1\/v1/);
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
