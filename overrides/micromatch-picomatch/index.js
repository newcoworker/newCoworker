"use strict";

const picomatch = require("picomatch");
const { expand } = require("brace-expansion");

// Private-use sentinels so keepEscaping can hide \{ and \} from brace-expansion
// and put the backslashes back afterwards. brace-expansion would otherwise
// turn `\{` into a literal `{` and drop the slash.
const OPEN = "\uE000";
const CLOSE = "\uE001";

function hasBraces(value) {
  const index = value.indexOf("{");
  return index > -1 && value.indexOf("}", index) > -1;
}

/**
 * The expand:true shape fast-glob asks for (`nodupes`, `keepEscaping`).
 * brace-expansion 5 bounds nesting depth, so a deeply nested pattern does not
 * walk the stack the way braces 3.0.3 does.
 *
 * One known difference: braces turns `{a,}` into `["a", ""]` and
 * brace-expansion returns `["a"]`. fast-glob drops empty strings after
 * expansion, so the patterns it walks are the same.
 *
 * Compile mode (expand not true) is unused here. fast-glob always expands,
 * and which-package-manager only calls isMatch. Returning the pattern
 * unchanged keeps a stray compile-mode call from throwing.
 */
function braces(pattern, options) {
  if (typeof pattern !== "string") {
    throw new TypeError("Expected a string");
  }
  if ((options && options.nobrace === true) || !hasBraces(pattern)) {
    return [pattern];
  }
  if (!options || options.expand !== true) {
    return [pattern];
  }

  let source = pattern;
  if (options.keepEscaping === true) {
    source = source.replace(/\\\{/g, OPEN).replace(/\\\}/g, CLOSE);
  }

  let out = expand(source);
  if (options.keepEscaping === true) {
    out = out.map((item) => item.replaceAll(OPEN, "\\{").replaceAll(CLOSE, "\\}"));
  }
  if (options.nodupes === true) {
    out = [...new Set(out)];
  }
  return out;
}

function micromatch(list, patterns, options) {
  const matcher = picomatch([].concat(patterns), options);
  return [].concat(list).filter((item) => matcher(item));
}

// Same delegation micromatch 4.0.8 uses. picomatch 2.3.2 is the scan/makeRe
// fast-glob was written against, including the empty `parts` array case.
micromatch.isMatch = (str, patterns, options) => picomatch(patterns, options)(str);
micromatch.scan = (...args) => picomatch.scan(...args);
micromatch.makeRe = (...args) => picomatch.makeRe(...args);
micromatch.braces = braces;
micromatch.braceExpand = (pattern, options) => braces(pattern, { ...options, expand: true });

module.exports = micromatch;
