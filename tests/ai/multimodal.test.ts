import "./setup-db";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { db } from "@/lib/db";
import { createAgent, createAgentSchema, createProvider, createProviderSchema, loadAiSettings, updateProvider, updateProviderSchema } from "@/lib/ai/admin";
import { loadAiViewer, type AiViewer } from "@/lib/ai/visibility";
import {
  capabilityStatus,
  loadCapabilitySettings,
  probeCapability,
  resolveCapabilityModel,
  setModelDefault,
  syncProviderCapabilityModels,
  testCapabilityModel,
} from "@/lib/ai/model-registry";
import { CapabilityApiError, embedForUser, rerankForUser, transcribeForUser } from "@/lib/ai/capability-service";
import { searchDocsHybrid } from "@/lib/ai/doc-semantic-search";
import { executeToolCall, loadToolContext } from "@/lib/ai/tools";
import { visibleSpaceWhere } from "@/lib/docs/access";
import { encodeWavPcm16, parseWavHeader, synthTestWav } from "@/lib/ai/wav";
import { MOCK_DIMS, startMockModelServer, type MockServer } from "./mock-model-server";
import type { z } from "zod";

let rt: Server;
let mock: MockServer;
const ids: Record<string, string> = {};
const v = async (key: string): Promise<AiViewer> => (await loadAiViewer(db, ids[key]))!;
const provider = (x: z.input<typeof createProviderSchema>) => createProviderSchema.parse(x);
const fakeKey = (tail: string) => ["placeholder", "y".repeat(16), tail].join("-");
const SYSTEM_KEY = fakeKey("SYS1");
const ALICE_KEY = fakeKey("ALI1");

let sys: { id: string };
let alicePersonal: { id: string };
const model = async (providerId: string, name: string) => db.aiModelCapability.findUniqueOrThrow({ where: { providerId_model: { providerId, model: name } } });

async function expectApiError(p: Promise<unknown>, status: number, re: RegExp) {
  await assert.rejects(p, (e: unknown) => {
    assert.ok(e instanceof CapabilityApiError, String(e));
    assert.equal(e.status, status, e.message);
    assert.match(e.message, re);
    return true;
  });
}

before(async () => {
  rt = createServer((_req, res) => res.writeHead(200).end("{}"));
  await new Promise<void>((r) => rt.listen(0, "127.0.0.1", r));
  process.env.REALTIME_INTERNAL_URL = `http://127.0.0.1:${(rt.address() as AddressInfo).port}`;
  mock = await startMockModelServer();

  const role = (key: string, perms: string[], extra: object = {}) =>
    db.role.create({ data: { key, name: key, permissions: JSON.stringify(perms), permVersion: 2, ...extra } });
  const adminRole = await role("admin", ["admin"], { system: true });
  const memberRole = await role("member", ["docs:view", "ai:use"]);
  const noAiRole = await role("no_ai", ["docs:view"]);
  const user = async (key: string, roleId: string) => {
    const u = await db.user.create({ data: { email: `${key}@mm.test`, name: key, passwordHash: "x", roleId } });
    await db.userRole.create({ data: { userId: u.id, roleId } });
    ids[key] = u.id;
  };
  await user("admin", adminRole.id);
  await user("alice", memberRole.id);
  await user("bob", memberRole.id);
  await user("carl", noAiRole.id);

  sys = await createProvider(
    db,
    await v("admin"),
    provider({ name: "公司硅基流动", kind: "OPENAI_COMPATIBLE", scope: "SYSTEM", baseUrl: `${mock.url}/v1`, apiKey: SYSTEM_KEY, allowPrivateNetwork: true, models: ["Qwen/Qwen3-8B", "BAAI/bge-m3"] }),
  );
  await syncProviderCapabilityModels(db, await v("admin"), sys.id, [
    { model: "FunAudioLLM/SenseVoiceSmall", capability: "STT" },
    { model: "BAAI/bge-m3", capability: "EMBEDDING" },
    { model: "BAAI/bge-reranker-v2-m3", capability: "RERANK" },
  ]);
  alicePersonal = await createProvider(
    db,
    await v("alice"),
    provider({ name: "Alice 的语音", kind: "OPENAI_COMPATIBLE", baseUrl: mock.url, apiKey: ALICE_KEY, allowPrivateNetwork: true, models: [] }),
  );
  await syncProviderCapabilityModels(db, await v("alice"), alicePersonal.id, [{ model: "whisper-1", capability: "STT" }]);
});

