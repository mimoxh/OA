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

/** @type {import("eslint").Plugin} */
const oaPlugin = {
  rules: {
    "exemption-format": exemptionFormatRule,
  },
};

export default oaPlugin;
