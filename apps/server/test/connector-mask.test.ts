import { describe, expect, it } from "vitest";
import { maskTicketText } from "../src/connectors/mask.js";

describe("support ticket masking", () => {
  it.each([
    ["Try Ana+support@example.com, then 用户@例子.公司 or δοκιμή@παράδειγμα.δοκιμή.",
      "Try [email], then [email] or [email]."],
    ['Contact "given name"@example.com or me@intranet', "Contact [email] or [email]"],
    ["Use 👩‍💻@例子.公司 or mail＠example.com.", "Use [email] or [email]."],
    ["Call +61 (0) 412 345 678 or (415) 555-0123 ext. 234.", "Call [phone] or [phone]."],
    ["Call +49\u00a0(30) 123/4567 or ０３–１２３４–５６７８.", "Call [phone] or [phone]."],
    ["Numbers 123456789012 and ١٢٣٤٥٦٧٨٩, ticket 1234", "Numbers [number] and [number], ticket 1234"],
    ["Appeared on 2026-12-07. Order 42.", "Appeared on 2026-12-07. Order 42."],
  ])("masks contact data in %s", (input, expected) => {
    expect(maskTicketText(input)).toBe(expected);
  });
});