after(async () => {
  await db.$disconnect();
  await mock.close();
  await new Promise<void>((r) => rt.close(() => r()));
});

describe("模型能力类型：对话模型与语音识别 / 嵌入 / 重排序模型分开保存", () => {
  it("同名模型从对话模型列表移出；Agent 下拉只含对话模型，只登记了非对话模型的服务不出现", async () => {
    const p = await db.aiProvider.findUniqueOrThrow({ where: { id: sys.id } });
    assert.deepEqual(JSON.parse(p.models), ["Qwen/Qwen3-8B"], "bge-m3 被登记为嵌入模型后不再是对话模型");
    assert.equal(p.defaultModel, "Qwen/Qwen3-8B");
    const caps = await db.aiModelCapability.findMany({ where: { providerId: sys.id }, orderBy: { model: "asc" } });
    assert.deepEqual(
      caps.map((c) => [c.model, c.capability]),
      [
        ["BAAI/bge-m3", "EMBEDDING"],
        ["BAAI/bge-reranker-v2-m3", "RERANK"],
        ["FunAudioLLM/SenseVoiceSmall", "STT"],
      ],
    );
    // 系统级服务只出现在 AI 管理员的 Agent 下拉框里（普通成员只能用本人的个人服务建助手）
    const sysOpt = (await loadAiSettings(db, await v("admin"))).providerOptions.find((o) => o.id === sys.id)!;
    assert.deepEqual(sysOpt.models, ["Qwen/Qwen3-8B"]);
    const a = await loadAiSettings(db, await v("alice"));
    assert.ok(!a.providerOptions.some((o) => o.id === sys.id), "普通成员的 Agent 下拉框不含系统级服务");
    assert.ok(!a.providerOptions.some((o) => o.id === alicePersonal.id), "只有语音识别模型的个人服务不出现在 Agent 的服务下拉框里");
    assert.ok(a.personalProviders.some((o) => o.id === alicePersonal.id), "但仍在「模型服务」列表中管理");
  });

  it("Agent 不能使用只有非对话模型的服务，也不能把嵌入模型设为对话模型", async () => {
    const alice = await v("alice");
    await assert.rejects(
      db.$transaction(async (tx) => createAgent(tx, alice, createAgentSchema.parse({ name: "错误助手", avatarColor: "#2383e2", providerId: alicePersonal.id }))),
      /没有可用于对话的模型/,
    );
    await assert.rejects(
      db.$transaction(async (tx) => createAgent(tx, await v("admin"), createAgentSchema.parse({ name: "错误助手2", avatarColor: "#2383e2", providerId: sys.id, modelOverride: "BAAI/bge-m3" }))),
      /不在该模型服务的模型列表中|不是对话模型/,
    );
  });

  it("编辑服务修改类型：已有测试结果、维度与默认设置随类型变化清空；整体替换时删除移除的模型", async () => {
    const admin = await v("admin");
    const tmp = await createProvider(db, admin, provider({ name: "临时", kind: "OPENAI_COMPATIBLE", scope: "SYSTEM", baseUrl: mock.url, allowPrivateNetwork: true, models: ["chat-a"] }));
    await syncProviderCapabilityModels(db, admin, tmp.id, [{ model: "m-x", capability: "EMBEDDING" }]);
    const mx = await model(tmp.id, "m-x");
    await db.aiModelCapability.update({ where: { id: mx.id }, data: { dimensions: 8, lastTestOk: true } });
    await setModelDefault(db, admin, { scope: "SYSTEM", capability: "EMBEDDING", modelId: mx.id });
    await syncProviderCapabilityModels(db, admin, tmp.id, [{ model: "m-x", capability: "RERANK" }]);
    const after1 = await model(tmp.id, "m-x");
    assert.equal(after1.capability, "RERANK");
    assert.equal(after1.dimensions, null);
    assert.equal(after1.lastTestOk, null);
    assert.equal(await db.aiModelDefault.count({ where: { modelId: mx.id } }), 0);
    await syncProviderCapabilityModels(db, admin, tmp.id, []);
    assert.equal(await db.aiModelCapability.count({ where: { providerId: tmp.id } }), 0);
    await updateProvider(db, admin, updateProviderSchema.parse({ id: tmp.id, name: "临时", kind: "OPENAI_COMPATIBLE", baseUrl: mock.url, models: ["chat-a"] }));
    await db.aiProvider.delete({ where: { id: tmp.id } });
  });

  it("Anthropic / Gemini 服务不能登记非对话模型", async () => {
    const alice = await v("alice");
    const g = await createProvider(db, alice, provider({ name: "Gemini", kind: "GEMINI", baseUrl: "https://generativelanguage.googleapis.com", models: ["gemini-2.5-flash"] }));
    await assert.rejects(syncProviderCapabilityModels(db, alice, g.id, [{ model: "text-embedding-004", capability: "EMBEDDING" }]), /仅支持 OpenAI 兼容/);
    await db.aiProvider.delete({ where: { id: g.id } });
  });
});

