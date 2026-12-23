/**
 * Sign-in codes (docs/mail.md, "Triage and notifications"): mail that carries a one-time code or a sign-in link you
 * just asked for. It is a machine's mail, so classify.ts calls it bulk (a no-reply address, Gmail's Updates), and bulk
 * is never triaged. But you are waiting for it, with a login form open, and it is no use in a quarter of an hour: so a
 * code that arrives live is an alert (mail/triage.ts), whatever its class.
 *
 * Read from the subject alone: the body of bulk mail is not fetched on arrival, and the code itself often sits below
 * the start of the text. On a year of a real hub's mail this matched about one message every three days, nearly all
 * of them codes and sign-in links.
 */

const WHAT = String.raw`(?:verification|verify|security|sign[- ]?in|log[- ]?in|confirmation|confirm|authentication|auth|access|2fa|two[- ]factor)`;

const SIGN_IN = new RegExp(
  [
    // "Your verification code", "Login code for …", "Security PIN".
    String.raw`\b${WHAT}\s+(?:code|pin|passcode)\b`,
    String.raw`\b(?:passcode|one[- ]time password|otp)\b`,
    // A subject can mention both a login and an offer.
    String.raw`\bcode\s+(?:to|for)\s+(?:sign(?:ing)?[- ]?in|log(?:ging)?[- ]?in|verify(?:ing)?)\b`,
    // Sign-in links.
    String.raw`\b(?:sign|log)[- ]?in\s+link\b`,
    String.raw`\bmagic\s+link\b`,
    String.raw`\b(?:verify|confirm)\s+your\s+(?:e-?mail|email address|account|sign[- ]?in|login)\b`,
  ].join('|'),
  'i',
);

// Generic wording also occurs in offers. Keep explicit verification requests and sign-in links independent.
const OFFER = /\b(?:discount|promo(?:tion(?:al)?)?|coupon|voucher|referral|gift|rewards?)[-\s]+code\b/i;
const SAVINGS = /\bcode\s+(?:for\s+(?:a\s+discount|free\s+shipping|\d+\s*%\s*off)\b|to\s+save\s+\d+\s*%)/i;
export const promotionCode = (text: string) => OFFER.test(text) || SAVINGS.test(text);

const GENERIC = new RegExp(
  [
    // "Your code", "Your Acme code", "New code": not "the code of conduct", "code review".
    String.raw`\b(?:your|the|a|new)\s+(?:\w+\s+)?code\b(?!\s+(?:of|review|editor|interpreter))`,
    // Temporary codes and sign-up codes can also be discounts.
    String.raw`\b(?:one[- ]time|temporary|single[- ]use)\s+(?:code|pin)\b`,
    String.raw`\bcode\s+(?:to|for)\s+(?:sign|log|verify|confirm|access)`,
    // "123456 is your code".
    String.raw`^\s*\d{4,8}\s+is\s+your\b`,
  ].join('|'),
  'i',
);

/** Whether a message's subject says it carries a sign-in code or link. */
export const signInCode = (subject: string | null | undefined): boolean => !!subject && (SIGN_IN.test(subject) || (GENERIC.test(subject) && !promotionCode(subject)));
