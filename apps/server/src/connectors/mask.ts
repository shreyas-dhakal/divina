// Match Unicode local parts and domains, including fullwidth separators used in pasted text.
const localChar = String.raw`[\p{L}\p{M}\p{N}\p{S}\u200c\u200d!#$%&'*+/=?^_\x60{|}~.-]`;
const email = new RegExp(
  String.raw`(?:"(?:[^"\\\r\n]|\\[^\r\n])*"|(?<!${localChar})${localChar}+)[@＠](?:\[[^\]\s]+\]|[\p{L}\p{M}\p{N}-]+(?:[.\u3002\uFF0E\uFF61][\p{L}\p{M}\p{N}-]+)*)`, "gu",
);
const phone = /(?<![\p{L}\p{N}])(?:[+＋][\p{Zs}\t]*|\()?(\p{Nd}+(?:[()./\p{Pd}\p{Zs}\t]{1,5}\p{Nd}+)*)(?:[\p{Zs}\t]*(?:ext\.?|x|#)[\p{Zs}\t]*\p{Nd}+)?(?![\p{L}\p{N}])/giu;
const longNumber = /\p{Nd}{7,}/gu;

export function maskTicketText(text: string): string {
  return text.replace(email, "[email]").replace(phone, (match, digits: string) => {
    if (/^\p{Nd}+$/u.test(match) || /^\d{4}-\d{2}-\d{2}$/.test(match)) return match;
    return digits.replace(/\P{Nd}/gu, "").length >= 7 ? "[phone]" : match;
  }).replace(longNumber, "[number]");
}