describe("隐私与权限：个人服务只有创建者可见可用（超级管理员同样隔离）", () => {
  it("设置页：bob 与超级管理员都看不到 Alice 个人服务下的模型；密钥不出现在任何视图里", async () => {
    const a = await loadCapabilitySettings(db, await v("alice"));
    assert.deepEqual(a.byProvider[alicePersonal.id].map((m) => m.model), ["whisper-1"]);
    assert.equal(a.byProvider[sys.id], undefined, "普通成员拿不到系统服务的管理视图");
    assert.ok(a.personalOptions.some((o) => o.model === "whisper-1") && a.personalOptions.some((o) => o.model === "FunAudioLLM/SenseVoiceSmall"));
    assert.deepEqual(a.systemOptions, [], "普通成员没有系统默认的可选项");
    for (const key of ["bob", "admin"]) {
      const d = await loadCapabilitySettings(db, await v(key));
      assert.equal(d.byProvider[alicePersonal.id], undefined, `${key} 看不到 Alice 的个人服务`);
      assert.ok(!d.personalOptions.some((o) => o.providerId === alicePersonal.id));
      assert.ok(!d.systemOptions.some((o) => o.providerId === alicePersonal.id));
      const json = JSON.stringify(d);
      assert.ok(!json.includes(ALICE_KEY) && !json.includes(SYSTEM_KEY) && !json.includes("whisper-1"));
    }
    const adminView = await loadCapabilitySettings(db, await v("admin"));
    assert.ok(adminView.byProvider[sys.id].length === 3);
  });

  it("系统默认需要 settings:ai 且只能选系统级服务；个人偏好不能指向他人的个人服务", async () => {
    const whisper = await model(alicePersonal.id, "whisper-1");
    const sense = await model(sys.id, "FunAudioLLM/SenseVoiceSmall");
    await assert.rejects(setModelDefault(db, await v("alice"), { scope: "SYSTEM", capability: "STT", modelId: sense.id }), /没有权限/);
    await assert.rejects(setModelDefault(db, await v("admin"), { scope: "SYSTEM", capability: "STT", modelId: whisper.id }), /只能选择系统级/);
    await assert.rejects(setModelDefault(db, await v("bob"), { scope: "PERSONAL", capability: "STT", modelId: whisper.id }), /不存在或无权使用/);
    await assert.rejects(setModelDefault(db, await v("admin"), { scope: "PERSONAL", capability: "STT", modelId: whisper.id }), /不存在或无权使用/, "超级管理员也不能用别人的个人服务");
    await assert.rejects(setModelDefault(db, await v("admin"), { scope: "SYSTEM", capability: "EMBEDDING", modelId: sense.id }), /不存在或无权使用/, "类型不符");
    await assert.rejects(setModelDefault(db, await v("carl"), { scope: "PERSONAL", capability: "STT", modelId: sense.id }), /没有权限/);
  });

  it("运行时解析：显式指定 → 个人偏好 → 系统默认 → 自动（本人的个人服务优先）", async () => {
    const alice = await v("alice");
    const bob = await v("bob");
    const whisper = await model(alicePersonal.id, "whisper-1");
    const sense = await model(sys.id, "FunAudioLLM/SenseVoiceSmall");
    assert.equal((await resolveCapabilityModel(db, alice, "STT"))?.model, "whisper-1", "没有任何默认时自动选本人的个人服务");
    assert.equal((await resolveCapabilityModel(db, alice, "STT"))?.source, "auto");
    assert.equal((await resolveCapabilityModel(db, bob, "STT"))?.model, "FunAudioLLM/SenseVoiceSmall", "bob 永远不会用到 Alice 的个人服务");
    await setModelDefault(db, await v("admin"), { scope: "SYSTEM", capability: "STT", modelId: sense.id });
    const s = await resolveCapabilityModel(db, alice, "STT");
    assert.deepEqual([s?.model, s?.source], ["FunAudioLLM/SenseVoiceSmall", "system"]);
    await setModelDefault(db, alice, { scope: "PERSONAL", capability: "STT", modelId: whisper.id });
    const p = await resolveCapabilityModel(db, alice, "STT");
    assert.deepEqual([p?.model, p?.source, p?.endpoint.apiKey], ["whisper-1", "personal", ALICE_KEY]);
    assert.equal((await resolveCapabilityModel(db, bob, "STT"))?.source, "system");
    const e = await resolveCapabilityModel(db, alice, "STT", { modelId: "FunAudioLLM/SenseVoiceSmall" });
    assert.deepEqual([e?.model, e?.source], ["FunAudioLLM/SenseVoiceSmall", "explicit"]);
    await assert.rejects(resolveCapabilityModel(db, bob, "STT", { modelId: whisper.id }), /不存在或无权使用/);
    await assert.rejects(resolveCapabilityModel(db, bob, "STT", { modelId: "whisper-1" }), /不存在或无权使用/);
    assert.equal(await resolveCapabilityModel(db, await v("carl"), "STT"), null, "没有 ai:use 时不解析任何模型");
    // 停用系统服务后系统默认失效
    await db.aiProvider.update({ where: { id: sys.id }, data: { enabled: false } });
    assert.equal(await resolveCapabilityModel(db, bob, "STT"), null);
    await db.aiProvider.update({ where: { id: sys.id }, data: { enabled: true } });
    const st = await capabilityStatus(db, bob);
    assert.deepEqual([st.STT.available, st.EMBEDDING.available, st.RERANK.available], [true, true, true]);
    assert.ok(!JSON.stringify(st).includes(SYSTEM_KEY) && !JSON.stringify(st).includes(mock.url));
  });
});

