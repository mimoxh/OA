import path from "node:path";
import { designRules } from "./design.mjs";
import { isNextImport, isSharedFile, nextPath, parseModule, resolveLocal, serverImportReason, serverPath } from "./module-graph.mjs";

const EXEMPTION_MESSAGE =
  'Exemptions for oa/* and no-restricted-* rules need "-- <reason>; expires YYYY-MM-DD; approved-by: <human>".';

const AGENT_NAMES = new Set([
  "devin",
  "claude",
  "codex",
  "mimo",
  "droid",
  "gemini",
  "agent",
  "bot",
  "ai",
]);

const DIRECTIVE_PATTERN = /^(eslint-disable-next-line|eslint-disable-line|eslint-disable)\s*(.*)$/;
const EXEMPTION_PATTERN = /^([^;]+); expires (\d{4}-\d{2}-\d{2}); approved-by: (.+)$/;

function isTargetRule(ruleName) {
  return ruleName.startsWith("oa/") || ruleName.startsWith("no-restricted-");
}

function isValidDate(value) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

function todayString() {
  const now = new Date();
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function hasValidExemption(description) {
  const match = EXEMPTION_PATTERN.exec(description.trim());
  if (!match) return false;
  const [, reason, expires, approvedBy] = match;
  if (!reason.trim()) return false;
  const name = approvedBy.trim();
  if (!name || AGENT_NAMES.has(name.toLowerCase())) return false;
  return isValidDate(expires) && expires >= todayString();
}

function parseDirective(comment) {
  const match = DIRECTIVE_PATTERN.exec(comment.value.trim());
  if (!match) return null;
  const rest = match[2] ?? "";
  const separatorIndex = rest.indexOf(" -- ");
  const ruleText = (separatorIndex === -1 ? rest : rest.slice(0, separatorIndex)).trim();
  const description = separatorIndex === -1 ? "" : rest.slice(separatorIndex + 4);
  const rules = ruleText
    .split(",")
    .map((ruleName) => ruleName.trim())
    .filter(Boolean);
  return { rules, description };
}

function isSrcOrTestFile(filename) {
  const normalized = filename.replaceAll("\\", "/");
  return /(?:^|\/)(?:src|tests)\//.test(normalized);
}

const exemptionFormatRule = {
  meta: {
    type: "problem",
    docs: {
      description: "require dated human-approved exemptions for architecture lint rules",
    },
    messages: {
      exemptionFormat: EXEMPTION_MESSAGE,
    },
    schema: [],
  },
  create(context) {
    const sourceCode = context.sourceCode;
    return {
      Program() {
        for (const comment of sourceCode.getAllComments()) {
          const directive = parseDirective(comment);
          if (!directive) continue;
          const targetsArchitectureRule = directive.rules.some(isTargetRule);
          if (targetsArchitectureRule && !hasValidExemption(directive.description)) {
            context.report({
              loc: { line: comment.loc.start.line, column: comment.loc.start.column - 1 },
              messageId: "exemptionFormat",
            });
            continue;
          }
          if (directive.rules.length === 0 && isSrcOrTestFile(context.filename)) {
            context.report({
              loc: { line: comment.loc.start.line, column: comment.loc.start.column - 1 },
              messageId: "exemptionFormat",
            });
          }
        }
      },
    };
  },
};

const ORCA_SOFT_DELETED_MODELS = new Map([
  ["orcaWorktree", "OrcaWorktree"],
  ["orcaHostSetup", "OrcaHostSetup"],
  ["orcaAutomation", "OrcaAutomation"],
]);

const ORCA_READ_METHODS = new Set([
  "findMany",
  "findFirst",
  "findFirstOrThrow",
  "findUnique",
  "findUniqueOrThrow",
  "count",
  "groupBy",
  "aggregate",
]);

function keyName(node) {
  if (!node) return null;
  if (node.type === "Identifier") return node.name;
  if (node.type === "Literal" && typeof node.value === "string") return node.value;
  if (node.type === "TemplateLiteral" && node.expressions.length === 0) {
    return node.quasis[0]?.value.cooked ?? null;
  }
  return null;
}

function unwrapChain(node) {
  return node?.type === "ChainExpression" ? node.expression : node;
}

function orcaModelFromMemberObject(node) {
  let current = unwrapChain(node);
  while (current?.type === "MemberExpression") {
    const property = keyName(current.property);
    if (ORCA_SOFT_DELETED_MODELS.has(property)) return property;
    current = unwrapChain(current.object);
  }
  return null;
}

function objectProperty(objectExpression, name) {
  for (const property of objectExpression.properties) {
    if (property.type === "Property" && keyName(property.key) === name) return property;
  }
  return null;
}

/** Prisma drops an undefined filter, so `removedAt: undefined` reads removed rows without saying so. */
function hasRemovedAtKey(objectExpression) {
  const value = objectProperty(objectExpression, "removedAt")?.value;
  return !!value && !(value.type === "Identifier" && value.name === "undefined");
}

/** The one way to read removed rows on purpose. It must be the real import: a local function of the same name does not count. */
const REMOVED_ROWS_ENTRY = "includingRemovedOrcaRows";
const REMOVED_ROWS_MODULE = /(?:^|\/)removed-rows$/;

function isRemovedRowsEntry(node, sourceCode) {
  if (node?.type !== "CallExpression" || node.callee.type !== "Identifier") return false;
  for (let scope = sourceCode.getScope(node); scope; scope = scope.upper) {
    const variable = scope.set.get(node.callee.name);
    if (!variable) continue;
    return variable.defs.some(
      (def) =>
        def.type === "ImportBinding" &&
        def.node.type === "ImportSpecifier" &&
        keyName(def.node.imported) === REMOVED_ROWS_ENTRY &&
        REMOVED_ROWS_MODULE.test(def.parent.source.value),
    );
  }
  return false;
}

function statesRemovedRows(args, sourceCode) {
  const arg = unwrapChain(args[0]);
  if (!arg || arg.type !== "ObjectExpression") return false;
  const whereProperty = objectProperty(arg, "where");
  const where = unwrapChain(whereProperty?.value);
  if (isRemovedRowsEntry(where, sourceCode)) return true;
  if (!where || where.type !== "ObjectExpression") return false;
  if (hasRemovedAtKey(where)) return true;
  const andProperty = objectProperty(where, "AND");
  const andValue = unwrapChain(andProperty?.value);
  return (
    andValue?.type === "ArrayExpression" &&
    andValue.elements.some(
      (element) => element?.type === "ObjectExpression" && hasRemovedAtKey(element),
    )
  );
}

function isGeneratedFile(filename) {
  return /(?:^|\/)src\/generated\//.test(filename.replaceAll("\\", "/"));
}

/** brand type → how to get one, and the only files allowed to assert it. */
const BRANDS = new Map([
  ["OrcaWriteTx", { producer: "runSqliteImmediateTx", files: ["src/lib/orca/v3/tx.ts"] }],
  ["VisibleBotIds", { producer: "resolveOrcaScope / loadVisibleBotIds / visibleBotIdsOf / assertOrcaBotCapability", files: ["src/lib/orca/ownership.ts"] }],
  ["VisibleBotId", { producer: "visibleBotId(scope, botId)", files: ["src/lib/orca/visible-bot-shared.ts"] }],
  ["VisibleBotName", { producer: "visibleBotName(scope, botId, name)", files: ["src/lib/orca/visible-bot-shared.ts"] }],
]);

function typeReferenceName(node) {
  if (!node) return null;
  if (node.type === "Identifier") return node.name;
  if (node.type === "TSQualifiedName") return typeReferenceName(node.right);
  return null;
}

function collectTypeNames(node, out, seen = new Set()) {
  if (!node || typeof node !== "object" || seen.has(node)) return;
  seen.add(node);
  if (node.type === "TSTypeReference") {
    const name = typeReferenceName(node.typeName);
    if (name) out.add(name);
  }
  for (const [key, value] of Object.entries(node)) {
    if (key === "parent" || key === "loc" || key === "range") continue;
    if (Array.isArray(value)) {
      for (const child of value) {
        if (child && typeof child === "object" && typeof child.type === "string") collectTypeNames(child, out, seen);
      }
    } else if (value && typeof value === "object" && typeof value.type === "string") {
      collectTypeNames(value, out, seen);
    }
  }
}

function isTestFile(filename) {
  return /(?:^|\/)tests\//.test(filename.replaceAll("\\", "/"));
}

const noBrandCastRule = {
  meta: {
    type: "problem",
    docs: {
      description: "forbid casting values to branded ownership types outside their producers",
    },
    messages: {
      noBrandCast:
        "Don't cast to {{type}}; get it from {{producer}}. Only {{files}} may assert it.",
    },
    schema: [],
  },
  create(context) {
    if (isTestFile(context.filename)) return {};
    const filename = context.filename.replaceAll("\\", "/");
    function check(node) {
      const names = new Set();
      collectTypeNames(node.typeAnnotation, names);
      for (const [type, { producer, files }] of BRANDS) {
        if (!names.has(type) || files.some((path) => filename.endsWith(path))) continue;
        context.report({ node, messageId: "noBrandCast", data: { type, producer, files: files.join(", ") } });
        return;
      }
    }
    return {
      TSAsExpression: check,
      TSTypeAssertion: check,
    };
  },
};

const BOT_FIELD_PATTERN = /^(?:bot|[a-z]\w*Bot)(Id|Name)$/;
const BOT_OBJECT_PATTERN = /^(?:bots?|[a-z]\w*Bots?)$/;
/** Orca's own bot id (not the OA row id); member projections drop it through stripMemberSensitive. */
const RAW_ORCA_BOT_ID = "orcaBotId";

/** The `string` keyword inside `string`, `string | null` or `(string | null)[]`. */
function plainStringNode(node) {
  if (!node) return null;
  if (node.type === "TSStringKeyword") return node;
  if (node.type === "TSUnionType") return node.types.map(plainStringNode).find(Boolean) ?? null;
  if (node.type === "TSArrayType") return plainStringNode(node.elementType);
  return null;
}

function typeLiterals(node) {
  if (!node) return [];
  if (node.type === "TSTypeLiteral") return [node];
  if (node.type === "TSArrayType") return typeLiterals(node.elementType);
  if (node.type === "TSUnionType" || node.type === "TSIntersectionType") return node.types.flatMap(typeLiterals);
  return [];
}

function enclosingTypeName(node) {
  for (let current = node.parent; current; current = current.parent) {
    if (current.type === "TSTypeAliasDeclaration" || current.type === "TSInterfaceDeclaration") return current.id.name;
  }
  return null;
}

const visibleBotFieldsRule = {
  meta: {
    type: "problem",
    docs: {
      description: "require VisibleBotId / VisibleBotName for Orca bot identity fields in viewer DTO types",
    },
    messages: {
      plainBotField:
        "{{dto}}.{{field}} goes to a viewer who may not be allowed to know this bot: type it {{brand}} (src/lib/orca/visible-bot-shared.ts) and fill it with {{producer}}.",
    },
    schema: [],
  },
  create(context) {
    function report(node, dto, field, kind) {
      context.report({
        node,
        messageId: "plainBotField",
        data: {
          dto,
          field,
          brand: kind === "Id" ? "VisibleBotId" : "VisibleBotName",
          producer: kind === "Id" ? "visibleBotId(scope, botId)" : "visibleBotName(scope, botId, name)",
        },
      });
    }
    return {
      TSPropertySignature(node) {
        const field = keyName(node.key);
        if (!field || field === RAW_ORCA_BOT_ID) return;
        const dto = enclosingTypeName(node);
        if (!dto?.endsWith("DTO")) return;
        const type = node.typeAnnotation?.typeAnnotation;
        const kind = BOT_FIELD_PATTERN.exec(field)?.[1];
        if (kind) {
          const plain = plainStringNode(type);
          if (plain) report(plain, dto, field, kind);
          return;
        }
        if (!BOT_OBJECT_PATTERN.test(field)) return;
        for (const literal of typeLiterals(type)) {
          for (const member of literal.members) {
            const name = member.type === "TSPropertySignature" ? keyName(member.key) : null;
            if (name !== "id" && name !== "name") continue;
            const plain = plainStringNode(member.typeAnnotation?.typeAnnotation);
            if (plain) report(plain, dto, `${field}.${name}`, name === "id" ? "Id" : "Name");
          }
        }
      },
    };
  },
};

const WRITE_METHODS = new Set([
  "create",
  "createMany",
  "createManyAndReturn",
  "update",
  "updateMany",
  "updateManyAndReturn",
  "upsert",
  "delete",
  "deleteMany",
]);

const orcaRunWritesRule = {
  meta: {
    type: "problem",
    docs: {
      description: "require the write-lock client for TaskOrcaRun writes",
    },
    messages: {
      rawRunWrite:
        "Write TaskOrcaRun through orcaRunWrites(tx).{{method}}(...) from src/lib/orca/v3/tx.ts, with the tx handed out by runSqliteImmediateTx; a write outside the lock races with dispatch, cancel and receipts.",
    },
    schema: [],
  },
  create(context) {
    if (isGeneratedFile(context.filename)) return {};
    return {
      CallExpression(node) {
        const callee = unwrapChain(node.callee);
        if (callee?.type !== "MemberExpression") return;
        const method = keyName(callee.property);
        if (!WRITE_METHODS.has(method)) return;
        const model = unwrapChain(callee.object);
        if (model?.type !== "MemberExpression" || keyName(model.property) !== "taskOrcaRun") return;
        context.report({ node, messageId: "rawRunWrite", data: { method } });
      },
    };
  },
};

/** Where keys that pin an OrcaSession row to one machine (or to one bot, which lives on one machine). */
const SESSION_SOURCE_KEYS = ["instanceId", "hostId", "host", "botId", "id", "sessionKey"];

/** Object literals an AND / OR list can contribute, looking through spreads and conditionals; null when it is built elsewhere. */
function listedObjects(node) {
  const value = unwrapChain(node);
  if (!value) return [];
  if (value.type === "ObjectExpression") return [value];
  if (value.type === "SpreadElement") return listedObjects(value.argument);
  if (value.type === "ConditionalExpression") return mergeListed([value.consequent, value.alternate]);
  if (value.type === "ArrayExpression") return mergeListed(value.elements);
  return null;
}

function mergeListed(nodes) {
  const lists = nodes.map(listedObjects);
  return lists.includes(null) ? null : lists.flat();
}

function isPinnedToSource(where) {
  if (SESSION_SOURCE_KEYS.some((key) => objectProperty(where, key))) return true;
  const and = objectProperty(where, "AND");
  if (and && (listedObjects(and.value) ?? []).some(isPinnedToSource)) return true;
  // Every alternative must be pinned; a list built by a helper (botHomeSources) or passed in is taken as a source scope.
  const or = objectProperty(where, "OR");
  const branches = or ? listedObjects(or.value) : [];
  return branches === null || (branches.length > 0 && branches.every(isPinnedToSource));
}

/** where object literals that filter on the raw orcaSessionId without a source, including those nested in AND / OR. */
function rawSessionIdWheres(where) {
  if (where?.type !== "ObjectExpression" || isPinnedToSource(where)) return [];
  if (objectProperty(where, "orcaSessionId")) return [where];
  return ["AND", "OR"].flatMap((key) => (listedObjects(objectProperty(where, key)?.value) ?? []).flatMap(rawSessionIdWheres));
}

/** The object literal behind `helper(...)` when the helper is a function in the same file. */
function returnedObject(node, program) {
  if (node?.type !== "CallExpression" || node.callee.type !== "Identifier") return null;
  const fn = program.body.find((item) => item.type === "FunctionDeclaration" && item.id?.name === node.callee.name);
  const returned = fn?.body.body.find((item) => item.type === "ReturnStatement")?.argument;
  const value = returned?.type === "TSAsExpression" ? returned.expression : returned;
  return value?.type === "ObjectExpression" ? value : null;
}

/** The caller can compare sources itself: it reads both instanceId and host. */
function selectsSessionSource(args, program) {
  const select = unwrapChain(objectProperty(args, "select")?.value);
  if (select?.type === "ObjectExpression") {
    const parts = [select, ...select.properties.filter((p) => p.type === "SpreadElement").map((p) => returnedObject(p.argument, program))];
    return ["instanceId", "host"].every((key) => parts.some((part) => part && objectProperty(part, key)));
  }
  const include = unwrapChain(objectProperty(args, "include")?.value);
  return include?.type === "ObjectExpression" && !!objectProperty(include, "host");
}

const orcaSessionSourceRule = {
  meta: {
    type: "problem",
    docs: {
      description: "require a source machine when looking up OrcaSession by the raw Orca session id",
    },
    messages: {
      unscopedSessionId:
        "orcaSessionId is only unique on one machine, so this can return another node's session. Pin the where with botId / instanceId / hostId (OR: botHomeSources(bot) for a bot's own chat), or select instanceId and host and match with isSameSourceSessionRow / pickSameSourceSessionRow (src/lib/orca/v3/session-link.ts).",
    },
    schema: [],
  },
  create(context) {
    if (isGeneratedFile(context.filename)) return {};
    return {
      CallExpression(node) {
        const callee = unwrapChain(node.callee);
        if (callee?.type !== "MemberExpression") return;
        const method = keyName(callee.property);
        if (!ORCA_READ_METHODS.has(method) && !WRITE_METHODS.has(method)) return;
        const model = unwrapChain(callee.object);
        if (model?.type !== "MemberExpression" || keyName(model.property) !== "orcaSession") return;
        const args = unwrapChain(node.arguments[0]);
        if (args?.type !== "ObjectExpression") return;
        const wheres = rawSessionIdWheres(unwrapChain(objectProperty(args, "where")?.value));
        if (!wheres.length || selectsSessionSource(args, context.sourceCode.ast)) return;
        for (const where of wheres) context.report({ node: where, messageId: "unscopedSessionId" });
      },
    };
  },
};

const orcaLiveRowsRule = {
  meta: {
    type: "problem",
    docs: {
      description: "require reads of soft-deleted Orca rows to say whether removed rows count",
    },
    messages: {
      missingRemovedAt:
        "{{model}} rows are soft-deleted. To read live rows, put removedAt: null directly in this where. If this read must also see removed rows (sync reconciliation, restore, cleanup, telling removed from missing), write where: includingRemovedOrcaRows({ ... }) from src/lib/orca/v3/removed-rows.ts.",
    },
    schema: [],
  },
  create(context) {
    if (isGeneratedFile(context.filename)) return {};
    return {
      CallExpression(node) {
        const callee = unwrapChain(node.callee);
        if (callee?.type !== "MemberExpression") return;
        const method = keyName(callee.property);
        if (!ORCA_READ_METHODS.has(method)) return;
        const modelKey = orcaModelFromMemberObject(callee.object);
        if (!modelKey) return;
        if (statesRemovedRows(node.arguments, context.sourceCode)) return;
        context.report({
          node,
          messageId: "missingRemovedAt",
          data: { model: ORCA_SOFT_DELETED_MODELS.get(modelKey) },
        });
      },
    };
  },
};

const parsedSources = new WeakMap();

function parsedSource(context) {
  const { sourceCode } = context;
  if (!parsedSources.has(sourceCode)) parsedSources.set(sourceCode, parseModule(sourceCode.text, context.filename));
  return parsedSources.get(sourceCode);
}

function isUnitTest(filename) {
  return /\.test\.[cm]?[jt]sx?$/.test(filename);
}

const clientBoundaryRule = {
  meta: {
    type: "problem",
    docs: {
      description: "forbid server modules in the runtime import chain of client components and *-shared files",
    },
    messages: {
      serverImport:
        'This file runs in the browser, but the import reaches server code: {{chain}}. Move the constants, pure functions or types it needs into {{shared}}, import them from there, and let the server module re-export them. For types alone write "import type"; to run server code, call a "use server" action or an API route.',
      directServerImport:
        '"{{name}}" does not exist in the browser, and this file runs there. Keep the code that uses it in a server module and leave only constants, pure functions and types here.',
    },
    schema: [],
  },
  create(context) {
    const { filename, sourceCode } = context;
    const srcDir = path.join(context.cwd, "src");
    const relative = (file) => (path.isAbsolute(file) ? path.relative(context.cwd, file).replaceAll("\\", "/") : file);
    return {
      Program() {
        const { directive, imports, serverEnv } = parsedSource(context);
        if (directive !== "use client" && !isSharedFile(filename)) return;
        const report = (start, messageId, data) => context.report({ loc: sourceCode.getLocFromIndex(start), messageId, data });
        if (serverEnv) report(serverEnv.start, "directServerImport", { name: serverEnv.name });
        for (const { specifier, start } of imports) {
          if (serverImportReason(specifier)) {
            report(start, "directServerImport", { name: specifier });
            continue;
          }
          const target = resolveLocal(specifier, filename, srcDir);
          const chain = target && serverPath(target, srcDir);
          if (!chain) continue;
          report(start, "serverImport", {
            chain: chain.map(relative).join(" → "),
            shared: relative(target).replace(/(?:\/index)?\.[^.]+$/, "-shared.ts"),
          });
        }
      },
    };
  },
};

const serverOnlyMarkerRule = {
  meta: {
    type: "problem",
    fixable: "code",
    docs: {
      description: 'require import "server-only" in src/lib modules that use server APIs directly',
    },
    messages: {
      missingMarker:
        'This module uses {{name}}, so it is server-only: start it with import "server-only" (eslint --fix adds it), which makes next build reject it in the browser. Tests and tsx processes can import it as is. If the browser needs part of it, put that part in {{shared}}.',
    },
    schema: [],
  },
  create(context) {
    const { filename, sourceCode } = context;
    return {
      Program() {
        const { directive, imports, serverEnv } = parsedSource(context);
        if (directive || isSharedFile(filename) || isUnitTest(filename)) return;
        if (imports.some(({ specifier }) => specifier === "server-only")) return;
        const server = imports.find(({ specifier }) => serverImportReason(specifier));
        const use = server ? { name: `"${server.specifier}"`, start: server.start } : serverEnv;
        if (!use) return;
        context.report({
          loc: sourceCode.getLocFromIndex(use.start),
          messageId: "missingMarker",
          data: { name: use.name, shared: path.basename(filename).replace(/\.[^.]+$/, "-shared.ts") },
          fix: (fixer) => fixer.insertTextBefore(sourceCode.ast.body[0], 'import "server-only";\n'),
        });
      },
    };
  },
};

const isSetTimeout = (callee) =>
  (callee.type === "Identifier" && callee.name === "setTimeout") ||
  (callee.type === "MemberExpression" && callee.object.type === "Identifier" && callee.object.name === "globalThis" && keyName(callee.property) === "setTimeout");

const isFunction = (node) => node?.type === "ArrowFunctionExpression" || node?.type === "FunctionExpression";

const noFixedSleepRule = {
  meta: {
    type: "problem",
    docs: {
      description: "forbid tests that wait a fixed number of milliseconds",
    },
    messages: {
      fixedSleep:
        "A fixed sleep fails at random on a slow machine, or lets a \"nothing more happened\" assertion pass for no reason. Wait for the event with waitUntil(condition, what), or nextClockTick() for a later timestamp (tests/wait.ts); drive timers inside the code under test with mock.timers from node:test.",
    },
    schema: [],
  },
  create(context) {
    return {
      // new Promise((resolve) => setTimeout(resolve, ms))，含 sleep / delay 之类的本地包装；超时兜底（setTimeout 里 reject）不算
      NewExpression(node) {
        const executor = node.arguments[0];
        if (node.callee.type !== "Identifier" || node.callee.name !== "Promise" || !isFunction(executor)) return;
        const resolve = executor.params[0]?.type === "Identifier" ? executor.params[0].name : null;
        const callsResolve = (expression) =>
          expression?.type === "CallExpression" && expression.callee.type === "Identifier" && expression.callee.name === resolve;
        const body = executor.body.type === "BlockStatement" ? executor.body.body : [{ type: "ExpressionStatement", expression: executor.body }];
        for (const statement of body) {
          const call = statement.type === "ExpressionStatement" ? statement.expression : null;
          if (call?.type !== "CallExpression" || !isSetTimeout(call.callee)) continue;
          const [callback] = call.arguments;
          const resolves =
            (callback?.type === "Identifier" && callback.name === resolve) ||
            (isFunction(callback) &&
              (callback.body.type === "BlockStatement"
                ? callback.body.body.some((inner) => inner.type === "ExpressionStatement" && callsResolve(inner.expression))
                : callsResolve(callback.body)));
          if (resolves) context.report({ node: call, messageId: "fixedSleep" });
        }
      },
      ImportDeclaration(node) {
        if (!/^(?:node:)?timers\/promises$/.test(node.source.value)) return;
        for (const specifier of node.specifiers) {
          if (specifier.type !== "ImportSpecifier" || keyName(specifier.imported) === "setTimeout") {
            context.report({ node: specifier, messageId: "fixedSleep" });
          }
        }
      },
    };
  },
};

/** Date.now() / performance.now()（含 globalThis.performance.now()） */
const isClockCall = (node) => {
  if (node?.type !== "CallExpression" || node.callee.type !== "MemberExpression" || keyName(node.callee.property) !== "now") return false;
  let object = node.callee.object;
  if (object.type === "MemberExpression" && object.object.type === "Identifier" && object.object.name === "globalThis") object = object.property;
  return object.type === "Identifier" && (object.name === "Date" || object.name === "performance");
};

/** 表达式里含有「时钟读数相减」，例如 Date.now() - t、Math.min(best, performance.now() - started)；不进函数体 */
function containsClockDelta(node) {
  if (!node || typeof node.type !== "string" || isFunction(node)) return false;
  if (node.type === "BinaryExpression" && node.operator === "-" && (isClockCall(node.left) || isClockCall(node.right))) return true;
  for (const [key, value] of Object.entries(node)) {
    if (key === "parent") continue;
    const children = Array.isArray(value) ? value : [value];
    if (children.some((child) => child && typeof child === "object" && containsClockDelta(child))) return true;
  }
  return false;
}

const noWallClockBoundRule = {
  meta: {
    type: "problem",
    docs: {
      description: "forbid tests that bound elapsed real time",
    },
    messages: {
      wallClockBound:
        "An elapsed-time bound fails at random on a slow or busy machine. Prove linear time with assertLinearTime(what, run, input, n) (tests/linear-time.ts), drive timers inside the code under test with mock.timers from node:test, or wait for the event with waitUntil (tests/wait.ts).",
    },
    schema: [],
  },
  create(context) {
    const { sourceCode } = context;
    const variableOf = (identifier) => {
      for (let scope = sourceCode.getScope(identifier); scope; scope = scope.upper) {
        const variable = scope.set.get(identifier.name);
        if (variable) return variable;
      }
      return null;
    };
    // 本身是时钟差，或是被赋过时钟差的变量（const elapsed = Date.now() - t; best = Math.min(best, performance.now() - t)）
    const isElapsed = (node) => {
      if (containsClockDelta(node)) return true;
      if (node.type !== "Identifier") return false;
      const variable = variableOf(node);
      return Boolean(variable?.references.some((reference) => reference.writeExpr && containsClockDelta(reference.writeExpr)));
    };
    return {
      BinaryExpression(node) {
        if (!["<", "<=", ">", ">="].includes(node.operator)) return;
        if (isElapsed(node.left) || isElapsed(node.right)) context.report({ node, messageId: "wallClockBound" });
      },
    };
  },
};

const nextFreeLibRule = {
  meta: {
    type: "problem",
    docs: {
      description: "forbid next/* in the runtime import chain of src/lib and server modules",
    },
    messages: {
      nextImport:
        "This module also has to load outside a Next request (server/ processes, seeds, AI runs, tests), but it reaches {{chain}}. Take the user or the header value as a parameter, and call cookies(), headers(), redirect() and revalidatePath() from the actions.ts or route.ts that calls it.",
    },
    schema: [],
  },
  create(context) {
    const { filename, sourceCode } = context;
    const srcDir = path.join(context.cwd, "src");
    const relative = (file) => (path.isAbsolute(file) ? path.relative(context.cwd, file).replaceAll("\\", "/") : file);
    return {
      Program() {
        if (isUnitTest(filename)) return;
        for (const { specifier, start } of parsedSource(context).imports) {
          const target = isNextImport(specifier) ? null : resolveLocal(specifier, filename, srcDir);
          const chain = isNextImport(specifier) ? [specifier] : target && nextPath(target, srcDir);
          if (!chain) continue;
          context.report({ loc: sourceCode.getLocFromIndex(start), messageId: "nextImport", data: { chain: chain.map(relative).join(" → ") } });
        }
      },
    };
  },
};

const ROUTE_WRITE_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const BODY_READ_METHODS = new Set(["json", "formData", "text", "arrayBuffer", "blob"]);

/** Every call expression under a node, in source order. */
function callsIn(node, visitorKeys, out = []) {
  if (!node) return out;
  if (node.type === "CallExpression") out.push(node);
  for (const key of visitorKeys[node.type] ?? []) {
    for (const child of [node[key]].flat()) {
      if (child) callsIn(child, visitorKeys, out);
    }
  }
  return out;
}

const orcaRouteGuardRule = {
  meta: {
    type: "problem",
    docs: {
      description: "require requireOrcaRouteUser before the request body is read in /api/orca write routes",
    },
    messages: {
      missingGuard:
        "{{method}} must start with await requireOrcaRouteUser(access, action, { taskId }) from @/lib/orca/route-guard: it checks the plugin switch, the login and the permission, and records denied attempts.",
      bodyBeforeGuard:
        "Call requireOrcaRouteUser before reading the request body, so that someone without access gets 401 / 403 / 404 and never a verdict on their payload.",
      rawBody: "Read the body with readOrcaJsonBody(req) from @/lib/orca/route-guard: malformed JSON then gives 400 invalid_json instead of a 500.",
    },
    schema: [],
  },
  create(context) {
    const { visitorKeys } = context.sourceCode;
    function check(method, fn, node) {
      const request = fn.params[0]?.type === "Identifier" ? fn.params[0].name : null;
      const calls = callsIn(fn.body, visitorKeys);
      // A retired method answers 404 and touches nothing.
      if (calls.length === 1 && calls[0].callee.name === "retiredMethodNotFound") return;
      const guard = calls.find((call) => call.callee.type === "Identifier" && call.callee.name === "requireOrcaRouteUser");
      if (!guard) context.report({ node, messageId: "missingGuard", data: { method } });
      for (const call of calls) {
        const { callee } = call;
        const raw =
          callee.type === "MemberExpression" && callee.object.type === "Identifier" && callee.object.name === request && BODY_READ_METHODS.has(keyName(callee.property));
        if (raw && keyName(callee.property) === "json") context.report({ node: call, messageId: "rawBody" });
        const reads = raw || (callee.type === "Identifier" && callee.name === "readOrcaJsonBody");
        if (reads && guard && call.range[0] < guard.range[0]) context.report({ node: call, messageId: "bodyBeforeGuard" });
      }
    }
    return {
      ExportNamedDeclaration({ declaration }) {
        if (declaration?.type === "FunctionDeclaration" && ROUTE_WRITE_METHODS.has(declaration.id.name)) check(declaration.id.name, declaration, declaration.id);
        if (declaration?.type !== "VariableDeclaration") return;
        for (const { id, init } of declaration.declarations) {
          if (id.type === "Identifier" && ROUTE_WRITE_METHODS.has(id.name) && /Function/.test(init?.type ?? "")) check(id.name, init, id);
        }
      },
    };
  },
};

const setupDbFirstRule = {
  meta: {
    type: "problem",
    docs: {
      description: "require the test database import before any import that can open a database",
    },
    messages: {
      setupDbFirst:
        'Import "{{setup}}" before "{{other}}": it points DATABASE_URL at this file\'s own database, and a module that opens @/lib/db earlier writes to the developer\'s database instead.',
    },
    schema: [],
  },
  create(context) {
    return {
      Program(program) {
        const imports = program.body.filter((node) => node.type === "ImportDeclaration" && node.importKind !== "type");
        const index = imports.findIndex((node) => /\/(?:[\w-]+-)?setup-db$/.test(node.source.value));
        for (const node of imports.slice(0, Math.max(index, 0))) {
          if (!/^(?:\.|@\/)/.test(node.source.value)) continue;
          context.report({ node, messageId: "setupDbFirst", data: { setup: imports[index].source.value, other: node.source.value } });
        }
      },
    };
  },
};

const GLOBAL_OBJECTS = new Set(["globalThis", "window", "self", "global"]);
const URL_MODULES = new Set(["url", "node:url"]);
const URL_MODULE_PARSERS = new Set(["parse", "resolve", "format", "domainToASCII", "domainToUnicode"]);

/** `URL` 或 `globalThis.URL` / `window.URL` / `self.URL` / `global.URL` */
function isUrlConstructor(node) {
  if (node.type === "Identifier") return node.name === "URL";
  return (
    node.type === "MemberExpression" &&
    !node.computed &&
    node.object.type === "Identifier" &&
    GLOBAL_OBJECTS.has(node.object.name) &&
    node.property.type === "Identifier" &&
    node.property.name === "URL"
  );
}

const boundedUrlParseRule = {
  meta: {
    type: "problem",
    docs: {
      description: "require the bounded URL parser for URLs that are not constant strings",
    },
    messages: {
      boundedUrlParse:
        "Direct URL parsing hands unbounded hosts to the WHATWG parser, whose IDNA step is quadratic on Linux x64 and blocks the whole process. Use parseUrlBounded(input, base) or urlHostnameBounded(input, base) from @/lib/url/bounded (null means unparseable or over the limit); route handlers read the query from req.nextUrl or requestSearchParams(req) (@/lib/url/query).",
    },
    schema: [],
  },
  create(context) {
    const report = (node) => context.report({ node, messageId: "boundedUrlParse" });
    return {
      NewExpression(node) {
        if (!isUrlConstructor(node.callee)) return;
        const [only] = node.arguments;
        const constant = node.arguments.length === 1 && only.type === "Literal" && typeof only.value === "string";
        if (!constant) report(node);
      },
      CallExpression(node) {
        const callee = node.callee;
        if (
          callee.type === "MemberExpression" &&
          !callee.computed &&
          isUrlConstructor(callee.object) &&
          callee.property.type === "Identifier" &&
          (callee.property.name === "canParse" || callee.property.name === "parse")
        ) {
          report(node);
        }
      },
      ImportDeclaration(node) {
        if (!URL_MODULES.has(node.source.value)) return;
        for (const specifier of node.specifiers) {
          if (specifier.type !== "ImportSpecifier") continue;
          const imported = specifier.imported.type === "Identifier" ? specifier.imported.name : specifier.imported.value;
          if (URL_MODULE_PARSERS.has(imported)) report(specifier);
        }
      },
    };
  },
};

/** @type {import("eslint").Plugin} */
const oaPlugin = {
  rules: {
    ...designRules,
    "bounded-url-parse": boundedUrlParseRule,
    "client-boundary": clientBoundaryRule,
    "exemption-format": exemptionFormatRule,
    "next-free-lib": nextFreeLibRule,
    "no-brand-cast": noBrandCastRule,
    "no-fixed-sleep": noFixedSleepRule,
    "no-wall-clock-bound": noWallClockBoundRule,
    "orca-live-rows": orcaLiveRowsRule,
    "orca-route-guard": orcaRouteGuardRule,
    "orca-run-writes": orcaRunWritesRule,
    "orca-session-source": orcaSessionSourceRule,
    "server-only-marker": serverOnlyMarkerRule,
    "setup-db-first": setupDbFirstRule,
    "visible-bot-fields": visibleBotFieldsRule,
  },
};

export default oaPlugin;
