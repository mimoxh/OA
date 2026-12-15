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

function hasRemovedAtKey(objectExpression) {
  return objectExpression.properties.some(
    (property) => property.type === "Property" && keyName(property.key) === "removedAt",
  );
}

function hasRemovedAtInWhere(args) {
  const arg = unwrapChain(args[0]);
  if (!arg || arg.type !== "ObjectExpression") return false;
  const whereProperty = objectProperty(arg, "where");
  const where = unwrapChain(whereProperty?.value);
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

const BRAND_PRODUCERS = new Map([
  ["OrcaWriteTx", "runSqliteImmediateTx"],
  ["VisibleBotId", "visibleBotId"],
  ["VisibleBotName", "visibleBotName"],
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

function isBrandProducerOrTestFile(filename) {
  const normalized = filename.replaceAll("\\", "/");
  if (/(?:^|\/)tests\//.test(normalized)) return true;
  return [
    "src/lib/orca/v3/tx.ts",
    "src/lib/orca/visible-bot-shared.ts",
    "src/lib/orca/ownership.ts",
  ].some((path) => normalized.endsWith(path));
}

const noBrandCastRule = {
  meta: {
    type: "problem",
    docs: {
      description: "forbid casting values to branded ownership types outside their producers",
    },
    messages: {
      noBrandCast:
        "Don't cast to {{type}}; get it from {{producer}} (runSqliteImmediateTx / visibleBotId / visibleBotName). Rule table: AGENTS.md.",
    },
    schema: [],
  },
  create(context) {
    if (isBrandProducerOrTestFile(context.filename)) return {};
    function check(node) {
      const names = new Set();
      collectTypeNames(node.typeAnnotation, names);
      for (const [type, producer] of BRAND_PRODUCERS) {
        if (!names.has(type)) continue;
        context.report({ node, messageId: "noBrandCast", data: { type, producer } });
        return;
      }
    }
    return {
      TSAsExpression: check,
      TSTypeAssertion: check,
    };
  },
};

const orcaLiveRowsRule = {
  meta: {
    type: "problem",
    docs: {
      description: "require removedAt filters when reading soft-deleted Orca rows",
    },
    messages: {
      missingRemovedAt:
        "{{model}} rows are soft-deleted: put removedAt in this where (removedAt: null for live rows, removedAt: { not: null } when you really need removed ones). Rule table: AGENTS.md.",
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
        if (hasRemovedAtInWhere(node.arguments)) return;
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
  },
};

export default oaPlugin;