describe("协议与探测", () => {
  it("语音识别：multipart 发送 16 kHz 单声道 WAV 到 /v1/audio/transcriptions，带 Bearer Key", async () => {
    mock.requests.length = 0;
    const r = await testCapabilityModel(db, await v("admin"), { providerId: sys.id, baseUrl: `${mock.url}/v1`, model: "FunAudioLLM/SenseVoiceSmall", capability: "STT" });
    assert.ok(r.ok, r.message);
    assert.match(r.message, /语音识别通路正常/);
    const req = mock.requests.find((x) => x.path === "/v1/audio/transcriptions")!;
    assert.ok(req, "没有出现 /v1/v1");
    assert.equal(req.auth, `Bearer ${SYSTEM_KEY}`, "API Key 留空时使用已保存的 Key");
    assert.equal(req.multipart?.fields.model, "FunAudioLLM/SenseVoiceSmall");
    assert.equal(req.multipart?.fileHead, "RIFF");
    assert.equal(req.multipart?.fileType, "audio/wav");
    const saved = await model(sys.id, "FunAudioLLM/SenseVoiceSmall");
    assert.equal(saved.lastTestOk, true);
    assert.deepEqual(parseWavHeader(synthTestWav()), { channels: 1, sampleRate: 16000, bitsPerSample: 16, durationMs: 800 });
  });

  it("嵌入：float 格式，显示实测维度并写回模型；重排序：返回两条候选的分数", async () => {
    mock.requests.length = 0;
    const e = await testCapabilityModel(db, await v("admin"), { providerId: sys.id, baseUrl: mock.url, model: "BAAI/bge-m3", capability: "EMBEDDING" });
    assert.ok(e.ok, e.message);
    assert.equal(e.dimensions, MOCK_DIMS);
    assert.match(e.message, /1024 维/);
    assert.equal((mock.requests[0].json as { encoding_format?: string }).encoding_format, "float");
    assert.equal((await model(sys.id, "BAAI/bge-m3")).dimensions, 1024);
    const r = await testCapabilityModel(db, await v("admin"), { providerId: sys.id, baseUrl: mock.url, model: "BAAI/bge-reranker-v2-m3", capability: "RERANK" });
    assert.ok(r.ok, r.message);
    assert.equal(r.scores?.length, 2);
    assert.ok(r.scores![0] > r.scores![1], "相关文档得分更高");
    assert.equal(mock.requests.at(-1)?.path, "/v1/rerank");
  });

  it("失败时给出中文原因：404 提示检查地址，401 提示 Key；云元数据地址始终拦截", async () => {
    const cfg = { kind: "OPENAI_COMPATIBLE", baseUrl: `${mock.url}/nope`, apiKey: null, allowPrivateNetwork: true };
    const r404 = await probeCapability(cfg, "x", "EMBEDDING");
    assert.equal(r404.ok, false);
    assert.match(r404.message, /接口不存在（404）/);
    mock.failNext("/v1/embeddings", 401);
    const r401 = await probeCapability({ ...cfg, baseUrl: mock.url }, "x", "EMBEDDING");
    assert.equal(r401.ok, false);
    assert.match(r401.message, /Key|密钥|401/);
    const meta = await testCapabilityModel(db, await v("alice"), { baseUrl: "http://169.254.169.254/latest", allowPrivateNetwork: true, model: "x", capability: "STT" });
    assert.equal(meta.ok, false);
    assert.match(meta.message, /169\.254|链路本地|元数据|不允许/);
    await assert.rejects(testCapabilityModel(db, await v("bob"), { providerId: alicePersonal.id, baseUrl: mock.url, model: "whisper-1", capability: "STT" }), /不存在|无权/);
  });
});

