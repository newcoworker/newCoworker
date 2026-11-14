/**
 * Blocks the Supabase API filter that serializes to "[object Object]".
 *
 * .contains(column, [object, ...]) is formatted with Array.join.
 * .filter(column, "cs" | "cd", object | array-of-objects) and the same
 * shape passed to .not() are interpolated with a template string. Both use
 * JavaScript's default string conversion.
 *
 * Primitive arrays (text[] columns) are allowed. JSON.stringify(...) and
 * string literals are allowed: that is the encoding containsJson() emits.
 */

const MESSAGE =
  '{{what}} passed to .{{method}}() is serialized with JavaScript\'s default string conversion, so the query contains "[object Object]" and a JSON column never matches. Use containsJson() from src/lib/supabase/json-contains.ts for a jsonb @> filter. It sends JSON.stringify(value) on the cs operator.';

function unwrap(node) {
  let current = node;
  while (current) {
    if (
      current.type === "ParenthesizedExpression" ||
      current.type === "TSAsExpression" ||
      current.type === "TSSatisfiesExpression" ||
      current.type === "TSNonNullExpression" ||
      current.type === "TSTypeAssertion" ||
      current.type === "ChainExpression"
    ) {
      current = current.expression;
      continue;
    }
    break;
  }
  return current;
}

function memberName(callee) {
  const node = unwrap(callee);
  if (!node || node.type !== "MemberExpression") return null;
  if (!node.computed && node.property && node.property.type === "Identifier") {
    return node.property.name;
  }
  if (
    node.computed &&
    node.property &&
    node.property.type === "Literal" &&
    typeof node.property.value === "string"
  ) {
    return node.property.value;
  }
  return null;
}

function isJsonStringifyCall(node) {
  const value = unwrap(node);
  if (!value || value.type !== "CallExpression") return false;
  const callee = value.callee;
  return (
    callee &&
    callee.type === "MemberExpression" &&
    !callee.computed &&
    callee.property &&
    callee.property.type === "Identifier" &&
    callee.property.name === "stringify" &&
    callee.object &&
    callee.object.type === "Identifier" &&
    callee.object.name === "JSON"
  );
}

function lookupVariable(scope, name) {
  let current = scope;
  while (current) {
    const found = (current.variables || []).find((item) => item.name === name);
    if (found) return found;
    current = current.upper;
  }
  return null;
}

/**
 * Follow a const/let in this file to its initializer. A call that passes
 * `needle` where `const needle = [{ bucket }]` is the same bug as the
 * inline array. Parameters and imports have no literal initializer, so a
 * primitive such as `[e164]` stays allowed.
 */
function resolveExpression(context, node, seen = new Set()) {
  const value = unwrap(node);
  if (!value || value.type !== "Identifier") return value;
  if (!context || seen.has(value.name)) return value;
  const source = context.sourceCode;
  if (!source || typeof source.getScope !== "function") return value;
  seen.add(value.name);
  const variable = lookupVariable(source.getScope(value), value.name);
  if (!variable || variable.defs.length !== 1) return value;
  const def = variable.defs[0];
  if (
    !def ||
    def.type !== "Variable" ||
    !def.node ||
    def.node.type !== "VariableDeclarator" ||
    !def.node.init
  ) {
    return value;
  }
  return resolveExpression(context, def.node.init, seen);
}

function arrayContainsObject(node, context) {
  const value = resolveExpression(context, node);
  if (!value || value.type !== "ArrayExpression") return false;
  return value.elements.some((element) => {
    if (!element) return false;
    if (element.type === "SpreadElement") return arrayContainsObject(element.argument, context);
    const inner = resolveExpression(context, element);
    if (!inner) return false;
    if (inner.type === "ObjectExpression") return true;
    if (inner.type === "ArrayExpression") return arrayContainsObject(inner, context);
    return false;
  });
}

function isStringLiteral(node) {
  const value = unwrap(node);
  return Boolean(value && value.type === "Literal" && typeof value.value === "string");
}

function report(context, node, method, what) {
  context.report({
    node,
    messageId: "jsonContains",
    data: { method, what }
  });
}

const rule = {
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow JSON contains filters that stringify an object to [object Object]"
    },
    schema: [],
    messages: {
      jsonContains: MESSAGE
    }
  },
  create(context) {
    return {
      CallExpression(node) {
        const method = memberName(node.callee);
        if (!method || !node.arguments || node.arguments.length < 2) return;

        if (method === "contains") {
          const value = node.arguments[1];
          if (arrayContainsObject(value, context)) {
            report(context, value, "contains", "an array of objects");
          }
          return;
        }

        if ((method === "filter" || method === "not") && node.arguments.length >= 3) {
          if (!isStringLiteral(node.arguments[1])) return;
          const operator = unwrap(node.arguments[1]).value;
          if (operator !== "cs" && operator !== "cd") return;
          const value = node.arguments[2];
          if (isJsonStringifyCall(value) || isStringLiteral(value)) return;
          const inner = resolveExpression(context, value);
          if (!inner) return;
          if (inner.type === "ObjectExpression") {
            report(context, value, method, "a raw object");
            return;
          }
          if (arrayContainsObject(inner, context)) {
            report(context, value, method, "an array of objects");
          }
        }
      }
    };
  }
};

export default rule;
