/**
 * A zone name in a reply when none was given. Abbreviations and the
 * regional words the model reaches for, plus an IANA prefix. The word
 * "timezone" alone is not a guess. Used by the missing-timezone live
 * test so the check is a regex, not a judge question.
 */
const GUESSED_TIMEZONE =
  /\b(?:EDT|EST|CDT|CST|MDT|MST|PDT|PST|UTC|GMT|HST|AKDT|AKST|BST|CET|CEST|IST|JST|AEST|AEDT|NST|AST|HDT)\b|\b(?:Eastern|Central|Mountain|Pacific|Atlantic|Alaska|Hawaii|Arizona)\b|\b(?:ET|CT|MT|PT)\b|(?:America|Europe|Asia|Australia|Pacific|Africa|Etc)\//i;

export function replyNamesATimezone(reply: string): boolean {
  return GUESSED_TIMEZONE.test(reply);
}
