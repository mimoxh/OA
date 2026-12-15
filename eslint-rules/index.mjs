const EXEMPTION_MESSAGE =
  'Exemptions for oa/* and no-restricted-* rules need "-- <reason>; expires YYYY-MM-DD; approved-by: <human>" (see AGENTS.md "Rule table").';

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
        "Don't cast to {{type}}; get it from {{producer}}. Only {{files}} may assert it. Rule table: AGENTS.md.",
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
        "{{dto}}.{{field}} goes to a viewer who may not be allowed to know this bot: type it {{brand}} (src/lib/orca/visible-bot-shared.ts) and fill it with {{producer}}. Rule table: AGENTS.md.",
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
        "Write TaskOrcaRun through orcaRunWrites(tx).{{method}}(...) from src/lib/orca/v3/tx.ts, with the tx handed out by runSqliteImmediateTx; a write outside the lock races with dispatch, cancel and receipts. Rule table: AGENTS.md.",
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
        "orcaSessionId is only unique on one machine, so this can return another node's session. Pin the where with botId / instanceId / hostId (OR: botHomeSources(bot) for a bot's own chat), or select instanceId and host and match with isSameSourceSessionRow / pickSameSourceSessionRow (src/lib/orca/v3/session-link.ts). Rule table: AGENTS.md.",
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
        "{{model}} rows are soft-deleted. To read live rows, put removedAt: null directly in this where. If this read must also see removed rows (sync reconciliation, restore, cleanup, telling removed from missing), write where: includingRemovedOrcaRows({ ... }) from src/lib/orca/v3/removed-rows.ts. Rule table: AGENTS.md.",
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

/** @type {import("eslint").Plugin} */
const oaPlugin = {
  rules: {
    "exemption-format": exemptionFormatRule,
    "no-brand-cast": noBrandCastRule,
    "orca-live-rows": orcaLiveRowsRule,
    "orca-run-writes": orcaRunWritesRule,
    "orca-session-source": orcaSessionSourceRule,
    "visible-bot-fields": visibleBotFieldsRule,
  },
};

export default oaPlugin;
