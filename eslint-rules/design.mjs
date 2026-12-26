/** Rules for the red lines in docs/OA_DESIGN_SYSTEM.md that can be read off class names and JSX. */

const NEUTRAL_HOVER = /^bg-(?:hover|active|sidebar|panel-soft|muted|sunken|canvas)(?:\/\d+)?$/;
const COLOR_UTILITIES =
  "bg|text|border(?:-[xytrblse])?|ring|ring-offset|fill|stroke|from|via|to|divide|outline|decoration|shadow|inset-shadow|accent|caret|placeholder";
const PALETTE =
  "red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose|slate|gray|zinc|neutral|stone|taupe|mauve|mist|olive";
const PALETTE_CLASS = new RegExp(`^(?:${COLOR_UTILITIES})-(?:${PALETTE})-\\d{2,3}(?:/.+)?$`);
const ARBITRARY_COLOR_CLASS = new RegExp(`^(?:${COLOR_UTILITIES})-\\[(?:color:)?(?:#|rgba?\\(|hsla?\\(|oklch\\(|oklab\\(|lab\\(|lch\\()`, "i");
const SURFACE_WHITE_CLASS = /^(?:bg|border(?:-[xytrblse])?|ring|ring-offset|from|via|to|divide|outline)-white(?:\/.+)?$/;
const WHITE_HEX = /#fff(?:f|fff|fffff)?(?![0-9a-f])/i;
const GRADIENT_STOP = /^(?:from|via|to)-(?!\d|\[\d)(.+)$/;
const NEUTRAL_STOP = /^(?:canvas|sidebar|panel-soft|sunken|muted|hover|active|background|ink(?:-[234])?|line(?:-strong|-chrome)?|dock(?:-raised|-deep|-fg)?|black|transparent)(?:\/.+)?$/;
const RAW_DURATION = /^(?:duration|delay)-(?:\d|\[(?!var\(--duration-))/;
const RAW_EASE = /^ease-(?:in|out|in-out|linear|initial|\[)/;
const RAW_ANIMATION = /^animate-\[(?!var\()/;
const COLOR_TRANSITION = /^transition(?:-colors|-all|-\[[^\]]*background[^\]]*\])?$/;
const INSTANT = /^duration-instant$/;
const EMOJI = /\p{Extended_Pictographic}/u;
const LARGE_TEXT_NAMES = new Set(["xl", "2xl", "3xl", "4xl", "5xl", "6xl", "7xl", "8xl", "9xl"]);
const EXIT_CLASSES = new Set(["oa-overlay", "oa-pop-panel", "oa-drawer-right", "oa-sheet-bottom"]);
const OVERLAY_PARTS = new Set(["Content", "Overlay", "SubContent"]);
const DOT_COLOR = /^bg-(?:dot-\w+|danger|accent|brand|link|ink-[34]|\[var\(--(?:dot|glow)-[\w-]+\)\])(?:\/\d+)?$/;

/** "md:hover:bg-white/10!" → { variants: ["md", "hover"], base: "bg-white/10" }; colons inside [...] and (...) do not split. */
export function parseClass(token) {
  const parts = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < token.length; i += 1) {
    if (token[i] === "[" || token[i] === "(") depth += 1;
    else if (token[i] === "]" || token[i] === ")") depth -= 1;
    else if (token[i] === ":" && depth === 0) {
      parts.push(token.slice(start, i));
      start = i + 1;
    }
  }
  return { variants: parts, base: token.slice(start).replace(/^!|!$/g, "") };
}

const classTokens = (text) => text.split(/\s+/).filter(Boolean).map((raw) => ({ raw, ...parseClass(raw) }));

const elementText = (node) => (node.type === "TemplateElement" ? node.value.cooked ?? "" : node.value);

/** Strings an expression can evaluate to: "a", x ?? "a", x ? "a" : "b", `a`. */
function renderedStrings(node, out = []) {
  if (node?.type === "Literal" && typeof node.value === "string") out.push(node.value);
  else if (node?.type === "TemplateLiteral") node.quasis.forEach((quasi) => out.push(elementText(quasi)));
  else if (node?.type === "LogicalExpression") [node.left, node.right].forEach((side) => renderedStrings(side, out));
  else if (node?.type === "ConditionalExpression") [node.consequent, node.alternate].forEach((side) => renderedStrings(side, out));
  return out;
}

/** Calls check(node, text) for every string in the file: class names also live in constants and lookup tables. */
function forEachString(check) {
  return {
    Literal(node) {
      if (typeof node.value === "string") check(node, node.value);
    },
    TemplateElement(node) {
      check(node, elementText(node));
    },
  };
}

function classTokenRule(description, messages, inspect) {
  return {
    meta: { type: "problem", docs: { description }, messages, schema: [] },
    create(context) {
      return forEachString((node, text) => {
        for (const token of classTokens(text)) {
          const messageId = inspect(token);
          if (messageId) context.report({ node, messageId, data: { name: token.raw } });
        }
      });
    },
  };
}

/** Everything a className expression can add up to. dynamic: part of it comes from a variable, a lookup or a prop. */
function classValue(node) {
  const texts = [];
  let dynamic = false;
  const visit = (current) => {
    switch (current?.type) {
      case undefined:
        return;
      case "Literal":
        if (typeof current.value === "string") texts.push(current.value);
        return;
      case "TemplateLiteral":
        current.quasis.forEach((quasi) => texts.push(elementText(quasi)));
        current.expressions.forEach(visit);
        return;
      case "JSXExpressionContainer":
      case "TSAsExpression":
      case "TSNonNullExpression":
      case "ChainExpression":
        visit(current.expression);
        return;
      case "ConditionalExpression":
        visit(current.consequent);
        visit(current.alternate);
        return;
      case "LogicalExpression":
        if (current.operator !== "&&") visit(current.left);
        visit(current.right);
        return;
      case "BinaryExpression":
        visit(current.left);
        visit(current.right);
        return;
      case "ArrayExpression":
        current.elements.forEach(visit);
        return;
      case "ObjectExpression":
        current.properties.forEach((property) => visit(property.key?.type === "Literal" ? property.key : null));
        return;
      case "CallExpression":
        current.arguments.forEach(visit);
        return;
      default:
        dynamic = true;
    }
  };
  visit(node);
  return { tokens: classTokens(texts.join(" ")), dynamic };
}

const attribute = (openingElement, name) =>
  openingElement.attributes.find((item) => item.type === "JSXAttribute" && item.name.name === name);

const classNameOf = (openingElement) => {
  const value = attribute(openingElement, "className")?.value;
  return value ? classValue(value) : null;
};

const hasToken = (tokens, test) => tokens.some(({ variants, base }) => variants.length === 0 && test(base));

export const surfaceTokenRule = {
  meta: {
    type: "problem",
    docs: { description: "forbid hard-coded white surfaces" },
    messages: {
      whiteClass:
        '"{{name}}" hard-codes white. Use bg-canvas / border-canvas / ring-canvas for the page surface, and dock-fg (bg-dock-fg/10, border-dock-fg/10) for translucent white on a dark surface.',
      whiteHex: "Hard-coded #fff. In classes use bg-canvas or text-brand-on; in style props use var(--surface-panel) or var(--brand-on); for canvas drawing and exported files import PAPER_WHITE from src/lib/paper.ts.",
    },
    schema: [],
  },
  create(context) {
    return forEachString((node, text) => {
      if (WHITE_HEX.test(text)) context.report({ node, messageId: "whiteHex" });
      for (const { raw, base } of classTokens(text)) {
        if (SURFACE_WHITE_CLASS.test(base)) context.report({ node, messageId: "whiteClass", data: { name: raw } });
      }
    });
  },
};

const HEX_COLOR = /^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$|\b(?:solid|dashed|dotted) #[0-9a-f]{3,8}\b/i;

const paletteClasses = classTokenRule(
  "forbid Tailwind palette colors, arbitrary color values and colored gradients in class names",
  {
    palette:
      '"{{name}}" is a raw color. Use the tokens in src/app/globals.css: ink / ink-2 / ink-3 / ink-4 for text, line / line-strong for borders, dot-* for status dots, icons and bars, tag-*-ink on tag-* for soft notices, danger for errors, dock* on dark surfaces.',
    gradient: '"{{name}}" colors a gradient. Gradient stops are neutral surfaces, ink, black or transparent; show a status with a 7px dot instead (StatusBadge, Dot).',
    hex: '"{{name}}" is a raw color in a component. For charts, icons and status colors use a token: "var(--dot-teal)", "var(--ink-3)", "var(--line)". Colors that are stored data (avatars, projects, calendar events) and colors for canvas or exported files come from a constant in a .ts module.',
  },
  ({ base }) => {
    if (PALETTE_CLASS.test(base) || ARBITRARY_COLOR_CLASS.test(base)) return "palette";
    const stop = GRADIENT_STOP.exec(base)?.[1];
    return stop && !NEUTRAL_STOP.test(stop) && !/^white/.test(stop) ? "gradient" : null;
  },
);

export const paletteTokenRule = {
  meta: paletteClasses.meta,
  create(context) {
    const visitor = paletteClasses.create(context);
    if (!context.filename.endsWith(".tsx")) return visitor;
    const withHex = (check) => (node) => {
      check(node);
      const text = elementText(node);
      if (typeof text === "string" && HEX_COLOR.test(text) && !WHITE_HEX.test(text)) context.report({ node, messageId: "hex", data: { name: text } });
    };
    return { Literal: withHex(visitor.Literal), TemplateElement: withHex(visitor.TemplateElement) };
  },
};

const MOTION_STYLE = /^(?:transition|animation)(?:Duration|TimingFunction)?$/;
const RAW_STYLE_MOTION = /(?<![\w.])(?:\d*\.)?\d+m?s\b|\bease(?:-in|-out|-in-out)?\b(?!-)/;

const motionClasses = classTokenRule(
  "forbid durations, delays, curves and animations outside the motion scale",
  {
    style: "This style prop sets its own timing. Use var(--duration-instant | fast | medium | slow | exit) with var(--ease-standard | expressive | move | exit).",
    duration: '"{{name}}" is not on the motion scale. Use duration-instant (70ms, hover), -fast (175ms), -medium (360ms), -slow (900ms) or -exit (155ms).',
    ease: '"{{name}}" is not one of the curves. Use ease-standard, ease-expressive, ease-move or ease-exit.',
    animation: '"{{name}}" carries its own duration and is missed by the prefers-reduced-motion block. Register it as --animate-* in src/app/globals.css and use that class.',
  },
  ({ base }) => (RAW_DURATION.test(base) ? "duration" : RAW_EASE.test(base) ? "ease" : RAW_ANIMATION.test(base) ? "animation" : null),
);

export const motionTokenRule = {
  meta: motionClasses.meta,
  create(context) {
    return {
      ...motionClasses.create(context),
      Property(node) {
        const key = node.key.type === "Identifier" ? node.key.name : node.key.value;
        if (!MOTION_STYLE.test(key)) return;
        const strings = renderedStrings(node.value).map((text) => text.replace(/var\([^)]*\)/g, ""));
        if (strings.some((text) => RAW_STYLE_MOTION.test(text))) context.report({ node: node.value, messageId: "style" });
      },
    };
  },
};

export const rowHoverInstantRule = {
  meta: {
    type: "problem",
    docs: { description: "require the 70ms duration on neutral hover backgrounds" },
    messages: {
      slowHover:
        "This hover background fades in slower than 70ms, which drags when the pointer moves down a list. Add duration-instant, or use the oa-row-hover class without a transition of its own.",
    },
    schema: [],
  },
  create(context) {
    const check = (node, tokens) => {
      const hovers = tokens.some(({ variants, base }) => variants.some((v) => /^(?:group-|peer-)?hover(?:\/|$)/.test(v)) && NEUTRAL_HOVER.test(base));
      if (hovers && hasToken(tokens, (base) => COLOR_TRANSITION.test(base)) && !hasToken(tokens, (base) => INSTANT.test(base))) {
        context.report({ node, messageId: "slowHover" });
      }
    };
    const inClassName = (node) => {
      for (let current = node.parent; current; current = current.parent) {
        if (current.type === "JSXAttribute") return current.name.name === "className";
        if (current.type === "JSXElement") return false;
      }
      return false;
    };
    return {
      JSXAttribute(node) {
        if (node.name.name === "className" && node.value) check(node, classValue(node.value).tokens);
      },
      ...forEachString((node, text) => {
        if (!inClassName(node)) check(node, classTokens(text));
      }),
    };
  },
};

export const overlayExitRule = {
  meta: {
    type: "problem",
    docs: { description: "require an exit animation class on Radix overlays" },
    messages: {
      missingExit:
        "<{{name}}> disappears without the 155ms exit. Put oa-overlay (backdrops, full-screen viewers), oa-pop-panel (dialogs, menus), oa-drawer-right or oa-sheet-bottom directly in its className; animate-pop-in and animate-fade-in only cover the entrance.",
      entranceOnly: '"{{name}}" overrides the exit animation of this overlay. Remove it: the oa-* overlay class already animates the entrance.',
    },
    schema: [],
  },
  create(context) {
    const namespaces = new Set();
    return {
      ImportDeclaration(node) {
        if (!/^(?:radix-ui|@radix-ui\/.+)$/.test(node.source.value)) return;
        node.specifiers.forEach((specifier) => namespaces.add(specifier.local.name));
      },
      JSXOpeningElement(node) {
        if (node.name.type !== "JSXMemberExpression" || !OVERLAY_PARTS.has(node.name.property.name)) return;
        let root = node.name.object;
        while (root.type === "JSXMemberExpression") root = root.object;
        if (!namespaces.has(root.name)) return;
        const tokens = classNameOf(node)?.tokens ?? [];
        if (!hasToken(tokens, (base) => EXIT_CLASSES.has(base))) {
          context.report({ node, messageId: "missingExit", data: { name: context.sourceCode.getText(node.name) } });
        }
        for (const { raw, base } of tokens) {
          if (base.startsWith("animate-")) context.report({ node, messageId: "entranceOnly", data: { name: raw } });
        }
      },
    };
  },
};

/** Edge length in px of a square size given as size-N, size-[Npx] or equal h-/w-; null when not a plain square. */
function squarePx(tokens) {
  const px = (prefix) => {
    for (const { variants, base } of tokens) {
      if (variants.length || !base.startsWith(`${prefix}-`)) continue;
      const value = base.slice(prefix.length + 1);
      const arbitrary = /^\[([\d.]+)px\]$/.exec(value);
      if (arbitrary) return Number(arbitrary[1]);
      if (/^[\d.]+$/.test(value)) return Number(value) * 4;
    }
    return null;
  };
  const size = px("size");
  if (size !== null) return size;
  const height = px("h");
  return height !== null && height === px("w") ? height : null;
}

export const statusDotRule = {
  meta: {
    type: "problem",
    docs: { description: "require status dots to be 7px" },
    messages: {
      dotSize: "Status dots are 7px, this one is {{size}}px. Use <Dot color> or <StatusBadge> (src/components/ui/badge.tsx), or size-[7px].",
    },
    schema: [],
  },
  create(context) {
    return {
      JSXOpeningElement(node) {
        const value = classNameOf(node);
        if (!value || !hasToken(value.tokens, (base) => base === "rounded-full")) return;
        const size = squarePx(value.tokens);
        if (size === null || size > 12 || size === 7) return;
        // Bordered circles are timeline nodes, radio marks and avatar badges; animate-bot-dot is the typing indicator.
        if (hasToken(value.tokens, (base) => /^border(?:-\d|-\[|$)/.test(base) || base === "animate-bot-dot")) return;
        if (value.dynamic || value.tokens.some(({ base }) => DOT_COLOR.test(base))) {
          context.report({ node, messageId: "dotSize", data: { size: String(size) } });
        }
      },
    };
  },
};

const isLargeText = ({ base }) => {
  const value = /^text-(.+)$/.exec(base)?.[1];
  if (!value) return false;
  const arbitrary = /^\[([\d.]+)(px|rem)\]$/.exec(value);
  return arbitrary ? Number(arbitrary[1]) * (arbitrary[2] === "rem" ? 16 : 1) >= 20 : LARGE_TEXT_NAMES.has(value.split("/")[0]);
};

export const pageEmojiRule = {
  meta: {
    type: "problem",
    docs: { description: "forbid emoji drawn at 20px or more as interface icons" },
    messages: {
      largeEmoji: "Emoji at 20px or more stands in for an icon here. Use the icon from lucide-react; icons a user picked for a document, space or project may stay.",
    },
    schema: [],
  },
  create(context) {
    return {
      JSXElement(node) {
        if (!classNameOf(node.openingElement)?.tokens.some(isLargeText)) return;
        for (const child of node.children) {
          const strings = child.type === "JSXText" ? [child.value] : child.type === "JSXExpressionContainer" ? renderedStrings(child.expression) : [];
          if (strings.some((text) => EMOJI.test(text))) context.report({ node: child, messageId: "largeEmoji" });
        }
      },
    };
  },
};

const CODE_FIELDS = new Set(["code", "no", "sku", "taskCode", "orderNo"]);
/** <option> cannot be styled; <Mono> already is font-mono. */
const CODE_CONTAINERS = new Set(["option", "Mono"]);

function codeField(node) {
  if (node?.type === "ChainExpression" || node?.type === "TSNonNullExpression") return codeField(node.expression);
  if (node?.type === "LogicalExpression" && node.operator !== "&&") return codeField(node.left);
  return node?.type === "MemberExpression" && !node.computed && CODE_FIELDS.has(node.property.name) ? node.property.name : null;
}

export const monoCodeRule = {
  meta: {
    type: "problem",
    docs: { description: "require font-mono on codes, order numbers, SKUs and keyboard shortcuts" },
    messages: {
      code: "{{name}} is shown in the proportional font. Codes, order numbers, SKUs and shortcuts use font-mono (tabular digits come with it): add it to this element or wrap the value in <span className=\"font-mono\">.",
    },
    schema: [],
  },
  create(context) {
    const isMono = (element) =>
      (element.openingElement.name.type === "JSXIdentifier" && CODE_CONTAINERS.has(element.openingElement.name.name)) ||
      Boolean(classNameOf(element.openingElement)?.tokens.some(({ base }) => base === "font-mono"));
    const inMono = (node) => {
      for (let current = node; current; current = current.parent) if (current.type === "JSXElement" && isMono(current)) return true;
      return false;
    };
    return {
      JSXExpressionContainer(node) {
        if (node.parent.type !== "JSXElement" && node.parent.type !== "JSXFragment") return;
        if (codeField(node.expression) && !inMono(node.parent)) {
          context.report({ node, messageId: "code", data: { name: context.sourceCode.getText(node) } });
        }
      },
      JSXElement(node) {
        if (node.openingElement.name.name === "kbd" && !inMono(node)) context.report({ node, messageId: "code", data: { name: "<kbd>" } });
      },
    };
  },
};

const CARD_ELEMENTS = new Set(["div", "section", "article", "aside", "li", "ul"]);

export const singleCardLayerRule = {
  meta: {
    type: "problem",
    docs: { description: "forbid a bordered white card inside another card" },
    messages: {
      nestedCard: "This bordered card sits inside the card on line {{line}}. Keep one layer: separate the inner rows with border-t / divide-y border-line, or give the inner block bg-panel-soft without a border.",
    },
    schema: [],
  },
  create(context) {
    const isCard = ({ openingElement }) => {
      const name = openingElement.name.name;
      if (name === "Card") return true;
      if (!CARD_ELEMENTS.has(name)) return false;
      const tokens = classNameOf(openingElement)?.tokens ?? [];
      return (
        hasToken(tokens, (base) => base === "border") &&
        hasToken(tokens, (base) => base === "border-line") &&
        hasToken(tokens, (base) => base === "bg-canvas") &&
        hasToken(tokens, (base) => /^rounded(?:-|$)/.test(base) && base !== "rounded-full") &&
        !hasToken(tokens, (base) => base === "absolute" || base === "fixed")
      );
    };
    return {
      JSXElement(node) {
        if (!isCard(node)) return;
        for (let current = node.parent; current; current = current.parent) {
          if (current.type === "JSXElement" && isCard(current)) {
            context.report({ node: node.openingElement, messageId: "nestedCard", data: { line: String(current.loc.start.line) } });
            return;
          }
        }
      },
    };
  },
};

export const designRules = {
  "mono-code": monoCodeRule,
  "motion-token": motionTokenRule,
  "overlay-exit": overlayExitRule,
  "page-emoji": pageEmojiRule,
  "palette-token": paletteTokenRule,
  "row-hover-instant": rowHoverInstantRule,
  "single-card-layer": singleCardLayerRule,
  "status-dot": statusDotRule,
  "surface-token": surfaceTokenRule,
};