describe("语音识别 / 嵌入 / 重排序接口", () => {
  const wav = () => encodeWavPcm16(new Float32Array(16000).fill(0.1));

  it("转写：返回 text / model / providerName / durationMs；language 透传", async () => {
    mock.requests.length = 0;
    const r = await transcribeForUser(db, await v("bob"), { bytes: wav(), mimeType: "audio/wav", filename: "voice.wav", language: "zh" });
    assert.equal(r.text, "模拟识别：请帮我总结今天的会议纪要");
    assert.equal(r.model, "FunAudioLLM/SenseVoiceSmall");
    assert.equal(r.providerName, "公司硅基流动");
    assert.ok(Number.isInteger(r.durationMs) && r.durationMs >= 0);
    assert.equal(mock.requests[0].multipart?.fields.language, "zh");
    const mine = await transcribeForUser(db, await v("alice"), { bytes: wav(), mimeType: "audio/wav", filename: "voice.wav" });
    assert.equal(mine.model, "whisper-1", "个人偏好优先");
    assert.equal(mock.requests.at(-1)?.auth, `Bearer ${ALICE_KEY}`);
  });

  it("转写：权限、空文件、超过 25 MB、不支持的格式、指定不可见模型、上游失败", async () => {
    const bob = await v("bob");
    await expectApiError(transcribeForUser(db, await v("carl"), { bytes: wav(), mimeType: "audio/wav", filename: "a.wav" }), 403, /ai:use/);
    await expectApiError(transcribeForUser(db, bob, { bytes: new Uint8Array(0), mimeType: "audio/wav", filename: "a.wav" }), 400, /为空/);
    await expectApiError(transcribeForUser(db, bob, { bytes: new Uint8Array(25 * 1024 * 1024 + 1), mimeType: "audio/wav", filename: "a.wav" }), 413, /25 MB/);
    await expectApiError(transcribeForUser(db, bob, { bytes: new Uint8Array([...Buffer.from("fLaC"), ...new Array(20).fill(0)]), mimeType: "audio/flac", filename: "a.flac" }), 415, /不支持的音频格式/);
    await expectApiError(transcribeForUser(db, bob, { bytes: Buffer.from("%PDF-1.7 not audio at all"), mimeType: "application/pdf", filename: "a.pdf" }), 415, /wav \/ webm \/ mp4 \/ m4a \/ ogg \/ mp3/);
    await expectApiError(transcribeForUser(db, bob, { bytes: wav(), mimeType: "audio/wav", filename: "a.wav", model: "whisper-1" }), 404, /不存在或无权使用/);
    mock.failNext("/v1/audio/transcriptions", 500);
    await expectApiError(transcribeForUser(db, bob, { bytes: wav(), mimeType: "audio/wav", filename: "a.wav" }), 502, /.+/);
    for (const [mime, name, head] of [
      ["audio/webm", "a.webm", [0x1a, 0x45, 0xdf, 0xa3]],
      ["audio/ogg", "a.ogg", [...Buffer.from("OggS")]],
      ["audio/mp4", "a.m4a", [0, 0, 0, 0x20, ...Buffer.from("ftypM4A ")]],
      ["audio/mpeg", "a.mp3", [...Buffer.from("ID3")]],
    ] as const) {
      const bytes = new Uint8Array([...head, ...new Array(64).fill(1)]);
      const r = await transcribeForUser(db, bob, { bytes, mimeType: mime, filename: name });
      assert.ok(r.text, name);
      assert.match(mock.requests.at(-1)!.multipart!.fields.model, /SenseVoice/);
    }
  });

  it("没有可用模型时返回 409 no_model，提示去设置", async () => {
    await db.aiModelDefault.deleteMany({});
    await db.aiProvider.update({ where: { id: sys.id }, data: { enabled: false } });
    try {
      await expectApiError(transcribeForUser(db, await v("bob"), { bytes: wav(), mimeType: "audio/wav", filename: "a.wav" }), 409, /模型服务/);
      await expectApiError(embedForUser(db, await v("bob"), { input: "x" }), 409, /嵌入模型/);
      await expectApiError(rerankForUser(db, await v("bob"), { query: "x", documents: ["a"] }), 409, /重排序模型/);
    } finally {
      await db.aiProvider.update({ where: { id: sys.id }, data: { enabled: true } });
    }
  });

  it("嵌入 / 重排序：参数限制与正常返回", async () => {
    const bob = await v("bob");
    const e = await embedForUser(db, bob, { input: ["请假审批", "午餐菜单"] });
    assert.equal(e.dimensions, MOCK_DIMS);
    assert.equal(e.data.length, 2);
    assert.equal(e.model, "BAAI/bge-m3");
    await expectApiError(embedForUser(db, bob, { input: new Array(33).fill("x") }), 400, /最多 32 条/);
    await expectApiError(embedForUser(db, bob, { input: [] }), 400, /不能为空/);
    await expectApiError(embedForUser(db, bob, { input: "x".repeat(8001) }), 400, /8000/);
    const r = await rerankForUser(db, bob, { query: "请假审批", documents: ["午餐菜单", "请假需要审批"], topN: 2 });
    assert.equal(r.results[0].index, 1);
    await expectApiError(rerankForUser(db, bob, { query: "", documents: ["a"] }), 400, /query/);
    await expectApiError(rerankForUser(db, bob, { query: "q", documents: new Array(65).fill("a") }), 400, /64/);
  });
});

describe("云文档混合检索（关键词 + 语义 + Rerank），零越权", () => {
  let pub: { id: string };
  let bobSpace: { id: string };
  const docIds: Record<string, string> = {};
  before(async () => {
    const now = new Date();
    pub = await db.space.create({ data: { name: "公司制度", createdById: ids.admin, visibility: "PUBLIC" } });
    bobSpace = await db.space.create({ data: { name: "Bob 的个人空间", createdById: ids.bob, ownerId: ids.bob, visibility: "PRIVATE" } });
    const doc = async (key: string, spaceId: string, title: string, text: string) => {
      const d = await db.document.create({ data: { spaceId, title, text, createdById: ids.admin, updatedAt: now } });
      docIds[key] = d.id;
    };
    await doc("leave", pub.id, "人事制度", "员工请假需要提前在审批中心提交申请，年假与休假规则见附件。");
    await doc("lunch", pub.id, "食堂安排", "本周午餐菜单：番茄炒蛋、红烧肉。");
    await doc("expense", pub.id, "财务报销", "报销需要上传发票并走审批。");
    await doc("bobPrivate", bobSpace.id, "我的休假计划", "明年的年假休假申请草稿，私人内容。");
  });

  const where = async (key: string) => ({ deletedAt: null, isTemplate: false, space: visibleSpaceWhere((await loadToolContext(db, ids[key]))!.user) });

  it("关键词搜不到的自然语言问题按语义命中；绝不返回、也不发送不可见空间的文档", async () => {
    mock.requests.length = 0;
    const alice = await v("alice");
    const r = await searchDocsHybrid(db, alice, "怎样申请休假", { where: await where("alice"), limit: 5 });
    assert.equal(r.mode, "hybrid");
    assert.equal(r.embeddingModel, "BAAI/bge-m3");
    assert.equal(r.hits[0]?.id, docIds.leave, JSON.stringify(r.hits.map((h) => h.title)));
    assert.equal(r.hits[0].matchedBy, "semantic");
    assert.ok(!r.hits.some((h) => h.id === docIds.bobPrivate), "Alice 看不到 Bob 的个人空间");
    assert.ok(!r.hits.some((h) => h.id === docIds.lunch), "不相关的文档不返回");
    assert.equal(r.reranked, true);
    assert.equal(r.rerankModel, "BAAI/bge-reranker-v2-m3");
    const sent = JSON.stringify(mock.requests.map((x) => x.json));
    assert.ok(!sent.includes("私人内容"), "不可见文档的内容从未发给嵌入 / 重排序模型");
    const indexed = await db.aiDocEmbedding.findMany({ select: { documentId: true, dimensions: true } });
    assert.ok(indexed.length > 0 && indexed.every((x) => x.documentId !== docIds.bobPrivate && x.dimensions === MOCK_DIMS));
  });

  it("Bob 能搜到自己的个人空间；索引复用（内容未变化时不重复嵌入）", async () => {
    const bob = await v("bob");
    await searchDocsHybrid(db, bob, "怎样申请休假", { where: await where("bob"), limit: 5 });
    mock.requests.length = 0;
    const r = await searchDocsHybrid(db, bob, "怎样申请休假", { where: await where("bob"), limit: 5 });
    assert.ok(r.hits.some((h) => h.id === docIds.bobPrivate));
    const embedCalls = mock.requests.filter((x) => x.path === "/v1/embeddings");
    assert.equal(embedCalls.length, 1, "只嵌入查询本身");
  });

  it("文档内容变化后重新索引", async () => {
    await db.document.update({ where: { id: docIds.lunch }, data: { text: "午餐改为周五会议后在食堂集合。" } });
    mock.requests.length = 0;
    await searchDocsHybrid(db, await v("alice"), "会议安排", { where: await where("alice"), limit: 5 });
    const inputs = mock.requests.filter((x) => x.path === "/v1/embeddings").flatMap((x) => (x.json as { input: string[] }).input);
    assert.ok(inputs.some((t) => t.includes("周五会议")), "变化的文档被重新嵌入");
    assert.ok(!inputs.some((t) => t.includes("报销需要上传发票")), "未变化的文档不重复嵌入");
  });

  it("平滑降级：没有 ai:use / 没有嵌入模型 / 嵌入出错 / 重排序出错", async () => {
    const carlWhere = await where("carl");
    const k = await searchDocsHybrid(db, await v("carl"), "请假", { where: carlWhere, limit: 5 });
    assert.equal(k.mode, "keyword");
    assert.deepEqual(k.hits.map((h) => h.id), [docIds.leave]);
    mock.failNext("/v1/embeddings", 500);
    const f = await searchDocsHybrid(db, await v("alice"), "请假", { where: await where("alice"), limit: 5 });
    assert.equal(f.mode, "keyword");
    assert.ok(f.fallbackReason);
    assert.deepEqual(f.hits.map((h) => h.id), [docIds.leave]);
    mock.failNext("/v1/rerank", 500);
    const nr = await searchDocsHybrid(db, await v("alice"), "怎样申请休假", { where: await where("alice"), limit: 5 });
    assert.equal(nr.mode, "hybrid");
    assert.equal(nr.reranked, false);
    assert.equal(nr.hits[0]?.id, docIds.leave);
    const emb = await model(sys.id, "BAAI/bge-m3");
    await db.aiModelCapability.update({ where: { id: emb.id }, data: { enabled: false } });
    try {
      const none = await searchDocsHybrid(db, await v("bob"), "怎样申请休假", { where: await where("bob"), limit: 5 });
      assert.equal(none.mode, "keyword");
      assert.equal(none.fallbackReason, "未配置嵌入模型");
      assert.deepEqual(none.hits, []);
    } finally {
      await db.aiModelCapability.update({ where: { id: emb.id }, data: { enabled: true } });
    }
  });

  it("AI 工具 search_accessible_docs（Hermes MCP 复用同一实现）走混合检索且只返回可见文档", async () => {
    const ctx = (await loadToolContext(db, ids.alice))!;
    const out = await executeToolCall({ id: "c1", type: "function", function: { name: "search_accessible_docs", arguments: JSON.stringify({ query: "怎样申请休假" }) } }, ["search_accessible_docs"], ctx);
    assert.ok(out.ok, JSON.stringify(out.result));
    const res = out.result as { mode: string; items: { id: string; snippet: string; relevance?: number }[] };
    assert.equal(res.mode, "语义检索 + 重排序");
    assert.equal(res.items[0].id, docIds.leave);
    assert.ok(typeof res.items[0].relevance === "number");
    assert.ok(!res.items.some((i) => i.id === docIds.bobPrivate));
    const kw = await executeToolCall({ id: "c2", type: "function", function: { name: "search_accessible_docs", arguments: JSON.stringify({ query: "报销" }) } }, ["search_accessible_docs"], ctx);
    assert.ok((kw.result as { items: { id: string }[] }).items.some((i) => i.id === docIds.expense));
  });
});
